/**
 * CrashManager: which sessions it acts on, and what it starts for them.
 * The workflows are replaced by a recorder; what they do between two
 * gateways is covered by unit/recovery/two-gateway-convergence-v13.test.ts.
 */
import "jest-extended";

// The real factory connects to Temporal and bundles the workflows.
jest.mock("../../../../main/typescript/temporal/worker", () => ({
  createSatpTemporalWorker: jest.fn(),
}));

import { clone } from "@bufbuild/protobuf";
import { stringify as safeStableStringify } from "safe-stable-stringify";
import {
  concludeSession,
  holdSession,
  TERMINAL_STATE_LOG_TYPE,
} from "../../../../main/typescript/core/crash-management/recovery-messages";
import { getSatpLogKey } from "../../../../main/typescript/utils/gateway-utils";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import {
  SessionDataSchema,
  State,
  type SessionData,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import {
  createSatpTemporalWorker,
  type ISatpTemporalWorkerHandle,
} from "../../../../main/typescript/temporal/worker";
import type { IRecoveryWorkflows } from "../../../../main/typescript/temporal/workflow-launcher";
import {
  createStandaloneGatewayNode,
  insertLedgerActionLog,
  insertStageLog,
  makeStageFixture,
  TEST_MAX_RECOVERY_RETRIES,
  TEST_RECOVERY_TIMEOUT_MS,
  type GatewayNode,
} from "./two-gateway-connect-harness";

const monitorService: MonitorService = MonitorService.createOrGetMonitorService(
  {
    logLevel: "silent",
    enabled: false,
  },
);
monitorService.init();

const LONG_AGO = () => String(Date.now() - 10 * 60_000);

interface IRecorder {
  workflows: IRecoveryWorkflows;
  /** `recovery:<sessionId>` and `rollback:<sessionId>`, in start order. */
  started: string[];
  timeouts: number[];
  /** What a recovery or rollback run does; default: succeed at once. */
  onRecovery: (sessionId: string) => Promise<void>;
  onRollback: (sessionId: string) => Promise<void>;
}

function recorder(): IRecorder {
  const rec: IRecorder = {
    started: [],
    timeouts: [],
    onRecovery: async () => undefined,
    onRollback: async () => undefined,
    workflows: {
      runRecovery: async (sessionId, timeoutMs) => {
        rec.started.push(`recovery:${sessionId}`);
        rec.timeouts.push(timeoutMs);
        await rec.onRecovery(sessionId);
      },
      runRollback: async (sessionId, ackTimeoutMs) => {
        rec.started.push(`rollback:${sessionId}`);
        rec.timeouts.push(ackTimeoutMs);
        await rec.onRollback(sessionId);
      },
      startRecoveryResponder: async () => undefined,
      deliverPeerRollback: async () => undefined,
      signalRecoverUpdate: async () => undefined,
      signalRecoverUpdateAck: async () => undefined,
      signalRecoverSuccess: async () => undefined,
      signalRollbackAck: async () => undefined,
    },
  };
  return rec;
}

const CONNECT_ATTEMPTS = 3;
const createWorker = jest.mocked(createSatpTemporalWorker);

describe("CrashManager", () => {
  let node: GatewayNode;
  let rec: IRecorder;
  let awaitingDecision: Set<string>;

  beforeEach(async () => {
    rec = recorder();
    awaitingDecision = new Set();
    createWorker.mockReset();
    node = await createStandaloneGatewayNode(monitorService, {
      recoveryWorkflows: rec.workflows,
      isAwaitingExternalDecision: (sessionId) =>
        awaitingDecision.has(sessionId),
      managerOptions: {
        temporalConnectAttempts: CONNECT_ATTEMPTS,
        temporalConnectRetryMs: 1,
      },
    });
  });

  afterEach(async () => {
    node.crashManager.stopScheduler();
    await node.localRepository.destroy();
  });

  /** A session of this gateway (client role) crashed in the given stage. */
  function clientSession(stage: 1 | 2 | 3 = 2): SessionData {
    const peer = { pubKey: node.pubKey, signer: node.signer };
    return makeStageFixture(stage, node, peer).clientSessionData;
  }

  /** A session that exists only in the log, as after a process restart. */
  async function crashed(operation = "init"): Promise<SessionData> {
    const sessionData = clientSession();
    await insertStageLog(node.localRepository, sessionData, operation);
    return sessionData;
  }

  /** A session of the running process, never rebuilt from the log. */
  async function live(
    operation: string,
    timestamp: string,
  ): Promise<SATPSession> {
    const sessionData = clientSession();
    await insertStageLog(
      node.localRepository,
      sessionData,
      operation,
      timestamp,
    );
    const session = SATPSession.recreateSession(sessionData, monitorService);
    node.sessions.set(sessionData.id, session);
    return session;
  }

  const stateOf = (sessionId: string) =>
    node.sessions.get(sessionId)!.getClientSessionData().state;

  describe("at startup", () => {
    it("fails when Temporal stays unreachable, after the configured tries", async () => {
      createWorker.mockRejectedValue(new Error("connection refused"));
      const sessionData = await crashed();

      await expect(node.crashManager.startTemporalWorker()).rejects.toThrow(
        /crash recovery is unavailable.*connection refused/,
      );

      expect(createWorker).toHaveBeenCalledTimes(CONNECT_ATTEMPTS);
      // Without a worker nothing is rebuilt and nothing is detected.
      expect(node.sessions.has(sessionData.id)).toBeFalse();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rec.started).toEqual([]);
    });

    it("starts once Temporal answers, then rebuilds the sessions in the log", async () => {
      createWorker
        .mockRejectedValueOnce(new Error("not ready yet"))
        .mockResolvedValue({
          run: async () => undefined,
          shutdown: async () => undefined,
        } as unknown as ISatpTemporalWorkerHandle);
      const sessionData = await crashed();

      await node.crashManager.startTemporalWorker();

      expect(createWorker).toHaveBeenCalledTimes(2);
      expect(node.sessions.has(sessionData.id)).toBeTrue();
      await node.crashManager.shutdownTemporalWorker();
    });

    it("rebuilds the sessions before the worker takes its first task", async () => {
      const sessionData = await crashed();
      let rebuiltWhenPollingStarted: boolean | undefined;
      createWorker.mockResolvedValue({
        // A workflow left open by the previous process can run an activity
        // as soon as the worker polls, and activities look the session up.
        run: async () => {
          rebuiltWhenPollingStarted = node.sessions.has(sessionData.id);
        },
        shutdown: async () => undefined,
      } as unknown as ISatpTemporalWorkerHandle);

      await node.crashManager.startTemporalWorker();

      expect(rebuiltWhenPollingStarted).toBeTrue();
      await node.crashManager.shutdownTemporalWorker();
    });
  });

  describe("after a restart", () => {
    it("rebuilds every session in the log, not only the first", async () => {
      const ids = [
        (await crashed()).id,
        (await crashed("exec")).id,
        (await crashed("done")).id,
      ];

      await node.crashManager.recoverSessions();

      expect([...node.sessions.keys()].sort()).toEqual([...ids].sort());
    });

    it("rebuilds an asset amount above 2^53 exactly", async () => {
      const amount = BigInt(10) ** BigInt(18) + BigInt(1);
      const sessionData = clientSession();
      sessionData.senderAsset!.amount = amount;
      await insertStageLog(node.localRepository, sessionData, "init");

      await node.crashManager.recoverSessions();

      expect(
        node.sessions.get(sessionData.id)?.getClientSessionData().senderAsset
          ?.amount,
      ).toBe(amount);
    });

    it("rebuilds a session whose newest log row is a ledger proof, not a snapshot", async () => {
      const sessionData = await crashed();
      await insertLedgerActionLog(
        node.localRepository,
        sessionData,
        "lock-asset",
        ["init", "exec", "done"],
        String(Date.now() + 1_000),
      );

      await node.crashManager.recoverSessions();

      expect(node.sessions.get(sessionData.id)?.getClientSessionData().id).toBe(
        sessionData.id,
      );
    });

    it("keeps a session that is already live", async () => {
      const session = await live("init", Date.now().toString());

      await node.crashManager.recoverSessions();

      expect(node.sessions.get(session.getSessionId())).toBe(session);
    });

    it("recovers each rebuilt session through its own workflow", async () => {
      const first = await crashed();
      const second = await crashed("done");
      rec.onRecovery = async (sessionId) => {
        // While recovery runs, the forward handlers are kept off the session.
        expect(stateOf(sessionId)).toBe(State.RECOVERING);
        await concludeSession(
          node.localRepository,
          node.sessions.get(sessionId)!,
          State.RECOVERED,
        );
      };
      await node.crashManager.recoverSessions();

      await node.crashManager.checkSessions();
      await Promise.all(
        [first, second].map((s) =>
          node.crashManager.checkAndResolveCrash(node.sessions.get(s.id)!),
        ),
      );

      expect([...rec.started].sort()).toEqual(
        [`recovery:${first.id}`, `recovery:${second.id}`].sort(),
      );
      // The sessions set no timeout of their own: the gateway's applies.
      expect(rec.timeouts).toEqual([
        TEST_RECOVERY_TIMEOUT_MS,
        TEST_RECOVERY_TIMEOUT_MS,
      ]);
      expect(stateOf(first.id)).toBe(State.RECOVERED);

      // A recovered session is not picked up again.
      await node.crashManager.checkSessions();
      expect(rec.started).toHaveLength(2);
    });

    it("does not act on a session that had concluded before the restart", async () => {
      const sessionData = await crashed();
      const beforeConclusion = clone(SessionDataSchema, sessionData);
      await concludeSession(
        node.localRepository,
        SATPSession.recreateSession(sessionData, monitorService),
        State.REJECTED,
      );
      // A snapshot logged in the same millisecond as the conclusion, under
      // a type that sorts after it: the conclusion is still the latest state.
      const conclusion = await node.localRepository.readById(
        getSatpLogKey(sessionData.id, TERMINAL_STATE_LOG_TYPE, "done"),
      );
      await node.localRepository.upsert({
        sessionId: sessionData.id,
        type: "wrap-token-client",
        key: getSatpLogKey(sessionData.id, "wrap-token-client", "init"),
        operation: "init",
        timestamp: conclusion.timestamp,
        data: safeStableStringify(beforeConclusion)!,
        sequenceNumber: Number(beforeConclusion.lastSequenceNumber),
      });

      await node.crashManager.recoverSessions();
      await node.crashManager.checkAndResolveCrash(
        node.sessions.get(sessionData.id)!,
      );

      expect(stateOf(sessionData.id)).toBe(State.REJECTED);
      expect(rec.started).toEqual([]);
    });

    it("rolls back once, after every recovery attempt failed", async () => {
      const sessionData = await crashed();
      rec.onRecovery = async () => {
        throw new Error("counterparty unreachable");
      };
      await node.crashManager.recoverSessions();

      await node.crashManager.checkAndResolveCrash(
        node.sessions.get(sessionData.id)!,
      );

      expect(rec.started).toEqual([
        ...Array(TEST_MAX_RECOVERY_RETRIES).fill(`recovery:${sessionData.id}`),
        `rollback:${sessionData.id}`,
      ]);
    });

    it("runs one resolution per session even when checked concurrently", async () => {
      const sessionData = await crashed();
      let release: () => void = () => undefined;
      rec.onRecovery = () =>
        new Promise<void>((resolve) => {
          release = resolve;
        });
      await node.crashManager.recoverSessions();
      const session = node.sessions.get(sessionData.id)!;

      const first = node.crashManager.checkAndResolveCrash(session);
      const second = node.crashManager.checkAndResolveCrash(session);
      while (rec.started.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const pass = node.crashManager.checkSessions();
      release();
      await Promise.all([first, second, pass]);

      expect(rec.started).toEqual([`recovery:${sessionData.id}`]);
    });
  });

  describe("for a session of the running process", () => {
    it("rolls back when the counterparty stayed silent past the timeout", async () => {
      const session = await live("done", LONG_AGO());

      await node.crashManager.checkAndResolveCrash(session);

      expect(rec.started).toEqual([`rollback:${session.getSessionId()}`]);
    });

    it("does not time out a session waiting on an external decision", async () => {
      const session = await live("done", LONG_AGO());
      awaitingDecision.add(session.getSessionId());

      await node.crashManager.checkAndResolveCrash(session);

      expect(rec.started).toEqual([]);
    });

    it("leaves a held session alone", async () => {
      const session = await live("done", LONG_AGO());
      await holdSession(node.localRepository, session, "operator hold");

      await node.crashManager.checkAndResolveCrash(session);

      expect(rec.started).toEqual([]);
    });

    it("backs off after a failed rollback instead of retrying on the next pass", async () => {
      const session = await live("done", LONG_AGO());
      rec.onRollback = async () => {
        throw new Error("Temporal unavailable");
      };

      await node.crashManager.checkAndResolveCrash(session);
      await node.crashManager.checkSessions();
      await node.crashManager.checkSessions();

      expect(rec.started).toEqual([`rollback:${session.getSessionId()}`]);
    });
  });
});
