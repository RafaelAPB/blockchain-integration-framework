import "jest-extended";
import { create, fromBinary, toBinary, type Message } from "@bufbuild/protobuf";
import {
  JsObjectSigner,
  Secp256k1Keys,
} from "@hyperledger-cacti/cactus-common";
import {
  buildTerminalStateLogEntry,
  concludeSession,
  counterpartyNetworkId,
  counterpartyPubkey,
  hashRecoveryMessage,
  holdSession,
  readExchangeHash,
  readSessionHold,
  resumeEntryStage,
  resumeSession,
  saveExchangeHash,
  sessionDataView,
  signRecoveryMessage,
  toCounterpartyLogRow,
  toLogEntryProto,
  verifyRecoveryMessage,
} from "../../../../main/typescript/core/crash-management/recovery-messages";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import { saveMessageInSessionData } from "../../../../main/typescript/core/session-utils";
import { isSnapshotLogType } from "../../../../main/typescript/core/types";
import { KnexLocalLogRepository } from "../../../../main/typescript/database/repository/knex-local-log-repository";
import { LogOperation } from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/crash_recovery_log_pb";
import { MessageType } from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import {
  NewSessionRequestSchema,
  PreSATPTransferRequestSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_0_pb";
import {
  TransferCommenceRequestSchema,
  TransferProposalRequestSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_1_pb";
import { LockAssertionRequestSchema } from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_2_pb";
import {
  CommitFinalAssertionRequestSchema,
  CommitPreparationRequestSchema,
  TransferCompleteRequestSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_3_pb";
import {
  RecoverRequestSchema,
  RecoverResponseSchema,
  RecoverSuccessRequestSchema,
  RecoverSuccessResponseSchema,
  RecoverUpdateAckRequestSchema,
  RecoverUpdateAckResponseSchema,
  RecoverUpdateRequestSchema,
  RecoverUpdateResponseSchema,
  RollbackAckRequestSchema,
  RollbackAckResponseSchema,
  RollbackRequestSchema,
  RollbackResponseSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  State,
  Type,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import {
  bufArray2HexStr,
  getHash,
  type GenMessage,
} from "../../../../main/typescript/utils/gateway-utils";
import {
  insertStageLog,
  makeStageFixture,
  RECIPIENT_NETWORK_ID,
  SENDER_NETWORK_ID,
} from "./two-gateway-connect-harness";

const monitorService = MonitorService.createOrGetMonitorService({
  logLevel: "silent",
  enabled: false,
});
monitorService.init();

function gateway() {
  const pair = Secp256k1Keys.generateKeyPairsBuffer();
  return {
    pubKey: bufArray2HexStr(pair.publicKey),
    signer: new JsObjectSigner({ privateKey: pair.privateKey }),
  };
}

const sender = gateway();
const other = gateway();

const MESSAGES = [
  [
    "RECOVER",
    RecoverRequestSchema,
    { sessionId: "s", sequenceNumber: BigInt(3) },
  ],
  [
    "RECOVER receipt",
    RecoverResponseSchema,
    { sessionId: "s", received: true },
  ],
  [
    "RECOVER-UPDATE",
    RecoverUpdateRequestSchema,
    {
      sessionId: "s",
      hashRecoverMessage: "h",
      recoveredLogs: {
        entries: [
          {
            sessionId: "s",
            sequenceNumber: BigInt(4),
            payload: Buffer.from("p"),
          },
        ],
      },
    },
  ],
  [
    "RECOVER-UPDATE receipt",
    RecoverUpdateResponseSchema,
    { sessionId: "s", received: true },
  ],
  [
    "RECOVER-UPDATE-ACK",
    RecoverUpdateAckRequestSchema,
    { sessionId: "s", success: true, entriesChanged: ["e1"] },
  ],
  [
    "RECOVER-UPDATE-ACK receipt",
    RecoverUpdateAckResponseSchema,
    { sessionId: "s", received: true },
  ],
  [
    "RECOVER-SUCCESS",
    RecoverSuccessRequestSchema,
    { sessionId: "s", success: true },
  ],
  [
    "RECOVER-SUCCESS receipt",
    RecoverSuccessResponseSchema,
    { sessionId: "s", received: true },
  ],
  [
    "ROLLBACK",
    RollbackRequestSchema,
    { sessionId: "s", success: true, actionsPerformed: ["UNLOCK_ASSET"] },
  ],
  [
    "ROLLBACK receipt",
    RollbackResponseSchema,
    { sessionId: "s", received: true },
  ],
  [
    "ROLLBACK-ACK",
    RollbackAckRequestSchema,
    { sessionId: "s", success: true, hashRollbackMessage: "h" },
  ],
  [
    "ROLLBACK-ACK receipt",
    RollbackAckResponseSchema,
    { sessionId: "s", received: true },
  ],
] as const;

/** Every recovery message carries the session id. */
type WireMessage = Message & { sessionId: string };

describe("recovery message signatures", () => {
  describe.each(MESSAGES)("%s", (_name, rowSchema, init) => {
    const schema = rowSchema as unknown as GenMessage<WireMessage>;
    const unsigned = () => create(schema, init as never);
    const overTheWire = () =>
      fromBinary(
        schema,
        toBinary(
          schema,
          signRecoveryMessage(sender.signer, schema, unsigned()),
        ),
      );

    it("verifies after a binary round trip", () => {
      expect(
        verifyRecoveryMessage(
          other.signer,
          schema,
          overTheWire(),
          sender.pubKey,
        ),
      ).toBeTrue();
    });

    it("does not verify once a field changed", () => {
      const received = overTheWire();
      received.sessionId = "another-session";
      expect(
        verifyRecoveryMessage(other.signer, schema, received, sender.pubKey),
      ).toBeFalse();
    });

    it("does not verify against another gateway's key", () => {
      expect(
        verifyRecoveryMessage(
          other.signer,
          schema,
          overTheWire(),
          other.pubKey,
        ),
      ).toBeFalse();
    });

    it("does not verify unsigned", () => {
      expect(
        verifyRecoveryMessage(other.signer, schema, unsigned(), sender.pubKey),
      ).toBeFalse();
    });

    it("hashes the same before and after a binary round trip", () => {
      const sent = signRecoveryMessage(sender.signer, schema, unsigned());
      const received = fromBinary(schema, toBinary(schema, sent));
      expect(hashRecoveryMessage(schema, received)).toBe(
        hashRecoveryMessage(schema, sent),
      );
    });
  });
});

describe("session view helpers", () => {
  const fixture = makeStageFixture(2, sender, other);

  it("resolves the counterparty's key and network from the role", () => {
    expect(counterpartyPubkey(fixture.clientSessionData)).toBe(other.pubKey);
    expect(counterpartyPubkey(fixture.serverSessionData)).toBe(sender.pubKey);
    expect(counterpartyNetworkId(fixture.clientSessionData)).toBe(
      RECIPIENT_NETWORK_ID,
    );
    expect(counterpartyNetworkId(fixture.serverSessionData)).toBe(
      SENDER_NETWORK_ID,
    );
  });

  it("refuses a session with no role", () => {
    const noRole = makeStageFixture(2, sender, other).clientSessionData;
    noRole.role = Type.UNSPECIFIED;
    expect(() => counterpartyPubkey(noRole)).toThrow(
      /no CLIENT or SERVER role/,
    );
    expect(() => counterpartyNetworkId(noRole)).toThrow(
      /no CLIENT or SERVER role/,
    );
  });

  it("returns the view of the role the gateway plays", () => {
    const session = SATPSession.recreateSession(
      fixture.serverSessionData,
      monitorService,
    );
    expect(sessionDataView(session).role).toBe(Type.SERVER);
  });
});

describe("log entries on the wire", () => {
  const { serverSessionData } = makeStageFixture(2, sender, other);

  it.each([
    ["init", LogOperation.INIT],
    ["exec", LogOperation.EXEC],
    ["done", LogOperation.DONE],
    ["fail", LogOperation.FAIL],
  ])("keeps operation %s through both conversions", (operation, proto) => {
    const entry = toLogEntryProto(
      {
        sessionId: serverSessionData.id,
        type: "lock-asset",
        key: "k",
        operation,
        timestamp: "1700000000000",
        data: "payload",
        sequenceNumber: 2,
      },
      serverSessionData,
    );
    expect(entry.operation).toBe(proto);
    expect(entry.payloadHash).toBe(getHash("payload"));
    expect(entry.timestamp).toBe(BigInt(1700000000000));

    const row = toCounterpartyLogRow(entry);
    expect(row.operation).toBe(operation);
    expect(row.data).toBe("payload");
    expect(row.sequenceNumber).toBe(2);
    expect(row.type).toBe("counterparty:lock-asset");
    expect(isSnapshotLogType(row.type)).toBeFalse();
  });

  it("gives each (type, operation) of the counterparty its own row", () => {
    const row = (type: string, operation: string) =>
      toCounterpartyLogRow(
        toLogEntryProto(
          {
            sessionId: serverSessionData.id,
            type,
            key: "k",
            operation,
            data: "",
            sequenceNumber: 0,
          },
          serverSessionData,
        ),
      ).key;
    expect(
      new Set([
        row("lock-asset", "init"),
        row("lock-asset", "exec"),
        row("lock-asset", "done"),
        row("mint-asset", "done"),
      ]).size,
    ).toBe(4);
  });
});

describe("recovery rows in the local log", () => {
  let repository: KnexLocalLogRepository;

  beforeEach(async () => {
    repository = new KnexLocalLogRepository({
      client: "sqlite3",
      connection: ":memory:",
      useNullAsDefault: true,
    });
    await repository.migrate();
  });

  afterEach(async () => {
    await repository.destroy();
  });

  it("remembers the hash of a sent message for the answer to echo", async () => {
    const { clientSessionData } = makeStageFixture(2, sender, other);
    expect(
      await readExchangeHash(repository, clientSessionData.id, "recover-sent"),
    ).toBeUndefined();

    await saveExchangeHash(repository, clientSessionData, "recover-sent", "h1");
    await saveExchangeHash(repository, clientSessionData, "recover-sent", "h2");

    expect(
      await readExchangeHash(repository, clientSessionData.id, "recover-sent"),
    ).toBe("h2");
    expect(
      await readExchangeHash(repository, clientSessionData.id, "rollback-sent"),
    ).toBeUndefined();
  });

  it("never returns recovery, rollback or counterparty rows as the session's latest state", async () => {
    const { clientSessionData, serverSessionData } = makeStageFixture(
      2,
      sender,
      other,
    );
    const snapshot = await insertStageLog(
      repository,
      clientSessionData,
      "init",
      String(Date.now() - 60_000),
    );
    await saveExchangeHash(repository, clientSessionData, "recover-sent", "h");
    await repository.upsert(
      toCounterpartyLogRow(
        toLogEntryProto(
          {
            sessionId: clientSessionData.id,
            type: "stage2",
            key: "k",
            operation: "done",
            timestamp: Date.now().toString(),
            data: JSON.stringify({
              role: Type.SERVER,
              id: serverSessionData.id,
            }),
            sequenceNumber: 9,
          },
          serverSessionData,
        ),
      ),
    );

    expect((await repository.readLastestLog(clientSessionData.id)).key).toBe(
      snapshot.key,
    );
    const latest = await repository.readLogsNotProofs();
    expect(latest.map((row) => row.key)).toEqual([snapshot.key]);
  });

  it("holds a session durably and records why", async () => {
    const { clientSessionData } = makeStageFixture(2, sender, other);
    const session = SATPSession.recreateSession(
      clientSessionData,
      monitorService,
    );

    await holdSession(repository, session, "peer rollback unconfirmed");

    expect(session.getClientSessionData().state).toBe(State.ERROR);
    expect(await readSessionHold(repository, clientSessionData.id)).toBe(
      "peer rollback unconfirmed",
    );
    expect(
      await readSessionHold(repository, "another-session"),
    ).toBeUndefined();
  });

  it("persists a concluded session as its latest snapshot", async () => {
    const { clientSessionData } = makeStageFixture(2, sender, other);
    const session = SATPSession.recreateSession(
      clientSessionData,
      monitorService,
    );
    await insertStageLog(
      repository,
      clientSessionData,
      "init",
      String(Date.now() - 60_000),
    );

    await concludeSession(repository, session, State.REJECTED);

    const latest = await repository.readLastestLog(clientSessionData.id);
    expect(latest.key).toBe(buildTerminalStateLogEntry(clientSessionData).key);
    expect(JSON.parse(latest.data).state).toBe(State.REJECTED);
  });

  it("resumes a recovered session as running, in memory and in its latest snapshot", async () => {
    const { clientSessionData } = makeStageFixture(2, sender, other);
    const session = SATPSession.recreateSession(
      clientSessionData,
      monitorService,
    );
    await concludeSession(repository, session, State.RECOVERED);

    await resumeSession(repository, session);

    expect(session.getClientSessionData().state).toBe(State.ONGOING);
    const latest = await repository.readLastestLog(clientSessionData.id);
    expect(latest.key).toBe(buildTerminalStateLogEntry(clientSessionData).key);
    expect(JSON.parse(latest.data).state).toBe(State.ONGOING);
  });
});

describe("resumeEntryStage", () => {
  const requestsInOrder: [GenMessage<Message>, MessageType][] = [
    [NewSessionRequestSchema, MessageType.NEW_SESSION_RESPONSE],
    [PreSATPTransferRequestSchema, MessageType.PRE_SATP_TRANSFER_RESPONSE],
    [TransferProposalRequestSchema, MessageType.INIT_RECEIPT],
    [TransferCommenceRequestSchema, MessageType.TRANSFER_COMMENCE_RESPONSE],
    [LockAssertionRequestSchema, MessageType.ASSERTION_RECEIPT],
    [CommitPreparationRequestSchema, MessageType.COMMIT_READY],
    [CommitFinalAssertionRequestSchema, MessageType.ACK_COMMIT_FINAL],
    [
      TransferCompleteRequestSchema,
      MessageType.COMMIT_TRANSFER_COMPLETE_RESPONSE,
    ],
  ];
  const clientSessionData = () =>
    new SATPSession({
      contextID: "context",
      server: false,
      client: true,
      monitorService,
    }).getClientSessionData();

  it.each(requestsInOrder.map(([schema, entry], i) => [schema.name, entry, i]))(
    "after %s is stored, waits for its response",
    (_name, entry, last) => {
      const sessionData = clientSessionData();
      for (const [schema] of requestsInOrder.slice(0, last + 1)) {
        saveMessageInSessionData(
          sessionData,
          create(schema) as Parameters<typeof saveMessageInSessionData>[1],
        );
      }

      expect(MessageType[resumeEntryStage(sessionData)]).toBe(
        MessageType[entry],
      );
    },
  );

  it("starts from the new-session request when no request is stored", () => {
    const sessionData = clientSessionData();
    expect(MessageType[resumeEntryStage(sessionData)]).toBe(
      MessageType[MessageType.NEW_SESSION_REQUEST],
    );
    sessionData.satpMessages = undefined;
    expect(MessageType[resumeEntryStage(sessionData)]).toBe(
      MessageType[MessageType.NEW_SESSION_REQUEST],
    );
  });

  it("starts from the new-session request when a stage's messages are missing", () => {
    const sessionData = clientSessionData();
    saveMessageInSessionData(sessionData, create(NewSessionRequestSchema));
    sessionData.satpMessages!.stage3 = undefined;

    expect(MessageType[resumeEntryStage(sessionData)]).toBe(
      MessageType[MessageType.NEW_SESSION_REQUEST],
    );
  });
});
