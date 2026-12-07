/**
 * @fileoverview Protocol Message Handler for SATP v13 cross-stage control messages.
 *
 * Handles Reject, Error, and SessionAbort messages (v13 §8.5, §10.6, §10.7)
 * via a dedicated ConnectRPC service that runs at path `/protocol/...`.
 * These messages may be received at any point during a SATP session.
 *
 * @see {@link https://www.ietf.org/archive/id/draft-ietf-satp-core-13.txt} IETF SATP v13
 * @module core/stage-handlers/protocol-message-handler
 * @since 0.0.3-beta
 */

import type { ConnectRouter } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import {
  JsObjectSigner,
  type LogLevelDesc,
} from "@hyperledger-cacti/cactus-common";
import { SATPLoggerProvider as LoggerProvider } from "../satp-logger-provider";
import type { SATPLogger as Logger } from "../satp-logger";
import {
  ProtocolMessageService,
  AbortSessionRequestSchema,
  AbortSessionResponseSchema,
  ErrorSessionRequestSchema,
  ErrorSessionResponseSchema,
  RejectSessionRequestSchema,
  RejectSessionResponseSchema,
} from "../../generated/proto/cacti/satp/v13/service/protocol_messages_pb";
import type {
  AbortSessionRequest,
  AbortSessionResponse,
  ErrorSessionRequest,
  ErrorSessionResponse,
  RejectSessionRequest,
  RejectSessionResponse,
} from "../../generated/proto/cacti/satp/v13/service/protocol_messages_pb";
import { MessageType } from "../../generated/proto/cacti/satp/v13/common/message_pb";
import {
  State,
  Type,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import type { SATPSession } from "../satp-session";
import type { SATPHandler, SATPHandlerType } from "../../types/satp-protocol";
import { checkAbortEffectiveness } from "../stage-services/protocol-message-service";
import { verifyProtoMessage, type GenMessage } from "../../utils/gateway-utils";
import type { MonitorService } from "../../services/monitoring/monitor";
import { context, SpanStatusCode } from "@opentelemetry/api";

/**
 * Options for constructing a {@link ProtocolErrorMessageHandler}.
 */
export interface IProtocolErrorMessageHandlerOptions {
  /** Active sessions map shared with stage handlers. */
  sessions: Map<string, SATPSession>;
  /** Log level for this handler. */
  logLevel?: LogLevelDesc;
  /** Monitoring service for tracing and metrics. */
  monitorService: MonitorService;
  /**
   * Object signer used to verify the `senderSignature` carried by control
   * messages. When provided together with {@link pubkeys}, Reject/Error/
   * Abort RPCs are authenticated; when absent, the RPCs are processed
   * unverified (legacy behaviour) with a warning logged.
   */
  signer?: JsObjectSigner;
  /**
   * Registered counterparty gateway public keys (gateway id → pubkey hex),
   * mirroring SATPHandlerOptions.pubkeys. Used to authenticate control
   * messages when provided together with {@link signer}.
   */
  pubkeys?: Map<string, string>;
  /**
   * STRICT MODE (opt-in guardrail, adversarial-review risk R2-H1). When
   * `true`, control messages (Reject/Error/Abort) that carry NO
   * `senderSignature` are REJECTED fail-closed; a present-but-invalid
   * signature is rejected in BOTH modes.
   *
   * Default `false` (lenient): unsigned control messages are accepted with a
   * LOUD warning — exactly the pre-wiring behaviour, now observable — so
   * embedders with unsigned control traffic keep working after signer/pubkeys
   * become wired by default. Deployments that only talk to peers running the
   * signing sender should enable strict mode.
   *
   * Note: when this is `true` but {@link signer}/{@link pubkeys} are absent,
   * nothing can be verified, so ALL control messages are rejected.
   */
  strictControlMessageAuth?: boolean;
}

/**
 * ConnectRPC handler for SATP v13 cross-stage protocol control messages.
 *
 * Registers the `ProtocolMessageService` at the `/protocol` path prefix and
 * routes incoming Reject, Error, and SessionAbort messages to the
 * `protocol-message-service.ts` utility functions.
 *
 * @since 0.0.3-beta
 */
export class ProtocolErrorMessageHandler implements SATPHandler {
  public static readonly HANDLER_IDENTIFIER = "protocol-handler" as const;
  public static readonly STAGE = "protocol" as const;

  private readonly logger: Logger;
  private readonly sessions: Map<string, SATPSession>;
  private readonly monitorService: MonitorService;
  private readonly signer?: JsObjectSigner;
  private readonly pubkeys?: Map<string, string>;
  private readonly strictControlMessageAuth: boolean;

  constructor(options: IProtocolErrorMessageHandlerOptions) {
    this.sessions = options.sessions;
    this.monitorService = options.monitorService;
    this.signer = options.signer;
    this.pubkeys = options.pubkeys;
    this.strictControlMessageAuth = options.strictControlMessageAuth === true;
    this.logger = LoggerProvider.getOrCreate(
      {
        level: options.logLevel ?? "INFO",
        label: "ProtocolErrorMessageHandler",
      },
      options.monitorService,
    );
    if (
      this.strictControlMessageAuth &&
      (this.signer == undefined || this.pubkeys == undefined)
    ) {
      // Fail-closed mode without verification material rejects EVERY control
      // message — almost certainly a wiring mistake. Say so loudly, once.
      this.logger.error(
        `${ProtocolErrorMessageHandler.HANDLER_IDENTIFIER}: strictControlMessageAuth=true but signer/pubkeys are NOT configured — all Reject/Error/Abort control messages will be REJECTED`,
      );
    }
  }

  /** Strips control characters and truncates to 256 chars to prevent log injection. */
  private static sanitizeForLog(value: string): string {
    // eslint-disable-next-line no-control-regex -- intentional: strip control chars for log injection prevention
    return value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 256);
  }

  /**
   * Returns the session data regardless of which side it is stored on, or
   * undefined when the session has no data. Unlike the raw getters this
   * never throws for one-sided sessions.
   */
  private getSessionDataSafely(session: SATPSession): SessionData | undefined {
    if (session.hasClientSessionData()) {
      return session.getClientSessionData();
    }
    if (session.hasServerSessionData()) {
      return session.getServerSessionData();
    }
    return undefined;
  }

  /**
   * Terminal sessions must never be remotely killed via control messages.
   * REJECTED (rolled back) is terminal too: allowing reject/abort on a
   * rolled-back session would delete it, and a subsequently retried
   * ROLLBACK from the counterparty would then fail with "Session not found"
   * forever (unrecoverable wedge).
   */
  private static isTerminalState(state: State): boolean {
    return (
      state === State.COMPLETED ||
      state === State.RECOVERED ||
      state === State.REJECTED
    );
  }

  /**
   * Verify the `senderSignature` of the request that carries a control
   * message (Reject/Error/Abort) against the public key of the session's
   * counterparty gateway.
   *
   * The counterparty key is resolved from the session data
   * (clientGatewayPubkey/serverGatewayPubkey, selected by the local role) and
   * falls back to the configured pubkeys map when it holds a single
   * unambiguous entry (control messages carry no gateway id).
   *
   * The signature is a field of the request, so it is there whatever
   * transport delivered the request.
   *
   * Verification uses the canonical proto-JSON scheme ({@link verifyProtoMessage}),
   * the same one the crash sub-protocol uses: it is byte-stable across a wire
   * roundtrip, which instance stringification is NOT for messages carrying
   * nested messages (control messages all carry a `common` sub-message).
   *
   * Modes (adversarial-review risk R2-H1):
   *  - strict (`strictControlMessageAuth: true`): unsigned messages are
   *    REJECTED (fail-closed); a present-but-invalid signature is rejected too.
   *  - lenient (DEFAULT, guardrail): unsigned messages are ACCEPTED with a
   *    LOUD warning — pre-wiring behaviour, now observable — but a
   *    present-but-invalid signature is still rejected (tampering or key
   *    misconfiguration must never pass unflagged).
   *  - no signer/pubkeys configured at all (legacy/test wiring): strict mode
   *    rejects everything (nothing can be verified); lenient mode accepts
   *    unverified with a warning.
   *
   * @param schema - buf schema of the request, for canonical verification.
   * @returns verified=false (with a reason) when authentication fails; the
   *          caller MUST NOT modify the session in that case.
   */
  private verifyControlMessageSignature(
    schema: GenMessage<any>,
    req: { senderSignature: string },
    session: SATPSession | undefined,
    fnTag: string,
  ): { verified: boolean; reason: string } {
    if (this.signer == undefined || this.pubkeys == undefined) {
      if (this.strictControlMessageAuth) {
        return {
          verified: false,
          reason:
            "strictControlMessageAuth is enabled but signer/pubkeys are not configured; refusing to process control message",
        };
      }
      this.logger.warn(
        `${fnTag}: no signer/pubkeys configured — processing UNVERIFIED control message`,
      );
      return {
        verified: true,
        reason: "signature verification not configured",
      };
    }

    const failure = (why: string): { verified: boolean; reason: string } => ({
      verified: false,
      reason: `signature verification failed: ${why}`,
    });

    if (req.senderSignature === "") {
      if (this.strictControlMessageAuth) {
        return failure("control message is not signed");
      }
      // LOUD, deliberately banner-style: this is the observable trace of the
      // guardrail default. Embedders with unsigned control traffic keep
      // working, but the exposure is impossible to miss in the logs.
      this.logger.warn(
        `${fnTag}: *** UNSIGNED CONTROL MESSAGE ACCEPTED (lenient mode) *** ` +
          `Reject/Error/Abort RPCs are NOT authenticated in this configuration. ` +
          `Set gateway option strictControlMessageAuth=true to reject unsigned control messages.`,
      );
      return {
        verified: true,
        reason: "unsigned control message accepted (lenient mode)",
      };
    }

    // The counterparty of a CLIENT-role session is the server gateway and
    // vice versa; fall back to the local session side when the role was not
    // recorded (e.g. sessions persisted before role assignment existed).
    const sessionData = session
      ? this.getSessionDataSafely(session)
      : undefined;
    let pubKey = "";
    if (sessionData != undefined) {
      const counterpartyIsServer =
        sessionData.role === Type.CLIENT ||
        (sessionData.role === Type.UNSPECIFIED &&
          session != undefined &&
          session.hasClientSessionData());
      pubKey = counterpartyIsServer
        ? sessionData.serverGatewayPubkey
        : sessionData.clientGatewayPubkey;
    }
    if (pubKey === "" && this.pubkeys.size === 1) {
      pubKey = Array.from(this.pubkeys.values())[0] ?? "";
    }
    if (pubKey === "") {
      return failure("counterparty public key unavailable");
    }

    try {
      if (!verifyProtoMessage(this.signer, schema, req, pubKey)) {
        return failure("signature mismatch");
      }
    } catch (err) {
      return failure(String(err));
    }
    return { verified: true, reason: "signature verified" };
  }

  /** Implements {@link SATPHandler.getHandlerIdentifier}. */
  getHandlerIdentifier(): SATPHandlerType {
    return ProtocolErrorMessageHandler.HANDLER_IDENTIFIER as SATPHandlerType;
  }

  /** Implements {@link SATPHandler.getHandlerSessions}. */
  getHandlerSessions(): string[] {
    return Array.from(this.sessions.keys());
  }

  /** Implements {@link SATPHandler.getStage}. */
  getStage(): string {
    return ProtocolErrorMessageHandler.STAGE;
  }

  /**
   * Register the {@link ProtocolMessageService} routes on the ConnectRouter.
   *
   * Called by {@link GatewayOrchestrator.startServices} when the GOL server
   * is started. The service handles RPC methods `RejectSession`, `ErrorSession`,
   * and `AbortSession`.
   */
  setupRouter(router: ConnectRouter): void {
    const fnTag = `${ProtocolErrorMessageHandler.HANDLER_IDENTIFIER}#setupRouter()`;
    const { span, context: ctx } = this.monitorService.startSpan(fnTag);
    return context.with(ctx, () => {
      try {
        router.service(ProtocolMessageService, {
          rejectSession: (req) => this.handleRejectSession(req),
          errorSession: (req) => this.handleErrorSession(req),
          abortSession: (req) => this.handleAbortSession(req),
        });
      } catch (err) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
        span.recordException(err);
        throw err;
      } finally {
        span.end();
      }
    });
  }

  // ============================================================================
  // SERVER-SIDE IMPLEMENTATIONS
  // ============================================================================

  /**
   * Handle an incoming Reject Message (v13 §8.5).
   *
   * Terminates the identified session immediately. When signer+pubkeys are
   * configured the message signature is authenticated first; unauthenticated
   * rejects neither delete the session nor get an accepted ack. Terminal
   * sessions (COMPLETED/RECOVERED) are never deleted.
   */
  private async handleRejectSession(
    req: RejectSessionRequest,
  ): Promise<RejectSessionResponse> {
    const sessionId = req.message?.common?.sessionId ?? "";
    const reasonCode = req.message?.reasonCode ?? "";
    const fnTag = `handleRejectSession(session=${ProtocolErrorMessageHandler.sanitizeForLog(sessionId)})`;
    this.logger.info(
      `${fnTag}: received RejectMessage reasonCode=${ProtocolErrorMessageHandler.sanitizeForLog(reasonCode)}`,
    );

    const session = sessionId ? this.sessions.get(sessionId) : undefined;

    const auth = this.verifyControlMessageSignature(
      RejectSessionRequestSchema,
      req,
      session,
      fnTag,
    );
    if (!auth.verified) {
      this.logger.warn(`${fnTag}: ${auth.reason}`);
      return create(RejectSessionResponseSchema, {
        sessionId,
        accepted: false,
        reason: auth.reason,
      });
    }

    if (!session) {
      this.logger.warn(
        `${fnTag}: no active session found for id=${ProtocolErrorMessageHandler.sanitizeForLog(sessionId)}`,
      );
      return create(RejectSessionResponseSchema, {
        sessionId,
        accepted: true,
        reason: `Reject received and processed (reasonCode=${reasonCode})`,
      });
    }

    const sessionData = this.getSessionDataSafely(session);
    if (
      sessionData != undefined &&
      ProtocolErrorMessageHandler.isTerminalState(sessionData.state)
    ) {
      this.logger.warn(
        `${fnTag}: refusing to reject session in terminal state=${sessionData.state}`,
      );
      return create(RejectSessionResponseSchema, {
        sessionId,
        accepted: false,
        reason: "session is in terminal state; refuse to reject/abort",
      });
    }

    // Mark the session terminated; full rollback is handled by CrashManager.
    this.sessions.delete(sessionId);
    this.logger.info(`${fnTag}: session terminated by remote gateway`);

    return create(RejectSessionResponseSchema, {
      sessionId,
      accepted: true,
      reason: `Reject received and processed (reasonCode=${reasonCode})`,
    });
  }

  /**
   * Handle an incoming Error Message (v13 §10.6).
   *
   * Logs the error and marks the session as errored. When signer+pubkeys are
   * configured the message signature is authenticated first.
   */
  private async handleErrorSession(
    req: ErrorSessionRequest,
  ): Promise<ErrorSessionResponse> {
    const sessionId = req.message?.common?.sessionId ?? "";
    const errorType = req.message?.errorType ?? "";
    const errorSeverity = req.message?.errorSeverity ?? "";
    const fnTag = `handleErrorSession(session=${ProtocolErrorMessageHandler.sanitizeForLog(sessionId)})`;
    this.logger.warn(
      `${fnTag}: received ErrorMessage type=${ProtocolErrorMessageHandler.sanitizeForLog(errorType)} ` +
        `severity=${ProtocolErrorMessageHandler.sanitizeForLog(errorSeverity)} ` +
        `msgType=${ProtocolErrorMessageHandler.sanitizeForLog(req.message?.errorMsgType ?? "")}`,
    );

    const auth = this.verifyControlMessageSignature(
      ErrorSessionRequestSchema,
      req,
      sessionId ? this.sessions.get(sessionId) : undefined,
      fnTag,
    );
    if (!auth.verified) {
      this.logger.warn(`${fnTag}: ${auth.reason}`);
      return create(ErrorSessionResponseSchema, {
        sessionId,
        accepted: false,
        reason: auth.reason,
      });
    }

    if (!sessionId || !this.sessions.has(sessionId)) {
      this.logger.warn(
        `${fnTag}: no active session found for id=${ProtocolErrorMessageHandler.sanitizeForLog(sessionId)}`,
      );
      return create(ErrorSessionResponseSchema, {
        sessionId,
        accepted: false,
        reason: "Session not found",
      });
    }

    return create(ErrorSessionResponseSchema, {
      sessionId,
      accepted: true,
      reason: `Error received (type=${errorType} severity=${errorSeverity})`,
    });
  }

  /**
   * Handle an incoming Session Abort Message (v13 §10.7).
   *
   * Checks abort effectiveness per v13 §11.4 and, if effective, terminates
   * the session. When signer+pubkeys are configured the message signature is
   * authenticated first; unauthenticated aborts never delete the session.
   * Terminal sessions (COMPLETED/RECOVERED) are never deleted.
   */
  private async handleAbortSession(
    req: AbortSessionRequest,
  ): Promise<AbortSessionResponse> {
    const sessionId = req.message?.common?.sessionId ?? "";
    const fnTag = `handleAbortSession(session=${ProtocolErrorMessageHandler.sanitizeForLog(sessionId)})`;
    this.logger.info(`${fnTag}: received SessionAbortMessage`);

    const session = this.sessions.get(sessionId);

    const auth = this.verifyControlMessageSignature(
      AbortSessionRequestSchema,
      req,
      session,
      fnTag,
    );
    if (!auth.verified) {
      this.logger.warn(`${fnTag}: ${auth.reason}`);
      return create(AbortSessionResponseSchema, {
        sessionId,
        accepted: false,
        reason: auth.reason,
      });
    }

    if (!session) {
      this.logger.warn(
        `${fnTag}: no active session found for id=${ProtocolErrorMessageHandler.sanitizeForLog(sessionId)}`,
      );
      return create(AbortSessionResponseSchema, {
        sessionId,
        accepted: false,
        reason: "Session not found",
      });
    }

    const sessionData = this.getSessionDataSafely(session);
    if (
      sessionData != undefined &&
      ProtocolErrorMessageHandler.isTerminalState(sessionData.state)
    ) {
      this.logger.warn(
        `${fnTag}: refusing to abort session in terminal state=${sessionData.state}`,
      );
      return create(AbortSessionResponseSchema, {
        sessionId,
        accepted: false,
        reason: "session is in terminal state; refuse to reject/abort",
      });
    }

    // Derive the last completed message type from server-side session state.
    // Using session-stored messages prevents a remote peer from manipulating
    // the effectiveness check via the req.common.messageType field (v13 §11.4).
    const s3 = sessionData?.satpMessages?.stage3;

    let lastMsgType: MessageType = MessageType.UNSPECIFIED;
    if (s3?.transferCompleteResponseMessage != null) {
      lastMsgType = MessageType.COMMIT_TRANSFER_COMPLETE_RESPONSE;
    } else if (s3?.transferCompleteMessage != null) {
      lastMsgType = MessageType.COMMIT_TRANSFER_COMPLETE;
    } else if (s3?.commitFinalAcknowledgementReceiptResponseMessage != null) {
      lastMsgType = MessageType.ACK_COMMIT_FINAL;
    } else if (s3?.commitFinalAssertionRequestMessage != null) {
      lastMsgType = MessageType.COMMIT_FINAL;
    }

    const effectiveness = checkAbortEffectiveness(lastMsgType);
    this.logger.info(
      `${fnTag}: abort effectiveness=${effectiveness.effective} stage=${effectiveness.stage} reason=${effectiveness.reason}`,
    );

    if (effectiveness.effective) {
      this.sessions.delete(sessionId);
    }

    return create(AbortSessionResponseSchema, {
      sessionId,
      accepted: effectiveness.effective,
      reason: effectiveness.reason,
    });
  }
}
