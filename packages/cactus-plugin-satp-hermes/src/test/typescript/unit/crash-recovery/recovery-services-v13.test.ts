/**
 * What the receiving side of the crash-recovery channel refuses
 * (draft-belchior-satp-gateway-recovery-06 §5.3), and the session guards
 * that keep forward processing off a concluded or recovering session.
 * The accepted exchanges are covered end to end by
 * unit/crash-recovery/two-gateway-convergence-v13.test.ts.
 */
import "jest-extended";
import { create, type Message } from "@bufbuild/protobuf";
import {
  JsObjectSigner,
  Secp256k1Keys,
} from "@hyperledger-cacti/cactus-common";
import { v4 as uuidv4 } from "uuid";
import { Code } from "@connectrpc/connect";
import { toConnectError } from "../../../../main/typescript/core/crash-management/crash-handler";
import { CrashRecoveryClientService } from "../../../../main/typescript/core/crash-management/client-service";
import {
  concludeSession,
  hashRecoveryMessage,
  holdSession,
  MAX_RECOVERED_LOG_ENTRIES,
  saveExchangeHash,
  signRecoveryMessage,
  toLogEntryProto,
  verifyRecoveryMessage,
} from "../../../../main/typescript/core/crash-management/recovery-messages";
import { ROLLBACK_STATUS } from "../../../../main/typescript/core/crash-management/rollback/base-rollback-strategy";
import { CrashRecoveryServerService } from "../../../../main/typescript/core/crash-management/server-service";
import { SATP_CORE_VERSION } from "../../../../main/typescript/core/constants";
import {
  RecoveryBackupGatewayNotSupportedError,
  RecoveryHashMismatchError,
  RecoveryLogEntryRejectedError,
  RecoverySessionNotFoundError,
  RecoverySessionRolledBackError,
  RecoveryUnexpectedMessageError,
  RollbackPastPointOfNoReturnError,
} from "../../../../main/typescript/core/errors/crash-recovery-errors";
import {
  SessionDataNotLoadedCorrectlyError,
  SignatureVerificationError,
} from "../../../../main/typescript/core/errors/satp-service-errors";
import type { SATPLogger as Logger } from "../../../../main/typescript/core/satp-logger";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import { SessionType } from "../../../../main/typescript/core/session-utils";
import {
  COUNTERPARTY_LOG_TYPE_PREFIX,
  type LocalLog,
} from "../../../../main/typescript/core/types";
import type { LogEntry } from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/crash_recovery_log_pb";
import { LockType } from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import {
  RecoverRequestSchema,
  RecoverResponseSchema,
  RecoverSuccessRequestSchema,
  RecoverSuccessResponseSchema,
  RecoverUpdateAckRequestSchema,
  RecoverUpdateRequestSchema,
  RollbackAckRequestSchema,
  RollbackRequestSchema,
  type RecoverRequest,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  SessionDataSchema,
  State,
  Type,
  type SessionData,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import type { IRollbackOutcome } from "../../../../main/typescript/temporal/workflow-ids";
import {
  bufArray2HexStr,
  type GenMessage,
} from "../../../../main/typescript/utils/gateway-utils";
import {
  createStandaloneGatewayNode,
  insertStageLog,
  makeStageFixture,
  type GatewayNode,
} from "./two-gateway-connect-harness";

const monitorService = MonitorService.createOrGetMonitorService({
  logLevel: "silent",
  enabled: false,
});
monitorService.init();

const logger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger;

function newIdentity() {
  const keyPair = Secp256k1Keys.generateKeyPairsBuffer();
  return {
    pubKey: bufArray2HexStr(keyPair.publicKey),
    signer: new JsObjectSigner({
      privateKey: new Uint8Array(keyPair.privateKey),
    }),
  };
}

const ROLLED_BACK: IRollbackOutcome = {
  status: ROLLBACK_STATUS.COMPLETED,
  completed: true,
  actionsPerformed: ["UNLOCK_ASSET"],
  failedActions: [],
  proofs: [],
};

const STEP_TIMEOUT_MS = 2_500;

describe("crash-recovery server service", () => {
  /** The gateway under test. */
  let node: GatewayNode;
  let service: CrashRecoveryServerService;
  /** Its counterparty, and a third gateway that is not part of the session. */
  const peer = newIdentity();
  const stranger = newIdentity();
  /** The message, signed by a gateway that is not part of the session. */
  const bySomeoneElse = <T extends Message>(schema: GenMessage<T>, msg: T): T =>
    signRecoveryMessage(stranger.signer, schema, msg);
  const peerMessages = new CrashRecoveryClientService(logger, peer.signer);

  beforeEach(async () => {
    node = await createStandaloneGatewayNode(monitorService);
    service = new CrashRecoveryServerService(
      node.localRepository,
      node.sessions,
      node.signer,
      logger,
      monitorService,
      { timeoutMs: STEP_TIMEOUT_MS, maxRetries: 3 },
    );
  });

  afterEach(async () => {
    node.crashManager.stopScheduler();
    await node.localRepository.destroy();
  });

  const allRows = (sessionId: string): Promise<LocalLog[]> =>
    node.localRepository.fetchLogsFromSequence(sessionId, -1);
  const counterpartyRows = async (sessionId: string): Promise<LocalLog[]> =>
    (await allRows(sessionId)).filter((row) =>
      row.type.startsWith(COUNTERPARTY_LOG_TYPE_PREFIX),
    );

  describe("as the gateway that did not crash", () => {
    /** The peer's (stale) view of the session, used to build its messages. */
    let peerView: SessionData;
    let own: SessionData;

    beforeEach(async () => {
      const fixture = makeStageFixture(2, peer, node);
      peerView = fixture.clientSessionData;
      own = fixture.serverSessionData;
      await insertStageLog(node.localRepository, own, "done");
      node.sessions.set(
        own.id,
        SATPSession.recreateSession(own, monitorService),
      );
    });

    const recover = () =>
      peerMessages.createRecoverRequest(peerView, Date.now());
    const resign = (request: RecoverRequest): RecoverRequest =>
      signRecoveryMessage(peer.signer, RecoverRequestSchema, request);

    it("accepts RECOVER and answers with a receipt signed by this gateway", async () => {
      const request = recover();

      const accepted = await service.handleRecover(request);

      expect(accepted.response.received).toBeTrue();
      expect(
        verifyRecoveryMessage(
          node.signer,
          RecoverResponseSchema,
          accepted.response,
          node.pubKey,
        ),
      ).toBeTrue();
      expect(accepted.hashRecoverMessage).toBe(
        hashRecoveryMessage(RecoverRequestSchema, request),
      );
      expect(accepted.fromSequenceNumber).toBe(1);
      expect(accepted.timeoutMs).toBe(STEP_TIMEOUT_MS);
    });

    it.each<[string, () => Promise<unknown>]>([
      [
        "RECOVER",
        () =>
          service.handleRecover(bySomeoneElse(RecoverRequestSchema, recover())),
      ],
      [
        "RECOVER-UPDATE-ACK",
        () =>
          service.handleRecoverUpdateAck(
            bySomeoneElse(
              RecoverUpdateAckRequestSchema,
              peerMessages.createRecoverUpdateAckRequest(
                peerView,
                true,
                "h",
                [],
              ),
            ),
          ),
      ],
      [
        "ROLLBACK",
        () =>
          service.handleRollback(
            bySomeoneElse(
              RollbackRequestSchema,
              peerMessages.createRollbackRequest(peerView, ROLLED_BACK),
            ),
          ),
      ],
      [
        "ROLLBACK-ACK",
        () =>
          service.handleRollbackAck(
            bySomeoneElse(
              RollbackAckRequestSchema,
              peerMessages.createRollbackAckRequest(peerView, ROLLED_BACK, ""),
            ),
          ),
      ],
    ])(
      "refuses %s signed by a gateway that is not the counterparty",
      async (_message, send) => {
        await expect(send()).rejects.toThrow(SignatureVerificationError);
      },
    );

    it("refuses RECOVER from a backup gateway: primary-backup mode is not implemented", async () => {
      const request = recover();
      request.isBackup = true;

      await expect(service.handleRecover(resign(request))).rejects.toThrow(
        RecoveryBackupGatewayNotSupportedError,
      );
    });

    it("refuses RECOVER for a session it does not know", async () => {
      const request = recover();
      request.sessionId = uuidv4();

      await expect(service.handleRecover(resign(request))).rejects.toThrow(
        RecoverySessionNotFoundError,
      );
    });

    it("refuses RECOVER with a negative sequence number", async () => {
      const request = recover();
      request.sequenceNumber = BigInt(-1);

      await expect(service.handleRecover(resign(request))).rejects.toThrow(
        RecoveryUnexpectedMessageError,
      );
    });

    it("refuses RECOVER whose last-entry timestamp is in the future", async () => {
      const request = recover();
      request.lastEntryTimestamp = BigInt(Date.now() + 60 * 60_000);

      await expect(service.handleRecover(resign(request))).rejects.toThrow(
        /in the future/,
      );
    });

    it.each(["not-a-stage", "SATP_STAGE_0"])(
      "refuses RECOVER reporting phase %s, which this session cannot be in",
      async (satpPhase) => {
        const request = recover();
        request.satpPhase = satpPhase;

        await expect(service.handleRecover(resign(request))).rejects.toThrow(
          RecoveryUnexpectedMessageError,
        );
      },
    );

    it.each<[string, () => Promise<void>]>([
      [
        "it already sent ROLLBACK for",
        () =>
          saveExchangeHash(
            node.localRepository,
            own,
            "rollback-sent",
            "hash-of-the-rollback-that-was-sent",
          ),
      ],
      [
        "it concluded as rolled back",
        () =>
          concludeSession(
            node.localRepository,
            node.sessions.get(own.id)!,
            State.REJECTED,
          ),
      ],
      [
        "it holds for an operator",
        () =>
          holdSession(
            node.localRepository,
            node.sessions.get(own.id)!,
            "local rollback FAILED",
          ),
      ],
    ])(
      "refuses RECOVER for a session %s, so the sender rolls back instead",
      async (_what, arrange) => {
        await arrange();

        await expect(service.handleRecover(recover())).rejects.toThrow(
          RecoverySessionRolledBackError,
        );
      },
    );

    it("refuses ROLLBACK once the transfer completed", async () => {
      node.sessions.get(own.id)!.getServerSessionData().state = State.COMPLETED;
      const request = peerMessages.createRollbackRequest(peerView, ROLLED_BACK);

      await expect(service.handleRollback(request)).rejects.toThrow(
        RollbackPastPointOfNoReturnError,
      );
    });

    it("refuses a ROLLBACK that reports the sender did not roll back", async () => {
      const request = peerMessages.createRollbackRequest(peerView, {
        ...ROLLED_BACK,
        status: ROLLBACK_STATUS.FAILED,
        completed: false,
      });

      await expect(service.handleRollback(request)).rejects.toThrow(
        /did not roll back/,
      );
    });

    it("records an accepted ROLLBACK so the answer can be bound to it", async () => {
      const request = peerMessages.createRollbackRequest(peerView, ROLLED_BACK);

      const accepted = await service.handleRollback(request);

      expect(accepted.hashRollbackMessage).toBe(
        hashRecoveryMessage(RollbackRequestSchema, request),
      );
    });

    it("accepts a ROLLBACK-ACK with no hash only while it has sent no ROLLBACK", async () => {
      const ack = () =>
        peerMessages.createRollbackAckRequest(peerView, ROLLED_BACK, "");

      await expect(service.handleRollbackAck(ack())).resolves.toMatchObject({
        received: true,
      });

      await saveExchangeHash(
        node.localRepository,
        own,
        "rollback-sent",
        "hash-of-the-rollback-that-was-sent",
      );
      await expect(service.handleRollbackAck(ack())).rejects.toThrow(
        RecoveryHashMismatchError,
      );
    });
  });

  describe("as the gateway that crashed", () => {
    const HASH_RECOVER = "hash-of-the-recover-that-was-sent";
    let peerView: SessionData;
    let own: SessionData;

    beforeEach(async () => {
      const fixture = makeStageFixture(2, node, peer);
      peerView = fixture.serverSessionData;
      own = fixture.clientSessionData;
      own.state = State.RECOVERING;
      await insertStageLog(node.localRepository, own, "init");
      node.sessions.set(
        own.id,
        SATPSession.recreateSession(own, monitorService),
      );
      await saveExchangeHash(
        node.localRepository,
        own,
        "recover-sent",
        HASH_RECOVER,
      );
    });

    const entry = (overrides: Partial<LogEntry> = {}): LogEntry =>
      Object.assign(
        toLogEntryProto(
          {
            sessionId: peerView.id,
            type: "stage2",
            key: "unused",
            operation: "done",
            timestamp: Date.now().toString(),
            data: JSON.stringify({ note: "counterparty stage 2" }),
            sequenceNumber: 2,
          },
          peerView,
        ),
        overrides,
      );

    const update = (entries: LogEntry[], hash = HASH_RECOVER) =>
      peerMessages.createRecoverUpdateRequest(peerView, hash, 1, entries);

    it("stores the counterparty's entries apart from its own log", async () => {
      const accepted = await service.handleRecoverUpdate(update([entry()]));

      const rows = await counterpartyRows(own.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].data).toBe(
        JSON.stringify({ note: "counterparty stage 2" }),
      );
      expect(accepted.entriesChanged).toEqual([entry().payloadHash]);
      // Its own latest state is still its own snapshot.
      const latest = await node.localRepository.readLastestLog(own.id);
      expect(latest.type).toBe("stage2");
      expect(latest.operation).toBe("init");
    });

    it.each<[string, () => LogEntry]>([
      ["names another session", () => entry({ sessionId: uuidv4() })],
      [
        "carries a payload that does not match its hash",
        () => entry({ payload: Buffer.from("tampered", "utf-8") }),
      ],
      [
        "has a negative sequence number",
        () => entry({ sequenceNumber: BigInt(-1) }),
      ],
    ])(
      "stores nothing when one entry %s, even after valid ones",
      async (_reason, bad) => {
        await expect(
          service.handleRecoverUpdate(update([entry(), bad()])),
        ).rejects.toThrow(RecoveryLogEntryRejectedError);

        expect(await counterpartyRows(own.id)).toHaveLength(0);
      },
    );

    it("refuses a RECOVER-UPDATE that does not answer the RECOVER it sent", async () => {
      await expect(
        service.handleRecoverUpdate(
          update([entry()], "hash-of-another-recover"),
        ),
      ).rejects.toThrow(RecoveryHashMismatchError);
      expect(await counterpartyRows(own.id)).toHaveLength(0);
    });

    it("refuses more entries than the limit", async () => {
      const entries = Array.from(
        { length: MAX_RECOVERED_LOG_ENTRIES + 1 },
        () => entry(),
      );

      await expect(
        service.handleRecoverUpdate(update(entries)),
      ).rejects.toThrow(/exceed the limit/);
      expect(await counterpartyRows(own.id)).toHaveLength(0);
    });

    it("refuses RECOVER-UPDATE while the session is not recovering", async () => {
      node.sessions.get(own.id)!.getClientSessionData().state = State.ONGOING;

      await expect(
        service.handleRecoverUpdate(update([entry()])),
      ).rejects.toThrow(/not RECOVERING/);
      expect(await counterpartyRows(own.id)).toHaveLength(0);
    });

    it("refuses RECOVER-UPDATE signed by a gateway that is not the counterparty", async () => {
      const request = signRecoveryMessage(
        stranger.signer,
        RecoverUpdateRequestSchema,
        update([entry()]),
      );

      await expect(service.handleRecoverUpdate(request)).rejects.toThrow(
        SignatureVerificationError,
      );
      expect(await counterpartyRows(own.id)).toHaveLength(0);
    });

    describe("RECOVER-SUCCESS", () => {
      let hashRecoverUpdate: string;

      beforeEach(async () => {
        const accepted = await service.handleRecoverUpdate(update([entry()]));
        hashRecoverUpdate = accepted.hashRecoverUpdateMessage;
      });

      const success = () =>
        peerMessages.createRecoverSuccessRequest(
          peerView,
          hashRecoverUpdate,
          [],
        );
      const stateOf = () =>
        node.sessions.get(own.id)!.getClientSessionData().state;

      it("concludes the session as RECOVERED and persists that", async () => {
        await service.handleRecoverSuccess(success());

        expect(stateOf()).toBe(State.RECOVERED);
        const latest = await node.localRepository.readLastestLog(own.id);
        expect(JSON.parse(latest.data).state).toBe(State.RECOVERED);
      });

      it("acknowledges a repeated RECOVER-SUCCESS again without changing anything", async () => {
        const first = await service.handleRecoverSuccess(success());
        const rowsAfterFirst = await allRows(own.id);

        const second = await service.handleRecoverSuccess(success());

        expect(second.received).toBeTrue();
        expect(
          verifyRecoveryMessage(
            node.signer,
            RecoverSuccessResponseSchema,
            second,
            node.pubKey,
          ),
        ).toBeTrue();
        expect(second.serverSignature).toBe(first.serverSignature);
        expect(await allRows(own.id)).toEqual(rowsAfterFirst);
        expect(stateOf()).toBe(State.RECOVERED);
      });

      it("does not recover on a RECOVER-SUCCESS signed by a gateway that is not the counterparty", async () => {
        const request = bySomeoneElse(RecoverSuccessRequestSchema, success());

        await expect(service.handleRecoverSuccess(request)).rejects.toThrow(
          SignatureVerificationError,
        );
        expect(stateOf()).toBe(State.RECOVERING);
      });

      it("refuses a RECOVER-SUCCESS for a session that is not recovering", async () => {
        node.sessions.get(own.id)!.getClientSessionData().state = State.ONGOING;

        await expect(service.handleRecoverSuccess(success())).rejects.toThrow(
          /not RECOVERING/,
        );
        expect(stateOf()).toBe(State.ONGOING);
      });

      it("does not recover on a RECOVER-SUCCESS that reports failure", async () => {
        const request = success();
        request.success = false;
        signRecoveryMessage(peer.signer, RecoverSuccessRequestSchema, request);

        await expect(service.handleRecoverSuccess(request)).rejects.toThrow(
          /success=false/,
        );
        expect(stateOf()).toBe(State.RECOVERING);
      });

      it("does not recover on a RECOVER-SUCCESS bound to another RECOVER-UPDATE", async () => {
        const request = peerMessages.createRecoverSuccessRequest(
          peerView,
          "hash-of-some-other-update",
          [],
        );

        await expect(service.handleRecoverSuccess(request)).rejects.toThrow(
          RecoveryHashMismatchError,
        );
        expect(stateOf()).toBe(State.RECOVERING);
      });
    });
  });
});

describe("what the sender of a refused message is told", () => {
  it.each<[string, unknown, Code]>([
    [
      "a bad signature",
      new SignatureVerificationError("tag"),
      Code.Unauthenticated,
    ],
    [
      "an unknown session",
      new RecoverySessionNotFoundError("s"),
      Code.NotFound,
    ],
    [
      "a message that answers nothing",
      new RecoveryHashMismatchError("tag", "s", "f"),
      Code.InvalidArgument,
    ],
    [
      "an unexpected message",
      new RecoveryUnexpectedMessageError("tag", "s", "r"),
      Code.FailedPrecondition,
    ],
    [
      "a rejected log entry",
      new RecoveryLogEntryRejectedError("tag", "s", "r"),
      Code.InvalidArgument,
    ],
    [
      "rollback past the point of no return",
      new RollbackPastPointOfNoReturnError("s"),
      Code.FailedPrecondition,
    ],
    [
      "a backup gateway",
      new RecoveryBackupGatewayNotSupportedError("s"),
      Code.Unimplemented,
    ],
    // Aborted makes the sender roll back instead of retrying RECOVER.
    [
      "a session already rolled back",
      new RecoverySessionRolledBackError("s", "r"),
      Code.Aborted,
    ],
    // Unavailable is what the sender's activity retries.
    [
      "a failure to reach Temporal",
      new Error("Temporal unreachable"),
      Code.Unavailable,
    ],
  ])("%s", (_what, error, code) => {
    expect(toConnectError(error).code).toBe(code);
  });
});

describe("SATPSession.verify state guards", () => {
  const client = newIdentity();
  const server = newIdentity();

  /** Fully populated, so that `verify` reaches its state checks. */
  function sessionIn(state: State): SATPSession {
    return SATPSession.recreateSession(
      create(SessionDataSchema, {
        id: uuidv4(),
        version: SATP_CORE_VERSION,
        role: Type.SERVER,
        state,
        digitalAssetId: uuidv4(),
        transferContextId: uuidv4(),
        senderGatewayNetworkId: "sender-network",
        recipientGatewayNetworkId: "recipient-network",
        clientGatewayPubkey: client.pubKey,
        serverGatewayPubkey: server.pubKey,
        senderGatewayOwnerId: "sender-owner",
        receiverGatewayOwnerId: "receiver-owner",
        signatureAlgorithm: "secp256k1",
        lockType: LockType.TIME_LOCK,
        lockExpirationTime: BigInt(1),
      }),
      monitorService,
    );
  }

  it("rejects further processing of a COMPLETED session", () => {
    const session = sessionIn(State.COMPLETED);
    expect(() => session.verify("unit-test", SessionType.SERVER)).toThrow(
      SessionDataNotLoadedCorrectlyError,
    );
    // The completion opt-out is explicit.
    expect(() =>
      session.verify("unit-test", SessionType.SERVER, false, true),
    ).not.toThrow();
  });

  it("rejects further processing of a REJECTED session", () => {
    const session = sessionIn(State.REJECTED);
    expect(() => session.verify("unit-test", SessionType.SERVER)).toThrow(
      /already completed/,
    );
    expect(() =>
      session.verify("unit-test", SessionType.SERVER, true),
    ).not.toThrow();
  });

  it("rejects forward processing while the session is being recovered or rolled back", () => {
    const session = sessionIn(State.RECOVERING);
    expect(() => session.verify("unit-test", SessionType.SERVER)).toThrow(
      /is being recovered or rolled back/,
    );
  });

  it("allows processing of an ONGOING session", () => {
    expect(() =>
      sessionIn(State.ONGOING).verify("unit-test", SessionType.SERVER),
    ).not.toThrow();
  });
});
