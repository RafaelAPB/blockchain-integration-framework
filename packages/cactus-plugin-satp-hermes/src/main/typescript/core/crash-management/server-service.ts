import { create, type Message } from "@bufbuild/protobuf";
import type { JsObjectSigner } from "@hyperledger-cacti/cactus-common";
import { context, SpanStatusCode } from "@opentelemetry/api";
import type { ILocalLogRepository } from "../../database/repository/interfaces/repository";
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
  type RecoverRequest,
  type RecoverResponse,
  type RecoverSuccessRequest,
  type RecoverSuccessResponse,
  type RecoverUpdateAckRequest,
  type RecoverUpdateAckResponse,
  type RecoverUpdateRequest,
  type RecoverUpdateResponse,
  type RollbackAckRequest,
  type RollbackAckResponse,
  type RollbackRequest,
  type RollbackResponse,
} from "../../generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  SATPStage,
  State,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import type { MonitorService } from "../../services/monitoring/monitor";
import { getHash, type GenMessage } from "../../utils/gateway-utils";
import {
  RecoveryBackupGatewayNotSupportedError,
  RecoveryHashMismatchError,
  RecoveryLogEntryRejectedError,
  RecoverySessionRolledBackError,
  RecoveryUnexpectedMessageError,
  RollbackPastPointOfNoReturnError,
} from "../errors/crash-recovery-errors";
import { SignatureVerificationError } from "../errors/satp-service-errors";
import type { SATPLogger as Logger } from "../satp-logger";
import type { SATPSession } from "../satp-session";
import { getCrashedStage } from "../session-utils";
import {
  DEFAULT_CRASH_RECOVERY_TIMINGS,
  recoveryStepTimeoutMs,
  type ICrashRecoveryTimings,
} from "./crash-detection";
import {
  concludeSession,
  counterpartyPubkey,
  hashRecoveryMessage,
  MAX_RECOVERED_LOG_ENTRIES,
  readExchangeHash,
  readSessionHold,
  requireSession,
  saveExchangeHash,
  sessionDataView,
  signRecoveryMessage,
  toCounterpartyLogRow,
  verifyRecoveryMessage,
} from "./recovery-messages";

/** Tolerated clock difference between gateways for RECOVER timestamps. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/** What the crash handler needs to start the responder workflow. */
export interface IRecoverAccepted {
  response: RecoverResponse;
  hashRecoverMessage: string;
  fromSequenceNumber: number;
  /** Wait per step of the exchange, derived from the session. */
  timeoutMs: number;
}

/** What the crash handler signals to the waiting recovery workflow. */
export interface IRecoverUpdateAccepted {
  response: RecoverUpdateResponse;
  hashRecoverUpdateMessage: string;
  entriesChanged: string[];
}

export interface IRollbackAccepted {
  response: RollbackResponse;
  hashRollbackMessage: string;
}

/**
 * Receiving side of draft-belchior-satp-gateway-recovery-06 §5.3.
 *
 * Every handler resolves the session view for the role this gateway plays,
 * verifies the sender's signature against the counterparty key, checks that
 * the message is expected and bound to the message it answers, and returns a
 * signed receipt. No ledger action and no outgoing RPC happens here: the
 * crash handler passes the accepted message on to a Temporal workflow.
 */
export class CrashRecoveryServerService {
  constructor(
    private readonly logRepository: ILocalLogRepository,
    private readonly sessions: Map<string, SATPSession>,
    private readonly signer: JsObjectSigner,
    private readonly log: Logger,
    private readonly monitorService: MonitorService,
    private readonly timings: ICrashRecoveryTimings = DEFAULT_CRASH_RECOVERY_TIMINGS,
  ) {
    this.log.trace(`Initialized ${CrashRecoveryServerService.name}`);
  }

  /** RECOVER (§5.3.1), received by the gateway that did not crash. */
  public handleRecover(req: RecoverRequest): Promise<IRecoverAccepted> {
    const fnTag = `${CrashRecoveryServerService.name}#handleRecover`;
    return this.traced(fnTag, async () => {
      const { sessionData } = this.verifiedSession(
        fnTag,
        RecoverRequestSchema,
        req,
      );
      if (req.isBackup || req.newIdentityPublicKey !== "") {
        throw new RecoveryBackupGatewayNotSupportedError(req.sessionId);
      }
      await this.refuseIfRolledBack(sessionData);
      if (
        req.sequenceNumber < BigInt(0) ||
        !Number.isSafeInteger(Number(req.sequenceNumber))
      ) {
        throw new RecoveryUnexpectedMessageError(
          fnTag,
          req.sessionId,
          `invalid sequence number ${req.sequenceNumber}`,
        );
      }
      if (Number(req.lastEntryTimestamp) > Date.now() + MAX_CLOCK_SKEW_MS) {
        throw new RecoveryUnexpectedMessageError(
          fnTag,
          req.sessionId,
          "last entry timestamp is in the future",
        );
      }
      this.checkReportedPhase(fnTag, req, sessionData);

      return {
        response: this.receipt<RecoverResponse>(
          RecoverResponseSchema,
          req.sessionId,
        ),
        hashRecoverMessage: hashRecoveryMessage(RecoverRequestSchema, req),
        fromSequenceNumber: Number(req.sequenceNumber),
        timeoutMs: recoveryStepTimeoutMs(sessionData, this.timings),
      };
    });
  }

  /**
   * RECOVER-UPDATE (§5.3.2), received by the crashed gateway. The entries
   * are validated as a whole before any is stored, and stored as
   * counterparty rows that this gateway's own reconstruction never reads.
   */
  public handleRecoverUpdate(
    req: RecoverUpdateRequest,
  ): Promise<IRecoverUpdateAccepted> {
    const fnTag = `${CrashRecoveryServerService.name}#handleRecoverUpdate`;
    return this.traced(fnTag, async () => {
      const { sessionData } = this.verifiedSession(
        fnTag,
        RecoverUpdateRequestSchema,
        req,
      );
      this.requireRecovering(fnTag, sessionData);
      await this.requireAnswers(
        fnTag,
        req.sessionId,
        "recover-sent",
        req.hashRecoverMessage,
        "hash_recover_message",
      );

      const entries = req.recoveredLogs?.entries ?? [];
      if (entries.length > MAX_RECOVERED_LOG_ENTRIES) {
        throw new RecoveryLogEntryRejectedError(
          fnTag,
          req.sessionId,
          `${entries.length} entries exceed the limit of ${MAX_RECOVERED_LOG_ENTRIES}`,
        );
      }
      for (const entry of entries) {
        if (entry.sessionId !== req.sessionId) {
          throw new RecoveryLogEntryRejectedError(
            fnTag,
            req.sessionId,
            `entry names session ${entry.sessionId}`,
          );
        }
        if (
          entry.sequenceNumber < BigInt(0) ||
          !Number.isSafeInteger(Number(entry.sequenceNumber))
        ) {
          throw new RecoveryLogEntryRejectedError(
            fnTag,
            req.sessionId,
            `invalid sequence number ${entry.sequenceNumber}`,
          );
        }
        if (
          entry.payloadHash !==
          getHash(Buffer.from(entry.payload).toString("utf-8"))
        ) {
          throw new RecoveryLogEntryRejectedError(
            fnTag,
            req.sessionId,
            `payload hash mismatch at sequence ${entry.sequenceNumber}`,
          );
        }
      }
      for (const entry of entries) {
        await this.logRepository.upsert(toCounterpartyLogRow(entry));
      }

      const hashRecoverUpdateMessage = hashRecoveryMessage(
        RecoverUpdateRequestSchema,
        req,
      );
      await saveExchangeHash(
        this.logRepository,
        sessionData,
        "recover-update-received",
        hashRecoverUpdateMessage,
      );
      this.log.info(
        `${fnTag} stored ${entries.length} counterparty log entries for session ${req.sessionId}`,
      );
      return {
        response: this.receipt<RecoverUpdateResponse>(
          RecoverUpdateResponseSchema,
          req.sessionId,
        ),
        hashRecoverUpdateMessage,
        entriesChanged: entries.map((entry) => entry.payloadHash),
      };
    });
  }

  /** RECOVER-UPDATE-ACK (§5.1 step 3), received by the gateway that did not crash. */
  public handleRecoverUpdateAck(
    req: RecoverUpdateAckRequest,
  ): Promise<RecoverUpdateAckResponse> {
    const fnTag = `${CrashRecoveryServerService.name}#handleRecoverUpdateAck`;
    return this.traced(fnTag, async () => {
      this.verifiedSession(fnTag, RecoverUpdateAckRequestSchema, req);
      await this.requireAnswers(
        fnTag,
        req.sessionId,
        "recover-update-sent",
        req.hashRecoverUpdateMessage,
        "hash_recover_update_message",
      );
      return this.receipt<RecoverUpdateAckResponse>(
        RecoverUpdateAckResponseSchema,
        req.sessionId,
      );
    });
  }

  /**
   * RECOVER-SUCCESS (§5.3.3), received by the crashed gateway. Concludes the
   * exchange: the session becomes RECOVERED and that is persisted before
   * the receipt is returned.
   */
  public handleRecoverSuccess(
    req: RecoverSuccessRequest,
  ): Promise<RecoverSuccessResponse> {
    const fnTag = `${CrashRecoveryServerService.name}#handleRecoverSuccess`;
    return this.traced(fnTag, async () => {
      const { session, sessionData } = this.verifiedSession(
        fnTag,
        RecoverSuccessRequestSchema,
        req,
      );
      // A repeated RECOVER-SUCCESS for a recovered session is acknowledged
      // again; the sender may not have seen the first receipt.
      if (sessionData.state !== State.RECOVERED) {
        this.requireRecovering(fnTag, sessionData);
        await this.requireAnswers(
          fnTag,
          req.sessionId,
          "recover-update-received",
          req.hashRecoverUpdateMessage,
          "hash_recover_update_message",
        );
        if (!req.success) {
          throw new RecoveryUnexpectedMessageError(
            fnTag,
            req.sessionId,
            "RECOVER-SUCCESS with success=false",
          );
        }
        await concludeSession(this.logRepository, session, State.RECOVERED);
        this.log.info(`${fnTag} session ${req.sessionId} recovered`);
      }
      return this.receipt<RecoverSuccessResponse>(
        RecoverSuccessResponseSchema,
        req.sessionId,
      );
    });
  }

  /**
   * ROLLBACK (§5.3.4), received by the responder. Only records the request;
   * the responder's own rollback runs in its rollback workflow and is
   * reported with ROLLBACK-ACK.
   */
  public handleRollback(req: RollbackRequest): Promise<IRollbackAccepted> {
    const fnTag = `${CrashRecoveryServerService.name}#handleRollback`;
    return this.traced(fnTag, async () => {
      const { sessionData } = this.verifiedSession(
        fnTag,
        RollbackRequestSchema,
        req,
      );
      if (sessionData.state === State.COMPLETED) {
        throw new RollbackPastPointOfNoReturnError(req.sessionId);
      }
      if (!req.success) {
        throw new RecoveryUnexpectedMessageError(
          fnTag,
          req.sessionId,
          "ROLLBACK with success=false: the initiator did not roll back",
        );
      }
      const hashRollbackMessage = hashRecoveryMessage(
        RollbackRequestSchema,
        req,
      );
      await saveExchangeHash(
        this.logRepository,
        sessionData,
        "rollback-received",
        hashRollbackMessage,
      );
      return {
        response: this.receipt<RollbackResponse>(
          RollbackResponseSchema,
          req.sessionId,
        ),
        hashRollbackMessage,
      };
    });
  }

  /** ROLLBACK-ACK (§5.3.5), received by the initiator. */
  public handleRollbackAck(
    req: RollbackAckRequest,
  ): Promise<RollbackAckResponse> {
    const fnTag = `${CrashRecoveryServerService.name}#handleRollbackAck`;
    return this.traced(fnTag, async () => {
      this.verifiedSession(fnTag, RollbackAckRequestSchema, req);
      const sent = await readExchangeHash(
        this.logRepository,
        req.sessionId,
        "rollback-sent",
      );
      // An ack with no hash answers no ROLLBACK (draft §5.4.3). It is only
      // acceptable when this gateway has not sent one.
      if (req.hashRollbackMessage !== (sent ?? "")) {
        throw new RecoveryHashMismatchError(
          fnTag,
          req.sessionId,
          "hash_rollback_message",
        );
      }
      return this.receipt<RollbackAckResponse>(
        RollbackAckResponseSchema,
        req.sessionId,
      );
    });
  }

  private verifiedSession<T extends Message & { sessionId: string }>(
    fnTag: string,
    schema: GenMessage<T>,
    req: T,
  ): { session: SATPSession; sessionData: SessionData } {
    const session = requireSession(this.sessions, req.sessionId);
    const sessionData = sessionDataView(session);
    if (
      !verifyRecoveryMessage(
        this.signer,
        schema,
        req,
        counterpartyPubkey(sessionData),
      )
    ) {
      throw new SignatureVerificationError(fnTag);
    }
    return { session, sessionData };
  }

  // The counterparty may have been down for longer than this gateway
  // waited. Completing the recovery exchange then would leave the
  // counterparty RECOVERED with its ledger action in place while this
  // gateway has undone its own.
  private async refuseIfRolledBack(sessionData: SessionData): Promise<void> {
    if (
      sessionData.state === State.REJECTED ||
      (await readExchangeHash(
        this.logRepository,
        sessionData.id,
        "rollback-sent",
      ))
    ) {
      throw new RecoverySessionRolledBackError(
        sessionData.id,
        "this gateway rolled the session back",
      );
    }
    const hold = await readSessionHold(this.logRepository, sessionData.id);
    if (hold) {
      throw new RecoverySessionRolledBackError(
        sessionData.id,
        `held for an operator (${hold})`,
      );
    }
  }

  private requireRecovering(fnTag: string, sessionData: SessionData): void {
    if (sessionData.state !== State.RECOVERING) {
      throw new RecoveryUnexpectedMessageError(
        fnTag,
        sessionData.id,
        `session is ${State[sessionData.state]}, not RECOVERING`,
      );
    }
  }

  private async requireAnswers(
    fnTag: string,
    sessionId: string,
    step: Parameters<typeof readExchangeHash>[2],
    receivedHash: string,
    field: string,
  ): Promise<void> {
    const expected = await readExchangeHash(
      this.logRepository,
      sessionId,
      step,
    );
    if (!expected || receivedHash !== expected) {
      throw new RecoveryHashMismatchError(fnTag, sessionId, field);
    }
  }

  // Both gateways derive the stage from the same message chain, so the
  // crashed gateway can be at most one stage away from this one.
  private checkReportedPhase(
    fnTag: string,
    req: RecoverRequest,
    sessionData: SessionData,
  ): void {
    const reported = SATPStage[req.satpPhase as keyof typeof SATPStage];
    if (typeof reported !== "number") {
      throw new RecoveryUnexpectedMessageError(
        fnTag,
        req.sessionId,
        `unknown satp_phase ${req.satpPhase}`,
      );
    }
    let own: SATPStage;
    try {
      own = getCrashedStage(sessionData);
    } catch {
      return;
    }
    if (
      reported !== SATPStage.SATP_STAGE_UNSPECIFIED &&
      own !== SATPStage.SATP_STAGE_UNSPECIFIED &&
      Math.abs(reported - own) > 1
    ) {
      throw new RecoveryUnexpectedMessageError(
        fnTag,
        req.sessionId,
        `reported phase ${req.satpPhase} is inconsistent with ${SATPStage[own]}`,
      );
    }
  }

  private receipt<T extends Message & { serverSignature: string }>(
    schema: GenMessage<T>,
    sessionId: string,
  ): T {
    return signRecoveryMessage(
      this.signer,
      schema,
      create(schema, { sessionId, received: true } as never) as T,
    );
  }

  private traced<T>(fnTag: string, fn: () => Promise<T>): Promise<T> {
    const { span, context: ctx } = this.monitorService.startSpan(fnTag);
    return context.with(ctx, async () => {
      try {
        return await fn();
      } catch (error) {
        this.log.error(`${fnTag} ${error}`);
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
        span.recordException(error);
        throw error;
      } finally {
        span.end();
      }
    });
  }
}
