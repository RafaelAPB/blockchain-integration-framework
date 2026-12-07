/**
 * Two-gateway crash-recovery and rollback over a real ConnectRPC transport
 * (draft-belchior-satp-gateway-recovery-06 §5).
 *
 * Both gateways are fully composed (see two-gateway-connect-harness.ts).
 * The recovery and rollback workflows are the real functions, hosted
 * in-process instead of on a Temporal server, so these tests cover message
 * order, signatures, hash binding and ledger effects, not Temporal's own
 * guarantees (retries, durability).
 */
jest.mock(
  "@temporalio/workflow",
  () => jest.requireActual("./in-process-temporal").workflowRuntimeMock,
);

import "jest-extended";
import { Code, ConnectError, type Interceptor } from "@connectrpc/connect";
import {
  readSessionHold,
  type CrashRecoveryClient,
} from "../../../../main/typescript/core/crash-management/recovery-messages";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import { COUNTERPARTY_LOG_TYPE_PREFIX } from "../../../../main/typescript/core/types";
import type {
  RecoverRequest,
  RecoverResponse,
  RecoverUpdateRequest,
  RollbackAckRequest,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  State,
  type SessionData,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import {
  createWiredGatewayPair,
  insertLedgerActionLog,
  insertStageLog,
  makeCommitStageFixture,
  makeStageFixture,
  RECIPIENT_NETWORK_ID,
  shutdownGatewayPair,
  TRANSFER_AMOUNT,
  type GatewayNode,
  type GatewayPair,
  type StageFixture,
} from "./two-gateway-connect-harness";

const monitorService: MonitorService = MonitorService.createOrGetMonitorService(
  {
    logLevel: "silent",
    enabled: false,
  },
);
monitorService.init();

/** Older than any staleness threshold used here. */
const LONG_AGO = () => String(Date.now() - 10 * 60_000);
const EVEN_LONGER_AGO = () => String(Date.now() - 20 * 60_000);

let pair: GatewayPair;

async function newPair(
  options: Parameters<typeof createWiredGatewayPair>[1] = {},
): Promise<GatewayPair> {
  pair = await createWiredGatewayPair(monitorService, options);
  return pair;
}

afterEach(async () => {
  if (pair) {
    await shutdownGatewayPair(pair);
    pair = undefined as unknown as GatewayPair;
  }
});

function crashClientOf(from: GatewayNode, networkId: string) {
  return from.orchestrator
    .getChannel(networkId)
    .clients.get("crash") as unknown as CrashRecoveryClient;
}

function stateOf(node: GatewayNode, sessionId: string): State {
  const session = node.sessions.get(sessionId)!;
  return session.hasClientSessionData()
    ? session.getClientSessionData().state
    : session.getServerSessionData().state;
}

function methods(node: GatewayNode): string[] {
  return node.wire.map((call) => call.method);
}

async function counterpartyRows(node: GatewayNode, sessionId: string) {
  const rows = await node.localRepository.fetchLogsFromSequence(sessionId, -1);
  return rows.filter((row) =>
    row.type.startsWith(COUNTERPARTY_LOG_TYPE_PREFIX),
  );
}

/**
 * The client crashed mid-stage: it logged the stage's first message
 * (`init`), the server completed the stage. Both gateways then restart and
 * rebuild their sessions from their own logs.
 */
async function crashClientMidStage(
  stage: 1 | 2 | 3,
  mutate: (fixture: StageFixture) => void = () => undefined,
  target: GatewayPair = pair,
): Promise<StageFixture> {
  const fixture = makeStageFixture(stage, target.client, target.server);
  mutate(fixture);
  await insertStageLog(
    target.client.localRepository,
    fixture.clientSessionData,
    "init",
  );
  await insertStageLog(
    target.server.localRepository,
    fixture.serverSessionData,
    "done",
  );
  await target.client.crashManager.recoverSessions();
  await target.server.crashManager.recoverSessions();
  return fixture;
}

/** Runs crash detection and resolution for one session on one node. */
async function resolve(node: GatewayNode, sessionId: string): Promise<void> {
  await node.crashManager.checkAndResolveCrash(node.sessions.get(sessionId)!);
}

/**
 * A live session in which the client locked and the server minted (core-16
 * Figure 2 steps 2.1 and 3.2), with both gateways now waiting on each other
 * for longer than the timeout.
 */
async function lockedAndMinted(
  mutate: (fixture: StageFixture) => void = () => undefined,
): Promise<StageFixture> {
  const fixture = makeCommitStageFixture(pair.client, pair.server);
  mutate(fixture);

  const install = async (
    node: GatewayNode,
    sessionData: SessionData,
    actionType: string,
  ) => {
    node.sessions.set(
      fixture.sessionId,
      SATPSession.recreateSession(sessionData, monitorService),
    );
    await insertStageLog(node.localRepository, sessionData, "done", LONG_AGO());
    await insertLedgerActionLog(
      node.localRepository,
      sessionData,
      actionType,
      ["init", "exec", "done"],
      EVEN_LONGER_AGO(),
    );
  };
  await install(pair.client, fixture.clientSessionData, "lock-asset");
  await install(pair.server, fixture.serverSessionData, "mint-asset");
  pair.client.ledger.locked = TRANSFER_AMOUNT;
  pair.server.ledger.minted = TRANSFER_AMOUNT;
  return fixture;
}

/** Fails calls of one RPC on a channel, as a dropped message would. */
function dropping(method: string): Interceptor {
  return (next) => async (req) => {
    if (req.method.name === method) {
      throw new ConnectError(`${method} dropped`, Code.Unavailable);
    }
    return next(req);
  };
}

describe("recovery between two gateways", () => {
  it.each([1, 2, 3] as const)(
    "recovers a client that crashed in stage %i",
    async (stage) => {
      await newPair();
      const { sessionId } = await crashClientMidStage(stage);

      await resolve(pair.client, sessionId);
      await pair.server.workflows.settled();

      expect(stateOf(pair.client, sessionId)).toBe(State.RECOVERED);
      // Draft §5.4.2: RECOVER, RECOVER-UPDATE, RECOVER-UPDATE-ACK,
      // RECOVER-SUCCESS, each answered by a receipt.
      expect(methods(pair.client)).toEqual(["Recover", "RecoverUpdateAck"]);
      expect(methods(pair.server)).toEqual(["RecoverUpdate", "RecoverSuccess"]);
      expect(pair.server.workflows.ended).toEqual([
        { key: `responder:${sessionId}` },
      ]);

      // The server's entry was stored, but not as the client's own state.
      expect(await counterpartyRows(pair.client, sessionId)).toHaveLength(1);
      const latest =
        await pair.client.localRepository.readLastestLog(sessionId);
      expect(JSON.parse(latest.data).role).toBe(
        pair.client.sessions.get(sessionId)!.getClientSessionData().role,
      );
      expect(JSON.parse(latest.data).state).toBe(State.RECOVERED);
    },
  );

  it("recovers a server that crashed (the destination gateway sends RECOVER)", async () => {
    await newPair();
    const fixture = makeStageFixture(2, pair.client, pair.server);
    await insertStageLog(
      pair.client.localRepository,
      fixture.clientSessionData,
      "done",
    );
    await insertStageLog(
      pair.server.localRepository,
      fixture.serverSessionData,
      "exec",
    );
    await pair.client.crashManager.recoverSessions();
    await pair.server.crashManager.recoverSessions();

    await resolve(pair.server, fixture.sessionId);
    await pair.client.workflows.settled();

    expect(stateOf(pair.server, fixture.sessionId)).toBe(State.RECOVERED);
    expect(methods(pair.server)).toEqual(["Recover", "RecoverUpdateAck"]);
    expect(methods(pair.client)).toEqual(["RecoverUpdate", "RecoverSuccess"]);
  });

  it("recovers a client that crashed in stage 0, before the recipient network id was recorded", async () => {
    await newPair();
    const fixture = makeStageFixture(1, pair.client, pair.server);
    fixture.clientSessionData.recipientGatewayNetworkId = "";
    await insertStageLog(
      pair.client.localRepository,
      fixture.clientSessionData,
      "init",
    );
    await insertStageLog(
      pair.server.localRepository,
      fixture.serverSessionData,
      "done",
    );
    await pair.client.crashManager.recoverSessions();
    await pair.server.crashManager.recoverSessions();

    await resolve(pair.client, fixture.sessionId);

    expect(stateOf(pair.client, fixture.sessionId)).toBe(State.RECOVERED);
  });

  it("completes when the counterparty has nothing newer (empty RECOVER-UPDATE, draft §5.4.1)", async () => {
    await newPair();
    const fixture = makeStageFixture(2, pair.client, pair.server);
    // The client is ahead: the server has no entry at or after its sequence.
    fixture.clientSessionData.lastSequenceNumber = BigInt(5);
    await insertStageLog(
      pair.client.localRepository,
      fixture.clientSessionData,
      "init",
    );
    await insertStageLog(
      pair.server.localRepository,
      fixture.serverSessionData,
      "done",
    );
    await pair.client.crashManager.recoverSessions();
    await pair.server.crashManager.recoverSessions();

    await resolve(pair.client, fixture.sessionId);

    expect(stateOf(pair.client, fixture.sessionId)).toBe(State.RECOVERED);
    const update = pair.server.wire[0].request as RecoverUpdateRequest;
    expect(update.recoveredLogs?.entries).toHaveLength(0);
    expect(await counterpartyRows(pair.client, fixture.sessionId)).toHaveLength(
      0,
    );
  });

  it("recovers several sessions at once without mixing them up", async () => {
    await newPair();
    const fixtures = [
      await crashClientMidStage(1),
      await crashClientMidStage(2),
      await crashClientMidStage(3),
    ];

    await pair.client.crashManager.checkSessions();
    await pair.client.workflows.settled();
    await pair.server.workflows.settled();

    for (const { sessionId } of fixtures) {
      expect(stateOf(pair.client, sessionId)).toBe(State.RECOVERED);
      const rows = await counterpartyRows(pair.client, sessionId);
      expect(rows).toHaveLength(1);
      expect(rows[0].sessionId).toBe(sessionId);
    }
  });

  it("does not recover when RECOVER is altered in transit", async () => {
    await newPair({
      clientToServerInterceptors: [
        (next) => async (req) => {
          if (req.method.name === "Recover") {
            (req.message as RecoverRequest).sequenceNumber += BigInt(1);
          }
          return next(req);
        },
      ],
    });
    const { sessionId } = await crashClientMidStage(2);

    await resolve(pair.client, sessionId);

    const refusals = pair.client.wire.filter((c) => c.method === "Recover");
    expect(refusals).toHaveLength(3);
    for (const call of refusals) {
      expect(ConnectError.from(call.error).code).toBe(Code.Unauthenticated);
    }
    expect(methods(pair.server)).not.toContain("RecoverUpdate");
    expect(stateOf(pair.client, sessionId)).not.toBe(State.RECOVERED);
  });

  it("does not trust a RECOVER receipt whose signature was replaced in transit", async () => {
    await newPair({
      clientToServerInterceptors: [
        (next) => async (req) => {
          const res = await next(req);
          if (req.method.name === "Recover") {
            (res.message as RecoverResponse).serverSignature = "00".repeat(64);
          }
          return res;
        },
      ],
    });
    const { sessionId } = await crashClientMidStage(2);

    await resolve(pair.client, sessionId);

    expect(stateOf(pair.client, sessionId)).not.toBe(State.RECOVERED);
    const recoveryRuns = pair.client.workflows.ended.filter((run) =>
      run.key.startsWith("recovery:"),
    );
    expect(recoveryRuns).toHaveLength(3);
    for (const run of recoveryRuns) {
      expect((run.error as { type?: string }).type).toBe(
        "InvalidServerSignature",
      );
    }
  });

  it("stores nothing from a RECOVER-UPDATE altered in transit", async () => {
    await newPair({
      serverToClientInterceptors: [
        (next) => async (req) => {
          if (req.method.name === "RecoverUpdate") {
            const update = req.message as RecoverUpdateRequest;
            update.recoveredLogs!.entries[0].sequenceNumber += BigInt(1);
          }
          return next(req);
        },
      ],
    });
    const { sessionId } = await crashClientMidStage(2);

    await resolve(pair.client, sessionId);

    expect(await counterpartyRows(pair.client, sessionId)).toHaveLength(0);
    expect(stateOf(pair.client, sessionId)).not.toBe(State.RECOVERED);
  }, 30_000);

  it("answers a repeated RECOVER with one clean exchange", async () => {
    await newPair();
    const { sessionId } = await crashClientMidStage(2);

    await resolve(pair.client, sessionId);
    await pair.server.workflows.settled();
    const first = pair.client.wire[0].request as RecoverRequest;

    // The same signed RECOVER again, after the session recovered.
    await crashClientOf(pair.client, RECIPIENT_NETWORK_ID).recover(first);
    await pair.server.workflows.settled();

    // The server answers again, but the client no longer expects an update.
    expect(stateOf(pair.client, sessionId)).toBe(State.RECOVERED);
    expect(await counterpartyRows(pair.client, sessionId)).toHaveLength(1);
  });
});

describe("rollback between two gateways", () => {
  it("unlocks on the source and burns on the destination, then both sessions are rejected", async () => {
    await newPair();
    const { sessionId } = await lockedAndMinted();

    await resolve(pair.client, sessionId);
    await pair.server.workflows.settled();

    expect(pair.client.ledger.locked).toBe(0);
    expect(pair.server.ledger.minted).toBe(0);
    expect(pair.client.ledger.calls).toEqual(["unlockAsset"]);
    expect(pair.server.ledger.calls).toEqual(["burnAsset"]);
    expect(stateOf(pair.client, sessionId)).toBe(State.REJECTED);
    expect(stateOf(pair.server, sessionId)).toBe(State.REJECTED);

    // ROLLBACK is answered by a receipt; the result comes in ROLLBACK-ACK.
    expect(methods(pair.client)).toEqual(["Rollback"]);
    expect(methods(pair.server)).toEqual(["RollbackAck"]);
    const ack = pair.server.wire[0].request as RollbackAckRequest;
    expect(ack.success).toBeTrue();
    expect(ack.actionsPerformed).toEqual(["BURN_MINTED_ASSET"]);
    expect(ack.hashRollbackMessage).not.toBe("");
  });

  it("burns once when ROLLBACK is delivered twice", async () => {
    await newPair();
    const { sessionId } = await lockedAndMinted();
    await resolve(pair.client, sessionId);
    await pair.server.workflows.settled();
    const rollback = pair.client.wire[0].request;

    await crashClientOf(pair.client, RECIPIENT_NETWORK_ID).rollback(
      rollback as never,
    );
    await pair.server.workflows.settled();

    expect(pair.server.ledger.calls).toEqual(["burnAsset"]);
    expect(pair.server.ledger.minted).toBe(0);
    // The repeat is acknowledged again.
    expect(methods(pair.server)).toEqual(["RollbackAck", "RollbackAck"]);
  });

  it("compensates once on each ledger when both gateways roll back at the same time", async () => {
    await newPair();
    const { sessionId } = await lockedAndMinted();

    await Promise.all([
      resolve(pair.client, sessionId),
      resolve(pair.server, sessionId),
    ]);
    await pair.client.workflows.settled();
    await pair.server.workflows.settled();

    expect(pair.client.ledger.calls).toEqual(["unlockAsset"]);
    expect(pair.server.ledger.calls).toEqual(["burnAsset"]);
    expect(stateOf(pair.client, sessionId)).toBe(State.REJECTED);
    expect(stateOf(pair.server, sessionId)).toBe(State.REJECTED);
  });

  it("holds the session when the counterparty never confirms its rollback", async () => {
    await newPair({ serverToClientInterceptors: [dropping("RollbackAck")] });
    const { sessionId } = await lockedAndMinted();

    await resolve(pair.client, sessionId);
    await pair.server.workflows.settled();

    // The local rollback stands; the session waits for an operator.
    expect(pair.client.ledger.locked).toBe(0);
    expect(stateOf(pair.client, sessionId)).toBe(State.ERROR);
    expect(await readSessionHold(pair.client.localRepository, sessionId)).toBe(
      "peer rollback unconfirmed",
    );
    // ROLLBACK was re-sent; the destination still burned exactly once.
    expect(methods(pair.client)).toEqual(["Rollback", "Rollback", "Rollback"]);
    expect(pair.server.ledger.calls).toEqual(["burnAsset"]);

    // A held session is left alone by later detection passes.
    await resolve(pair.client, sessionId);
    expect(methods(pair.client)).toHaveLength(3);
  }, 30_000);

  it("refuses to roll back once the source asset was burned (point of no return)", async () => {
    await newPair();
    const { sessionId, clientSessionData } = await lockedAndMinted();
    await insertLedgerActionLog(
      pair.client.localRepository,
      clientSessionData,
      "burn-asset",
      ["init", "exec", "done"],
      EVEN_LONGER_AGO(),
    );
    pair.client.ledger.locked = 0;

    await resolve(pair.client, sessionId);

    expect(pair.client.ledger.calls).toEqual([]);
    expect(methods(pair.client)).toEqual([]);
    expect(pair.server.ledger.minted).toBe(TRANSFER_AMOUNT);
    expect(stateOf(pair.client, sessionId)).toBe(State.ERROR);
    expect(await readSessionHold(pair.client.localRepository, sessionId)).toBe(
      "local rollback REFUSED",
    );
  });

  it("sends no ROLLBACK when its own compensation failed, and does not retry it", async () => {
    await newPair();
    const { sessionId } = await lockedAndMinted();
    pair.client.ledger.failNext = "unlockAsset";

    await resolve(pair.client, sessionId);

    // The counterparty is not told to undo anything the source did not undo.
    expect(methods(pair.client)).toEqual([]);
    expect(pair.server.ledger.minted).toBe(TRANSFER_AMOUNT);
    expect(pair.client.ledger.locked).toBe(TRANSFER_AMOUNT);
    expect(stateOf(pair.client, sessionId)).toBe(State.ERROR);
    expect(await readSessionHold(pair.client.localRepository, sessionId)).toBe(
      "local rollback FAILED",
    );

    await resolve(pair.client, sessionId);
    expect(pair.client.ledger.calls).toEqual(["unlockAsset"]);
  });

  it("holds both sessions when the counterparty reports that its rollback failed", async () => {
    await newPair();
    const { sessionId } = await lockedAndMinted();
    pair.server.ledger.failNext = "burnAsset";

    await resolve(pair.client, sessionId);
    await pair.server.workflows.settled();

    const ack = pair.server.wire[0].request as RollbackAckRequest;
    expect(ack.success).toBeFalse();
    expect(ack.failedActions).toHaveLength(1);
    expect(ack.failedActions[0]).toStartWith("BURN_MINTED_ASSET (FAILED)");
    // The source is unlocked while the destination still holds the mint:
    // neither session may be reported as cleanly rolled back.
    expect(pair.client.ledger.locked).toBe(0);
    expect(pair.server.ledger.minted).toBe(TRANSFER_AMOUNT);
    expect(stateOf(pair.client, sessionId)).toBe(State.ERROR);
    expect(stateOf(pair.server, sessionId)).toBe(State.ERROR);
    expect(pair.server.ledger.calls).toEqual(["burnAsset"]);
  });

  it("unlocks on a client that comes back after the server already rolled back", async () => {
    let clientDown = true;
    await newPair({
      serverToClientInterceptors: [
        (next) => async (req) => {
          if (clientDown) {
            throw new ConnectError("client gateway is down", Code.Unavailable);
          }
          return next(req);
        },
      ],
    });
    const { sessionId } = await lockedAndMinted();
    // The client process died: its session exists only in its log.
    pair.client.sessions.delete(sessionId);

    // The server gives up on the silent client, undoes its mint and, with
    // nobody to confirm, holds the session.
    await resolve(pair.server, sessionId);
    expect(pair.server.ledger.minted).toBe(0);
    expect(await readSessionHold(pair.server.localRepository, sessionId)).toBe(
      "peer rollback unconfirmed",
    );

    clientDown = false;
    await pair.client.crashManager.recoverSessions();
    await resolve(pair.client, sessionId);
    await pair.server.workflows.settled();

    // The server refuses RECOVER once; the client then rolls back instead
    // of ending up recovered with its asset locked for good.
    expect(methods(pair.client)).toEqual(["Recover", "Rollback"]);
    expect(ConnectError.from(pair.client.wire[0].error).code).toBe(
      Code.Aborted,
    );
    expect(pair.client.ledger.locked).toBe(0);
    expect(pair.client.ledger.calls).toEqual(["unlockAsset"]);
    expect(pair.server.ledger.calls).toEqual(["burnAsset"]);
    expect(stateOf(pair.client, sessionId)).toBe(State.REJECTED);
    // The client's ROLLBACK is the confirmation the server was waiting for.
    expect(stateOf(pair.server, sessionId)).toBe(State.REJECTED);
    expect(
      await readSessionHold(pair.server.localRepository, sessionId),
    ).toBeUndefined();
  }, 30_000);
});
