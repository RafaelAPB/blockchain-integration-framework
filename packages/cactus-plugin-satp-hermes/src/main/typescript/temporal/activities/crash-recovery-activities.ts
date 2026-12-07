import type { Message } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ApplicationFailure } from "@temporalio/activity";
import type { JsObjectSigner } from "@hyperledger-cacti/cactus-common";
import type { CrashRecoveryClientService } from "../../core/crash-management/client-service";
import {
  concludeSession,
  counterpartyPubkey,
  hashRecoveryMessage,
  holdSession,
  MAX_RECOVERED_LOG_ENTRIES,
  readExchangeHash,
  releaseSessionHold,
  resolveCrashClient,
  saveExchangeHash,
  sessionDataView,
  toLogEntryProto,
  type CrashRecoveryClient,
  verifyRecoveryMessage,
} from "../../core/crash-management/recovery-messages";
import {
  ROLLBACK_STATUS,
  toRollbackOutcome,
} from "../../core/crash-management/rollback/base-rollback-strategy";
import type { IRollbackStrategyFactory } from "../../core/crash-management/rollback/rollback-strategy-factory";
import { describeError } from "../../core/errors/crash-recovery-errors";
import type { SATPSession } from "../../core/satp-session";
import { COUNTERPARTY_LOG_TYPE_PREFIX } from "../../core/types";
import type { ILocalLogRepository } from "../../database/repository/interfaces/repository";
import { parseLogTimestampMs } from "../../database/repository/knex-local-log-repository";
import {
  RecoverRequestSchema,
  RecoverResponseSchema,
  RecoverSuccessResponseSchema,
  RecoverUpdateAckResponseSchema,
  RecoverUpdateRequestSchema,
  RecoverUpdateResponseSchema,
  RollbackAckResponseSchema,
  RollbackRequestSchema,
  RollbackResponseSchema,
  type RecoverResponse,
} from "../../generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  State,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import type { GatewayOrchestrator } from "../../services/gateway/gateway-orchestrator";
import type { MonitorService } from "../../services/monitoring/monitor";
import type { GenMessage } from "../../utils/gateway-utils";
import { RECOVERY_FAILURE_TYPE, type IRollbackOutcome } from "../workflow-ids";

export interface ICrashRecoveryActivityDeps {
  sessions: Map<string, SATPSession>;
  clientService: CrashRecoveryClientService;
  rollbackStrategyFactory: IRollbackStrategyFactory;
  monitorService: MonitorService;
  /** Source of the counterparty's crash-recovery client. */
  orchestrator: GatewayOrchestrator;
  localRepository: ILocalLogRepository;
  /** Verifies the counterparty's signature on every receipt. */
  signer: JsObjectSigner;
}

interface IReceipt {
  received: boolean;
  serverSignature: string;
}

/**
 * Activities of the recovery and rollback workflows. Every outgoing
 * crash-recovery RPC and every ledger compensation runs here.
 *
 * Arguments and results are plain values: proto messages and log entries
 * never pass through Temporal. A failure that a retry cannot fix (unknown
 * session, bad signature, refused message) is non-retryable; transport
 * failures are retried by the workflow's retry policy.
 */
export function makeCrashRecoveryActivities(deps: ICrashRecoveryActivityDeps) {
  const {
    sessions,
    clientService,
    rollbackStrategyFactory,
    monitorService,
    orchestrator,
    localRepository,
    signer,
  } = deps;

  function nonRetryable(type: string, message: string): ApplicationFailure {
    return ApplicationFailure.create({ message, type, nonRetryable: true });
  }

  function resolve(sessionId: string): {
    session: SATPSession;
    sessionData: SessionData;
  } {
    const session = sessions.get(sessionId);
    if (!session) {
      throw nonRetryable(
        "SessionNotFoundError",
        `Session not found: ${sessionId}`,
      );
    }
    try {
      return { session, sessionData: sessionDataView(session) };
    } catch (err) {
      throw nonRetryable("SessionRoleUnspecified", String(err));
    }
  }

  function crashClient(sessionData: SessionData): CrashRecoveryClient {
    try {
      return resolveCrashClient(orchestrator, sessionData);
    } catch (err) {
      throw nonRetryable("NoCounterpartyChannel", String(err));
    }
  }

  // A receipt that does not verify must never conclude a step, and asking
  // an unauthenticated peer again does not help.
  function requireReceipt<T extends Message & IReceipt>(
    step: string,
    schema: GenMessage<T>,
    receipt: T,
    sessionData: SessionData,
  ): void {
    if (
      !verifyRecoveryMessage(
        signer,
        schema,
        receipt,
        counterpartyPubkey(sessionData),
      )
    ) {
      throw nonRetryable(
        "InvalidServerSignature",
        `${step}: receipt signature did not verify for session ${sessionData.id}`,
      );
    }
    if (!receipt.received) {
      throw nonRetryable(
        "NotAcknowledged",
        `${step}: not acknowledged for session ${sessionData.id}`,
      );
    }
  }

  return {
    /** RECOVER (draft §5.3.1), sent by the crashed gateway. */
    async sendRecoverActivity(sessionId: string): Promise<void> {
      await monitorService.updateCounter("crash_recovery_attempts", 1, {
        "satp.session_id": sessionId,
      });
      const { sessionData } = resolve(sessionId);
      const latest = await localRepository.readLastestLog(sessionId);
      const request = clientService.createRecoverRequest(
        sessionData,
        parseLogTimestampMs(latest?.timestamp),
      );
      // Stored before sending: RECOVER-UPDATE may arrive before the receipt.
      await saveExchangeHash(
        localRepository,
        sessionData,
        "recover-sent",
        hashRecoveryMessage(RecoverRequestSchema, request),
      );
      let receipt: RecoverResponse;
      try {
        receipt = await crashClient(sessionData).recover(request);
      } catch (err) {
        if (ConnectError.from(err).code === Code.Aborted) {
          throw nonRetryable(
            RECOVERY_FAILURE_TYPE.PEER_ROLLED_BACK,
            `RECOVER refused for session ${sessionId}: ${err}`,
          );
        }
        throw err;
      }
      requireReceipt("RECOVER", RecoverResponseSchema, receipt, sessionData);
    },

    /** RECOVER-UPDATE (draft §5.3.2), sent by the gateway that did not crash. */
    async pushRecoverUpdateActivity(
      sessionId: string,
      hashRecoverMessage: string,
      fromSequenceNumber: number,
    ): Promise<void> {
      const { sessionData } = resolve(sessionId);
      // Inclusive lower bound: each gateway counts only the messages it
      // created, so entries at the crashed gateway's own sequence number are
      // ones it has not seen. Entries received from the peer are not ours
      // to send back.
      const own = (
        await localRepository.fetchLogsFromSequence(
          sessionId,
          fromSequenceNumber - 1,
        )
      ).filter((log) => !log.type.startsWith(COUNTERPARTY_LOG_TYPE_PREFIX));
      const request = clientService.createRecoverUpdateRequest(
        sessionData,
        hashRecoverMessage,
        fromSequenceNumber,
        own
          .slice(-MAX_RECOVERED_LOG_ENTRIES)
          .map((log) => toLogEntryProto(log, sessionData)),
      );
      await saveExchangeHash(
        localRepository,
        sessionData,
        "recover-update-sent",
        hashRecoveryMessage(RecoverUpdateRequestSchema, request),
      );
      const receipt = await crashClient(sessionData).recoverUpdate(request);
      requireReceipt(
        "RECOVER-UPDATE",
        RecoverUpdateResponseSchema,
        receipt,
        sessionData,
      );
    },

    /** RECOVER-UPDATE-ACK (draft §5.1 step 3), sent by the crashed gateway. */
    async sendRecoverUpdateAckActivity(
      sessionId: string,
      success: boolean,
      hashRecoverUpdateMessage: string,
      entriesChanged: string[],
    ): Promise<void> {
      const { sessionData } = resolve(sessionId);
      const request = clientService.createRecoverUpdateAckRequest(
        sessionData,
        success,
        hashRecoverUpdateMessage,
        entriesChanged,
      );
      const receipt = await crashClient(sessionData).recoverUpdateAck(request);
      requireReceipt(
        "RECOVER-UPDATE-ACK",
        RecoverUpdateAckResponseSchema,
        receipt,
        sessionData,
      );
    },

    /** RECOVER-SUCCESS (draft §5.3.3), sent by the gateway that did not crash. */
    async pushRecoverSuccessActivity(
      sessionId: string,
      entriesChanged: string[],
    ): Promise<void> {
      const { sessionData } = resolve(sessionId);
      const hashRecoverUpdateMessage = await readExchangeHash(
        localRepository,
        sessionId,
        "recover-update-sent",
      );
      if (!hashRecoverUpdateMessage) {
        throw nonRetryable(
          "NoRecoverUpdateSent",
          `no RECOVER-UPDATE was sent for session ${sessionId}`,
        );
      }
      const request = clientService.createRecoverSuccessRequest(
        sessionData,
        hashRecoverUpdateMessage,
        entriesChanged,
      );
      const receipt = await crashClient(sessionData).recoverSuccess(request);
      requireReceipt(
        "RECOVER-SUCCESS",
        RecoverSuccessResponseSchema,
        receipt,
        sessionData,
      );
    },

    /**
     * Rolls the session back on this gateway's ledger. The executor decides
     * from the log what to undo and runs each compensation at most once, so
     * calling this again never repeats a ledger transaction. A completed
     * rollback concludes the session as REJECTED, durably.
     */
    async executeRollbackActivity(
      sessionId: string,
    ): Promise<IRollbackOutcome> {
      const { session, sessionData } = resolve(sessionId);
      if (sessionData.state === State.COMPLETED) {
        return {
          status: ROLLBACK_STATUS.REFUSED,
          completed: false,
          actionsPerformed: [],
          proofs: [],
          failedActions: ["NONE (REFUSED): the transfer completed"],
        };
      }
      const startMs = Date.now();
      let outcome: IRollbackOutcome;
      try {
        outcome = toRollbackOutcome(
          await rollbackStrategyFactory
            .createStrategy(sessionData)
            .execute(session, sessionData.role),
        );
      } catch (err) {
        throw nonRetryable("ExecuteRollbackError", describeError(err));
      }
      await monitorService.recordHistogram(
        "rollback_duration_ms",
        Date.now() - startMs,
        { "satp.session_id": sessionId },
      );
      if (outcome.completed) {
        await concludeSession(localRepository, session, State.REJECTED);
        // The counterparty's own ROLLBACK is its confirmation: a hold that
        // waited for it has nothing left to wait for.
        if (
          await readExchangeHash(
            localRepository,
            sessionId,
            "rollback-received",
          )
        ) {
          await releaseSessionHold(localRepository, sessionData);
        }
      }
      return outcome;
    },

    /** ROLLBACK (draft §5.3.4), sent by the initiator. */
    async sendRollbackActivity(
      sessionId: string,
      outcome: IRollbackOutcome,
    ): Promise<void> {
      await monitorService.updateCounter("rollback_count", 1, {
        "satp.session_id": sessionId,
      });
      const { sessionData } = resolve(sessionId);
      const request = clientService.createRollbackRequest(sessionData, outcome);
      // Stored before sending: ROLLBACK-ACK must echo this hash.
      await saveExchangeHash(
        localRepository,
        sessionData,
        "rollback-sent",
        hashRecoveryMessage(RollbackRequestSchema, request),
      );
      const receipt = await crashClient(sessionData).rollback(request);
      requireReceipt("ROLLBACK", RollbackResponseSchema, receipt, sessionData);
    },

    /** ROLLBACK-ACK (draft §5.3.5), sent by the responder. */
    async sendRollbackAckActivity(
      sessionId: string,
      outcome: IRollbackOutcome,
      hashRollbackMessage: string,
    ): Promise<void> {
      const { sessionData } = resolve(sessionId);
      const request = clientService.createRollbackAckRequest(
        sessionData,
        outcome,
        hashRollbackMessage,
      );
      const receipt = await crashClient(sessionData).rollbackAck(request);
      requireReceipt(
        "ROLLBACK-ACK",
        RollbackAckResponseSchema,
        receipt,
        sessionData,
      );
    },

    /** Takes the session out of automatic handling; see `holdSession`. */
    async holdSessionActivity(
      sessionId: string,
      reason: string,
    ): Promise<void> {
      const { session } = resolve(sessionId);
      await holdSession(localRepository, session, reason);
      await monitorService.updateCounter("crash_recovery_sessions_held", 1, {
        "satp.session_id": sessionId,
      });
    },
  };
}

export type CrashRecoveryActivities = ReturnType<
  typeof makeCrashRecoveryActivities
>;
