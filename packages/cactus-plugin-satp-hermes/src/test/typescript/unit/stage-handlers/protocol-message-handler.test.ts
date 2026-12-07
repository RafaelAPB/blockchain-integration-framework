/**
 * Unit tests for ProtocolErrorMessageHandler (SATP v13 §8.5, §10.6, §10.7).
 *
 * Covers:
 *  - SATPHandler identity contract (getHandlerIdentifier, getHandlerSessions, getStage)
 *  - setupRouter delegates to ConnectRouter.service
 *  - handleRejectSession: known session deleted; unknown session warned
 *  - handleErrorSession: logs error info, returns accepted ack; unknown session rejected
 *  - handleAbortSession: not found → rejected; pre-commit-final → effective;
 *    post-commit-final → not effective (derived from server-side session state)
 *  - Authenticated mode (signer+pubkeys configured): Reject/Error/Abort with a
 *    bad or missing signature neither modify the session nor get accepted acks;
 *    validly signed messages keep the legacy semantics
 *  - Terminal-state guard: COMPLETED/RECOVERED/REJECTED sessions are never
 *    remotely rejected/aborted (in both authenticated and legacy modes)
 *  - Legacy mode (no signer/pubkeys): current unverified semantics preserved
 *
 * All OTel and logging dependencies are mocked — no network required.
 */
import "jest-extended";
import { ROOT_CONTEXT } from "@opentelemetry/api";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  JsObjectSigner,
  Secp256k1Keys,
} from "@hyperledger-cacti/cactus-common";
import { ProtocolErrorMessageHandler } from "../../../../main/typescript/core/stage-handlers/protocol-message-handler";
import type { IProtocolErrorMessageHandlerOptions } from "../../../../main/typescript/core/stage-handlers/protocol-message-handler";
import {
  signProtoMessage,
  type GenMessage,
} from "../../../../main/typescript/utils/gateway-utils";
import { SATPLoggerProvider as LoggerProvider } from "../../../../main/typescript/core/satp-logger-provider";
import type { SATPSession } from "../../../../main/typescript/core/satp-session";
import type { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import {
  CommonSatpSchema,
  RejectMessageSchema,
  ErrorMessageSchema,
  SessionAbortMessageSchema,
  MessageType,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import type {
  RejectMessage,
  ErrorMessage,
  SessionAbortMessage,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import {
  State,
  Type,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import {
  AbortSessionRequestSchema,
  ErrorSessionRequestSchema,
  RejectSessionRequestSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/protocol_messages_pb";
import type {
  AbortSessionRequest,
  ErrorSessionRequest,
  RejectSessionRequest,
  RejectSessionResponse,
  ErrorSessionResponse,
  AbortSessionResponse,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/protocol_messages_pb";
import type { ConnectRouter } from "@connectrpc/connect";

/**
 * Typed access to the private RPC handler methods under test.
 * Using `unknown` cast avoids `any` while still reaching private methods.
 */
interface IPrivateHandler {
  handleRejectSession(req: ControlRequest): Promise<RejectSessionResponse>;
  handleErrorSession(req: ControlRequest): Promise<ErrorSessionResponse>;
  handleAbortSession(req: ControlRequest): Promise<AbortSessionResponse>;
}

type ControlMessage = RejectMessage | ErrorMessage | SessionAbortMessage;
type ControlRequest =
  | RejectSessionRequest
  | ErrorSessionRequest
  | AbortSessionRequest;

/** The schema of the RPC request that carries each control message. */
const REQUEST_SCHEMA: Record<string, GenMessage<any>> = {
  [RejectMessageSchema.typeName]: RejectSessionRequestSchema,
  [ErrorMessageSchema.typeName]: ErrorSessionRequestSchema,
  [SessionAbortMessageSchema.typeName]: AbortSessionRequestSchema,
};

/**
 * The RPC request of a control message. A message becomes an unsigned
 * request; a request, signed or not, is returned as it is.
 */
function asRequest(req: ControlMessage | ControlRequest): ControlRequest {
  const schema = REQUEST_SCHEMA[req.$typeName];
  return schema
    ? (create(schema, { message: req }) as ControlRequest)
    : (req as ControlRequest);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMockMonitorService(): MonitorService {
  const mockSpan = {
    setStatus: jest.fn(),
    recordException: jest.fn(),
    end: jest.fn(),
    setAttribute: jest.fn(),
  };
  return {
    startSpan: jest.fn().mockReturnValue({
      span: mockSpan,
      context: ROOT_CONTEXT,
    }),
    createLog: jest.fn().mockResolvedValue(undefined),
  } as unknown as MonitorService;
}

/** Build a minimal SATPSession-like object without a real DB/logger. */
function makeFakeSession(sessionId: string): SATPSession {
  return {
    getSessionId: () => sessionId,
    hasClientSessionData: () => true,
    hasServerSessionData: () => false,
    getClientSessionData: () => ({
      id: sessionId,
      lastSequenceNumber: BigInt(0),
    }),
    getServerSessionData: () => undefined,
  } as unknown as SATPSession;
}

function makeHandler(
  sessions: Map<string, SATPSession>,
  logLevel = "SILENT" as const,
): ProtocolErrorMessageHandler {
  const opts: IProtocolErrorMessageHandlerOptions = {
    sessions,
    logLevel,
    monitorService: makeMockMonitorService(),
  };
  return new ProtocolErrorMessageHandler(opts);
}

/** A signer plus its hex-encoded public key (same pattern as crash-manager-init.test.ts). */
function makeSignerWithPubKey(): {
  signer: JsObjectSigner;
  pubKeyHex: string;
} {
  const keyPairs = Secp256k1Keys.generateKeyPairsBuffer();
  return {
    signer: new JsObjectSigner({
      privateKey: new Uint8Array(keyPairs.privateKey),
    }),
    pubKeyHex: Buffer.from(keyPairs.publicKey).toString("hex"),
  };
}

/**
 * The signed RPC request of a control message, as the SATPManager control
 * senders build it: the signature covers the canonical proto-JSON form of
 * the request (`signProtoMessage`, the scheme of the crash sub-protocol),
 * which the receiving handler verifies with `verifyProtoMessage`.
 */
function attachSignature(
  schema: GenMessage<any>,
  message: ControlMessage,
  signer: JsObjectSigner,
): ControlRequest {
  const request = asRequest(message);
  request.senderSignature = signProtoMessage(
    signer,
    REQUEST_SCHEMA[schema.typeName],
    request,
  );
  return request;
}

/**
 * Server-side session fixture: role SERVER, counterparty (client) public key
 * configurable, terminal state configurable.
 */
function makeServerSideSession(
  sessionId: string,
  overrides: {
    state?: State;
    role?: Type;
    clientGatewayPubkey?: string;
  } = {},
): SATPSession {
  return {
    getSessionId: () => sessionId,
    hasClientSessionData: () => false,
    hasServerSessionData: () => true,
    getClientSessionData: () => undefined,
    getServerSessionData: () => ({
      id: sessionId,
      role: overrides.role ?? Type.SERVER,
      state: overrides.state ?? State.ONGOING,
      clientGatewayPubkey: overrides.clientGatewayPubkey ?? "",
      serverGatewayPubkey: "",
      lastSequenceNumber: BigInt(0),
      satpMessages: {},
    }),
  } as unknown as SATPSession;
}

/**
 * Handler wired with signer+pubkeys. Strict mode is OPT-IN via
 * `strictControlMessageAuth` (default false = lenient guardrail): unsigned
 * control messages are accepted with a loud warning unless `strict` is set.
 */
function makeSecureHandler(
  sessions: Map<string, SATPSession>,
  signer: JsObjectSigner,
  pubkeys: Map<string, string>,
  strict = false,
): ProtocolErrorMessageHandler {
  const opts: IProtocolErrorMessageHandlerOptions = {
    sessions,
    logLevel: "SILENT" as const,
    monitorService: makeMockMonitorService(),
    signer,
    pubkeys,
    strictControlMessageAuth: strict,
  };
  return new ProtocolErrorMessageHandler(opts);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ProtocolErrorMessageHandler — SATPHandler identity contract", () => {
  it("getHandlerIdentifier returns 'protocol-handler'", () => {
    // Arrange
    const handler = makeHandler(new Map());
    // Act + Assert
    expect(handler.getHandlerIdentifier()).toBe("protocol-handler");
  });

  it("getStage returns 'protocol'", () => {
    const handler = makeHandler(new Map());
    expect(handler.getStage()).toBe("protocol");
  });

  it("getHandlerSessions returns session ids from the shared map", () => {
    // Arrange
    const id1 = "session-aaa";
    const id2 = "session-bbb";
    const sessions = new Map([
      [id1, makeFakeSession(id1)],
      [id2, makeFakeSession(id2)],
    ]);
    const handler = makeHandler(sessions);
    // Act
    const ids = handler.getHandlerSessions();
    // Assert
    expect(ids).toHaveLength(2);
    expect(ids).toContain(id1);
    expect(ids).toContain(id2);
  });
});

describe("ProtocolErrorMessageHandler — setupRouter", () => {
  it("calls router.service once to register ProtocolMessageService", () => {
    // Arrange
    const handler = makeHandler(new Map());
    const mockRouter = { service: jest.fn() } as unknown as ConnectRouter;
    // Act
    handler.setupRouter(mockRouter);
    // Assert
    expect(mockRouter.service).toHaveBeenCalledTimes(1);
  });
});

describe("ProtocolErrorMessageHandler — handleRejectSession", () => {
  it("deletes a known active session and returns accepted=true", async () => {
    // Arrange
    const sessionId = "s-reject-known";
    const sessions = new Map([[sessionId, makeFakeSession(sessionId)]]);
    const handler = makeHandler(sessions);
    const req = create(RejectMessageSchema, {
      common: create(CommonSatpSchema, {
        sessionId,
        messageType: MessageType.INIT_REJECT,
      }),
      reasonCode: "err_1.1",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(true);
    expect(ack.sessionId).toBe(sessionId);
    expect(sessions.has(sessionId)).toBe(false);
  });

  it("returns accepted=true even when the session is not found", async () => {
    // Arrange — empty sessions map
    const sessions = new Map<string, SATPSession>();
    const handler = makeHandler(sessions);
    const req = create(RejectMessageSchema, {
      common: create(CommonSatpSchema, {
        sessionId: "s-nonexistent",
        messageType: MessageType.INIT_REJECT,
      }),
      reasonCode: "err_2.3",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(true);
    expect(ack.sessionId).toBe("s-nonexistent");
  });

  it("includes the reasonCode in the ack reason text", async () => {
    // Arrange
    const sessionId = "s-reject-reason";
    const sessions = new Map([[sessionId, makeFakeSession(sessionId)]]);
    const handler = makeHandler(sessions);
    const req = create(RejectMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
      reasonCode: "err_5.7",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert
    expect(ack.reason).toContain("err_5.7");
  });
});

describe("ProtocolErrorMessageHandler — handleErrorSession", () => {
  it("returns accepted=true and echoes back the sessionId", async () => {
    // Arrange — session must exist in the map for accepted=true
    const sessionId = "s-error-test";
    const sessions = new Map([[sessionId, makeFakeSession(sessionId)]]);
    const handler = makeHandler(sessions);
    const req = create(ErrorMessageSchema, {
      common: create(CommonSatpSchema, {
        sessionId,
        messageType: MessageType.ERROR,
      }),
      errorType: "protocol-violation",
      errorSeverity: "high",
      errorMsgType: "INIT_RECEIPT",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleErrorSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(true);
    expect(ack.sessionId).toBe(sessionId);
  });

  it("includes errorType and errorSeverity in the ack reason", async () => {
    // Arrange — session must exist in the map for accepted=true
    const sessionId = "s-err-reason";
    const sessions = new Map([[sessionId, makeFakeSession(sessionId)]]);
    const handler = makeHandler(sessions);
    const req = create(ErrorMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
      errorType: "timeout",
      errorSeverity: "fatal",
      errorMsgType: "COMMIT_READY",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleErrorSession(asRequest(req));
    // Assert
    expect(ack.reason).toContain("timeout");
    expect(ack.reason).toContain("fatal");
  });

  it("returns accepted=false when sessionId is not in the active sessions map", async () => {
    // Arrange — empty sessions map simulates unknown / already-cleaned-up session
    const handler = makeHandler(new Map());
    const req = create(ErrorMessageSchema, {
      common: create(CommonSatpSchema, {
        sessionId: "s-error-unknown",
        messageType: MessageType.ERROR,
      }),
      errorType: "timeout",
      errorSeverity: "low",
      errorMsgType: "INIT_PROPOSAL",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleErrorSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toMatch(/not found/i);
  });
});

describe("ProtocolErrorMessageHandler — handleAbortSession", () => {
  it("returns accepted=false when no session is found", async () => {
    // Arrange
    const handler = makeHandler(new Map());
    const req = create(SessionAbortMessageSchema, {
      common: create(CommonSatpSchema, {
        sessionId: "s-no-session",
        messageType: MessageType.SESSION_ABORT,
      }),
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleAbortSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.sessionId).toBe("s-no-session");
    expect(ack.reason).toMatch(/not found/i);
  });

  it("aborts effectively before commit-final and removes session", async () => {
    // Arrange — session has no satpMessages.stage3 stored (pre-commit-final)
    const sessionId = "s-abort-pre-commit";
    const sessions = new Map([[sessionId, makeFakeSession(sessionId)]]);
    const handler = makeHandler(sessions);
    const req = create(SessionAbortMessageSchema, {
      common: create(CommonSatpSchema, {
        sessionId,
        messageType: MessageType.SESSION_ABORT,
      }),
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleAbortSession(asRequest(req));
    // Assert: effective → accepted, session removed
    expect(ack.accepted).toBe(true);
    expect(sessions.has(sessionId)).toBe(false);
  });

  it("abort is NOT effective after commit-final, session is kept", async () => {
    // Arrange — session state shows commitFinalAssertionRequestMessage was stored,
    // indicating COMMIT_FINAL was already processed server-side.
    // The req.common.messageType is NOT used for this check (would be a security bug).
    const sessionId = "s-abort-post-commit";
    const postCommitSession = {
      getSessionId: () => sessionId,
      hasClientSessionData: () => true,
      hasServerSessionData: () => false,
      getClientSessionData: () => ({
        id: sessionId,
        satpMessages: {
          stage3: {
            // Non-null entry proves COMMIT_FINAL message was processed server-side
            commitFinalAssertionRequestMessage: {},
          },
        },
      }),
      getServerSessionData: () => undefined,
    } as unknown as SATPSession;
    const sessions = new Map([[sessionId, postCommitSession]]);
    const handler = makeHandler(sessions);

    // Note: messageType in the request is SESSION_ABORT — the effectiveness check
    // reads from server-side session state, not from req.common.messageType.
    const req = create(SessionAbortMessageSchema, {
      common: create(CommonSatpSchema, {
        sessionId,
        messageType: MessageType.SESSION_ABORT,
      }),
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleAbortSession(asRequest(req));
    // Assert: NOT effective → rejected, session still in map
    expect(ack.accepted).toBe(false);
    expect(sessions.has(sessionId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Authenticated control messages (signer + pubkeys configured)
// ---------------------------------------------------------------------------

describe("ProtocolErrorMessageHandler — authenticated RejectSession", () => {
  it("does NOT delete the session and acks accepted=false on a BAD signature", async () => {
    // Arrange — legit counterparty key is registered, but the message is
    // signed by an impostor key.
    const sessionId = "s-reject-bad-sig";
    const counterparty = makeSignerWithPubKey();
    const impostor = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      RejectMessageSchema,
      create(RejectMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
        reasonCode: "err_1.1",
      }),
      impostor.signer,
    );
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert — session survives, ack refused with a signature reason
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("signature verification failed");
    expect(sessions.has(sessionId)).toBe(true);
  });

  it("deletes a non-terminal session when the Reject carries a VALID signature", async () => {
    // Arrange
    const sessionId = "s-reject-valid-sig";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      RejectMessageSchema,
      create(RejectMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
        reasonCode: "err_1.1",
      }),
      counterparty.signer,
    );
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert — authenticated reject keeps current semantics (delete)
    expect(ack.accepted).toBe(true);
    expect(sessions.has(sessionId)).toBe(false);
  });

  it("never deletes a terminal (COMPLETED) session, even with a VALID signature", async () => {
    // Arrange — a completed transfer must not be remotely killed
    const sessionId = "s-reject-terminal";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          state: State.COMPLETED,
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      RejectMessageSchema,
      create(RejectMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
        reasonCode: "err_1.1",
      }),
      counterparty.signer,
    );
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("terminal state");
    expect(sessions.has(sessionId)).toBe(true);
  });

  it("never deletes a terminal (REJECTED/rolled-back) session via Reject, even with a VALID signature", async () => {
    // Arrange — a rolled-back session is terminal too: deleting it would wedge
    // a subsequently retried ROLLBACK with "Session not found" forever.
    const sessionId = "s-reject-terminal-rejected";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          state: State.REJECTED,
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      RejectMessageSchema,
      create(RejectMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
        reasonCode: "err_1.1",
      }),
      counterparty.signer,
    );
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("terminal state");
    expect(sessions.has(sessionId)).toBe(true);
  });
});

describe("ProtocolErrorMessageHandler — authenticated AbortSession", () => {
  it("does NOT delete the session when an unsigned Abort arrives in strict mode", async () => {
    // Arrange
    const sessionId = "s-abort-unsigned";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
      true, // strictControlMessageAuth — unsigned messages are refused
    );
    const req = create(SessionAbortMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleAbortSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("signature verification failed");
    expect(sessions.has(sessionId)).toBe(true);
  });

  it("aborts (deletes) a non-terminal session on a VALIDLY signed Abort", async () => {
    // Arrange
    const sessionId = "s-abort-signed";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      SessionAbortMessageSchema,
      create(SessionAbortMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
      }),
      counterparty.signer,
    );
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleAbortSession(asRequest(req));
    // Assert — pre commit-final abort is effective
    expect(ack.accepted).toBe(true);
    expect(sessions.has(sessionId)).toBe(false);
  });

  it("never deletes a terminal (RECOVERED) session via Abort", async () => {
    // Arrange — strict mode, valid signature, but state is terminal
    const sessionId = "s-abort-terminal";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          state: State.RECOVERED,
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      SessionAbortMessageSchema,
      create(SessionAbortMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
      }),
      counterparty.signer,
    );
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleAbortSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("terminal state");
    expect(sessions.has(sessionId)).toBe(true);
  });

  it("never deletes a terminal (REJECTED/rolled-back) session via Abort", async () => {
    // Arrange — rolled-back sessions are terminal (isTerminalState includes
    // REJECTED); an abort must not delete them.
    const sessionId = "s-abort-terminal-rejected";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          state: State.REJECTED,
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      SessionAbortMessageSchema,
      create(SessionAbortMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
      }),
      counterparty.signer,
    );
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleAbortSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("terminal state");
    expect(sessions.has(sessionId)).toBe(true);
  });
});

describe("ProtocolErrorMessageHandler — authenticated ErrorSession", () => {
  it("acks accepted=false when an unsigned Error arrives in strict mode", async () => {
    // Arrange
    const sessionId = "s-error-unsigned";
    const counterparty = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      makeSignerWithPubKey().signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
      true, // strictControlMessageAuth — unsigned messages are refused
    );
    const req = create(ErrorMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
      errorType: "timeout",
      errorSeverity: "low",
      errorMsgType: "INIT_PROPOSAL",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleErrorSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("signature verification failed");
  });

  it("acks accepted=true when a VALIDLY signed Error arrives in strict mode", async () => {
    // Arrange
    const sessionId = "s-error-signed";
    const counterparty = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      makeSignerWithPubKey().signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      ErrorMessageSchema,
      create(ErrorMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
        errorType: "timeout",
        errorSeverity: "low",
        errorMsgType: "INIT_PROPOSAL",
      }),
      counterparty.signer,
    );
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleErrorSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Legacy wiring (no signer/pubkeys configured) — current semantics preserved
// ---------------------------------------------------------------------------

describe("ProtocolErrorMessageHandler — legacy unverified mode", () => {
  it("still deletes a session on Reject without signature verification (warns)", async () => {
    // Arrange — no signer/pubkeys: control messages are processed unverified
    const sessionId = "s-reject-legacy";
    const sessions = new Map([[sessionId, makeFakeSession(sessionId)]]);
    const handler = makeHandler(sessions);
    const req = create(RejectMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
      reasonCode: "err_1.1",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert — legacy behaviour kept
    expect(ack.accepted).toBe(true);
    expect(sessions.has(sessionId)).toBe(false);
  });

  it("refuses to reject a terminal (COMPLETED) session even in legacy mode", async () => {
    // Arrange — terminal-state guard applies regardless of authentication
    const sessionId = "s-reject-legacy-terminal";
    const sessions = new Map([
      [sessionId, makeServerSideSession(sessionId, { state: State.COMPLETED })],
    ]);
    const handler = makeHandler(sessions);
    const req = create(RejectMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
      reasonCode: "err_1.1",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("terminal state");
    expect(sessions.has(sessionId)).toBe(true);
  });

  it("refuses to reject a terminal (REJECTED/rolled-back) session even in legacy mode", async () => {
    // Arrange — REJECTED is terminal: the guard must not depend on auth mode
    const sessionId = "s-reject-legacy-terminal-rejected";
    const sessions = new Map([
      [sessionId, makeServerSideSession(sessionId, { state: State.REJECTED })],
    ]);
    const handler = makeHandler(sessions);
    const req = create(RejectMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
      reasonCode: "err_1.1",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("terminal state");
    expect(sessions.has(sessionId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// STRICT vs LENIENT control-message modes (R2-H1 guardrail)
//
// Round 6: signer+pubkeys are now wired by default in production
// (satp-manager passes them to this handler), so "configured" no longer
// means "strict". Strict mode is the OPT-IN guardrail
// (strictControlMessageAuth): the DEFAULT lenient mode keeps embedders with
// unsigned control traffic working — unsigned messages are accepted with a
// LOUD warning — while present-but-invalid signatures are rejected in BOTH
// modes.
// ---------------------------------------------------------------------------

describe("ProtocolErrorMessageHandler — lenient default (guardrail)", () => {
  it("accepts an UNSIGNED Reject with a LOUD warning and still deletes the session", async () => {
    // Arrange — signer+pubkeys ARE wired (production default) but strict mode
    // is NOT enabled: unsigned control traffic must keep working.
    const sessionId = "s-reject-lenient-unsigned";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    // The logger is cached per label; grab the SAME instance the handler will
    // use and spy on it to assert the loud lenient-mode warning fires.
    const logger = LoggerProvider.getOrCreate(
      { label: "ProtocolErrorMessageHandler", level: "SILENT" as const },
      makeMockMonitorService(),
    );
    const warnSpy = jest.spyOn(logger, "warn");
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = create(RejectMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
      reasonCode: "err_1.1",
    });
    // Act
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    // Assert — accepted + processed exactly as before the wiring existed,
    // and the exposure is OBSERVABLE (loud banner warning).
    expect(ack.accepted).toBe(true);
    expect(sessions.has(sessionId)).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("UNSIGNED CONTROL MESSAGE ACCEPTED"),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("strictControlMessageAuth=true"),
    );
    warnSpy.mockRestore();
  });

  it("accepts a VALIDLY signed Reject in lenient mode (verified, not just tolerated)", async () => {
    const sessionId = "s-reject-lenient-signed";
    const counterparty = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      RejectMessageSchema,
      create(RejectMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
        reasonCode: "err_1.1",
      }),
      counterparty.signer,
    );
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    expect(ack.accepted).toBe(true);
    expect(sessions.has(sessionId)).toBe(false);
  });

  it("still REJECTS a present-but-invalid (wrong-key) signature in lenient mode", async () => {
    // Lenient tolerates ABSENT signatures, never INVALID ones: tampering or
    // key misconfiguration must not pass unflagged.
    const sessionId = "s-reject-lenient-bad-sig";
    const counterparty = makeSignerWithPubKey();
    const impostor = makeSignerWithPubKey();
    const local = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      local.signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
    );
    const req = attachSignature(
      RejectMessageSchema,
      create(RejectMessageSchema, {
        common: create(CommonSatpSchema, { sessionId }),
        reasonCode: "err_1.1",
      }),
      impostor.signer,
    );
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("signature verification failed");
    expect(sessions.has(sessionId)).toBe(true);
  });

  it("rejects everything in strict mode when signer/pubkeys are NOT configured", async () => {
    // Fail-closed: strict mode without verification material cannot
    // authenticate anything, so nothing is processed.
    const sessionId = "s-reject-strict-no-keys";
    const sessions = new Map([[sessionId, makeFakeSession(sessionId)]]);
    const handler = makeSecureHandler(
      sessions,
      undefined as never,
      undefined as never,
      true,
    );
    const req = create(RejectMessageSchema, {
      common: create(CommonSatpSchema, { sessionId }),
      reasonCode: "err_1.1",
    });
    const priv = handler as unknown as IPrivateHandler;
    const ack = await priv.handleRejectSession(asRequest(req));
    expect(ack.accepted).toBe(false);
    expect(ack.reason).toContain("strictControlMessageAuth");
    expect(sessions.has(sessionId)).toBe(true);
  });
});

describe("ProtocolErrorMessageHandler — the signature travels in the request", () => {
  function strictHandlerFor(sessionId: string) {
    const counterparty = makeSignerWithPubKey();
    const sessions = new Map([
      [
        sessionId,
        makeServerSideSession(sessionId, {
          clientGatewayPubkey: counterparty.pubKeyHex,
        }),
      ],
    ]);
    const handler = makeSecureHandler(
      sessions,
      makeSignerWithPubKey().signer,
      new Map([["client-gateway", counterparty.pubKeyHex]]),
      true,
    ) as unknown as IPrivateHandler;
    return { counterparty, sessions, handler };
  }

  it("verifies a signed Reject after binary serialization, in strict mode", async () => {
    const sessionId = "s-reject-over-the-wire";
    const { counterparty, sessions, handler } = strictHandlerFor(sessionId);
    const sent = attachSignature(
      RejectMessageSchema,
      create(RejectMessageSchema, {
        common: create(CommonSatpSchema, {
          sessionId,
          messageType: MessageType.INIT_REJECT,
        }),
        reasonCode: "err_1.1",
        timestamp: "1700000000000",
      }),
      counterparty.signer,
    );

    const received = fromBinary(
      RejectSessionRequestSchema,
      toBinary(RejectSessionRequestSchema, sent as RejectSessionRequest),
    );
    const ack = await handler.handleRejectSession(received);

    expect(received.senderSignature).not.toBe("");
    expect(ack.accepted).toBe(true);
    expect(sessions.has(sessionId)).toBe(false);
  });

  it.each([true, false])(
    "refuses a signed Reject whose message was changed (strict: %s)",
    async (strict) => {
      const sessionId = `s-reject-tampered-${strict}`;
      const counterparty = makeSignerWithPubKey();
      const sessions = new Map([
        [
          sessionId,
          makeServerSideSession(sessionId, {
            clientGatewayPubkey: counterparty.pubKeyHex,
          }),
        ],
      ]);
      const handler = makeSecureHandler(
        sessions,
        makeSignerWithPubKey().signer,
        new Map([["client-gateway", counterparty.pubKeyHex]]),
        strict,
      ) as unknown as IPrivateHandler;
      const request = attachSignature(
        RejectMessageSchema,
        create(RejectMessageSchema, {
          common: create(CommonSatpSchema, { sessionId }),
          reasonCode: "err_1.1",
        }),
        counterparty.signer,
      ) as RejectSessionRequest;
      request.message!.reasonCode = "err_9.9";

      const ack = await handler.handleRejectSession(request);

      expect(ack.accepted).toBe(false);
      expect(ack.reason).toContain("signature verification failed");
      expect(sessions.has(sessionId)).toBe(true);
    },
  );
});
