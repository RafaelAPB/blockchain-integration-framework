import { create } from "@bufbuild/protobuf";
import type { JsObjectSigner } from "@hyperledger-cacti/cactus-common";
import {
  LogDiffSchema,
  type LogEntry,
} from "../../generated/proto/cacti/satp/v13/common/crash_recovery_log_pb";
import {
  RecoverRequestSchema,
  RecoverSuccessRequestSchema,
  RecoverUpdateAckRequestSchema,
  RecoverUpdateRequestSchema,
  RollbackAckRequestSchema,
  RollbackProofSchema,
  RollbackRequestSchema,
  type RecoverRequest,
  type RecoverSuccessRequest,
  type RecoverUpdateAckRequest,
  type RecoverUpdateRequest,
  type RollbackAckRequest,
  type RollbackRequest,
} from "../../generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  SATPStage,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import type { IRollbackOutcome } from "../../temporal/workflow-ids";
import type { SATPLogger as Logger } from "../satp-logger";
import { getCrashedStage } from "../session-utils";
import {
  RECOVERY_MESSAGE_TYPE,
  safeSequenceNumber,
  signRecoveryMessage,
} from "./recovery-messages";

/**
 * Builds and signs the six messages of
 * draft-belchior-satp-gateway-recovery-06 §5.3. Sending is done by the
 * Temporal activities.
 */
export class CrashRecoveryClientService {
  constructor(
    private readonly log: Logger,
    private readonly signer: JsObjectSigner,
  ) {
    this.log.trace(`Initialized ${CrashRecoveryClientService.name}`);
  }

  /** RECOVER (§5.3.1). */
  public createRecoverRequest(
    sessionData: SessionData,
    lastEntryTimestampMs: number,
  ): RecoverRequest {
    return signRecoveryMessage(
      this.signer,
      RecoverRequestSchema,
      create(RecoverRequestSchema, {
        sessionId: sessionData.id,
        contextId: sessionData.transferContextId,
        messageType: RECOVERY_MESSAGE_TYPE.RECOVER,
        satpPhase: SATPStage[getCrashedStage(sessionData)],
        sequenceNumber: BigInt(safeSequenceNumber(sessionData)),
        isBackup: false,
        lastEntryTimestamp: BigInt(
          Number.isFinite(lastEntryTimestampMs) ? lastEntryTimestampMs : 0,
        ),
      }),
    );
  }

  /** RECOVER-UPDATE (§5.3.2). Sent even when `entries` is empty (§5.4.1). */
  public createRecoverUpdateRequest(
    sessionData: SessionData,
    hashRecoverMessage: string,
    fromSequenceNumber: number,
    entries: LogEntry[],
  ): RecoverUpdateRequest {
    const toSequenceNumber = entries.reduce(
      (max, entry) => (entry.sequenceNumber > max ? entry.sequenceNumber : max),
      BigInt(fromSequenceNumber),
    );
    return signRecoveryMessage(
      this.signer,
      RecoverUpdateRequestSchema,
      create(RecoverUpdateRequestSchema, {
        sessionId: sessionData.id,
        contextId: sessionData.transferContextId,
        messageType: RECOVERY_MESSAGE_TYPE.RECOVER_UPDATE,
        hashRecoverMessage,
        recoveredLogs: create(LogDiffSchema, {
          fromSequenceNumber: BigInt(fromSequenceNumber),
          toSequenceNumber,
          entries,
        }),
      }),
    );
  }

  /** RECOVER-UPDATE-ACK (§5.1 step 3). */
  public createRecoverUpdateAckRequest(
    sessionData: SessionData,
    success: boolean,
    hashRecoverUpdateMessage: string,
    entriesChanged: string[],
  ): RecoverUpdateAckRequest {
    return signRecoveryMessage(
      this.signer,
      RecoverUpdateAckRequestSchema,
      create(RecoverUpdateAckRequestSchema, {
        sessionId: sessionData.id,
        contextId: sessionData.transferContextId,
        messageType: RECOVERY_MESSAGE_TYPE.RECOVER_UPDATE_ACK,
        hashRecoverUpdateMessage,
        success,
        entriesChanged,
      }),
    );
  }

  /** RECOVER-SUCCESS (§5.3.3). */
  public createRecoverSuccessRequest(
    sessionData: SessionData,
    hashRecoverUpdateMessage: string,
    entriesChanged: string[],
  ): RecoverSuccessRequest {
    return signRecoveryMessage(
      this.signer,
      RecoverSuccessRequestSchema,
      create(RecoverSuccessRequestSchema, {
        sessionId: sessionData.id,
        contextId: sessionData.transferContextId,
        messageType: RECOVERY_MESSAGE_TYPE.RECOVER_SUCCESS,
        hashRecoverUpdateMessage,
        success: true,
        entriesChanged,
      }),
    );
  }

  /** ROLLBACK (§5.3.4): what this gateway undid on its own ledger. */
  public createRollbackRequest(
    sessionData: SessionData,
    outcome: IRollbackOutcome,
  ): RollbackRequest {
    return signRecoveryMessage(
      this.signer,
      RollbackRequestSchema,
      create(RollbackRequestSchema, {
        sessionId: sessionData.id,
        contextId: sessionData.transferContextId,
        messageType: RECOVERY_MESSAGE_TYPE.ROLLBACK,
        success: outcome.completed,
        actionsPerformed: outcome.actionsPerformed,
        proofs: outcome.proofs.map((proof) => proof.proofHash),
      }),
    );
  }

  /**
   * ROLLBACK-ACK (§5.3.5): what this gateway undid in response.
   * `hashRollbackMessage` is empty when no ROLLBACK was received (§5.4.3).
   */
  public createRollbackAckRequest(
    sessionData: SessionData,
    outcome: IRollbackOutcome,
    hashRollbackMessage: string,
  ): RollbackAckRequest {
    return signRecoveryMessage(
      this.signer,
      RollbackAckRequestSchema,
      create(RollbackAckRequestSchema, {
        sessionId: sessionData.id,
        contextId: sessionData.transferContextId,
        messageType: RECOVERY_MESSAGE_TYPE.ROLLBACK_ACK,
        success: outcome.completed,
        actionsPerformed: outcome.actionsPerformed,
        proofs: outcome.proofs.map((proof) =>
          create(RollbackProofSchema, {
            action: proof.action,
            stage: proof.stage,
            proofHash: proof.proofHash,
            timestamp: BigInt(proof.timestampMs),
          }),
        ),
        hashRollbackMessage,
        failedActions: outcome.failedActions,
      }),
    );
  }
}
