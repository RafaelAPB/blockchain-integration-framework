/**
 * Workflow ID conventions for the SATP Temporal integration.
 *
 * Pure string helpers — no @temporalio imports — so they are safe to use from
 * workflow code, activities, connect-rpc handlers and gateway services alike.
 * Every signal target in the codebase MUST be derived through these helpers;
 * hardcoding workflow ids elsewhere is what previously left the signal bridge
 * pointing at workflows that never existed.
 *
 * IDS ARE NAMESPACED PER GATEWAY INSTANCE (adversarial-review risk #4):
 * two gateway instances commonly share one Temporal namespace, and both may
 * classify the SAME session as crashed (e.g. after a partition heals). With
 * the previous session-only ids (`crash-recovery-<id>`) the loser attached to
 * the winner's run and observed a foreign outcome; with instance-scoped ids
 * each instance runs its OWN workflow against its OWN local state, so
 * execution is isolated by construction (task queues are per-instance too —
 * see CrashManager). Ids are opaque strings: never parse components back out
 * of them — derive every id through these helpers so start/signal/cancel
 * sites always agree.
 */

export const CRASH_RECOVERY_WORKFLOW_ID_PREFIX = "crash-recovery-";
export const ROLLBACK_WORKFLOW_ID_PREFIX = "rollback-";

/**
 * Workflow id of the per-session forward-recovery workflow, scoped to the
 * gateway instance that runs it (`crash-recovery-<instanceId>-<sessionId>`).
 *
 * `instanceId` is optional ONLY so legacy call sites that cannot know their
 * instance id (direct handler constructions in test meshes) keep producing
 * the unscoped legacy id `crash-recovery-<sessionId>`; every production
 * start/signal site passes the instance id.
 */
export function crashRecoveryWorkflowId(
  instanceId: string | undefined,
  sessionId: string,
): string {
  return instanceId
    ? `${CRASH_RECOVERY_WORKFLOW_ID_PREFIX}${instanceId}-${sessionId}`
    : `${CRASH_RECOVERY_WORKFLOW_ID_PREFIX}${sessionId}`;
}

/**
 * Workflow id of the per-session rollback workflow, scoped to the gateway
 * instance that runs it (`rollback-<instanceId>-<sessionId>`). See the
 * instanceId note on {@link crashRecoveryWorkflowId}.
 */
export function rollbackWorkflowId(
  instanceId: string | undefined,
  sessionId: string,
): string {
  return instanceId
    ? `${ROLLBACK_WORKFLOW_ID_PREFIX}${instanceId}-${sessionId}`
    : `${ROLLBACK_WORKFLOW_ID_PREFIX}${sessionId}`;
}

// Not an extension of CRASH_RECOVERY_WORKFLOW_ID_PREFIX: with one, a gateway
// whose instance id starts with "responder-" could produce another gateway's
// responder id.
export const RECOVERY_RESPONDER_WORKFLOW_ID_PREFIX = "recovery-responder-";

/**
 * Id of the workflow in which the gateway that did NOT crash answers a
 * RECOVER (RECOVER-UPDATE, then RECOVER-SUCCESS).
 */
export function recoveryResponderWorkflowId(
  instanceId: string | undefined,
  sessionId: string,
): string {
  return instanceId
    ? `${RECOVERY_RESPONDER_WORKFLOW_ID_PREFIX}${instanceId}-${sessionId}`
    : `${RECOVERY_RESPONDER_WORKFLOW_ID_PREFIX}${sessionId}`;
}

/**
 * Workflow type names and signal names, shared by the workflows and by the
 * code that starts and signals them. Starting by name keeps workflow modules
 * out of the gateway's main thread.
 */
export const WORKFLOW_TYPE = {
  RECOVERY: "crashRecoveryChildWorkflow",
  RECOVERY_RESPONDER: "recoveryResponderWorkflow",
  ROLLBACK: "rollbackWorkflow",
} as const;

export const WORKFLOW_SIGNAL = {
  RECOVER_UPDATE: "recoverUpdate",
  RECOVER_UPDATE_ACK: "recoverUpdateAck",
  RECOVER_SUCCESS: "recoverSuccess",
  PEER_ROLLBACK: "peerRollback",
  ROLLBACK_ACK: "rollbackAck",
} as const;

/** Namespace of a gateway's workflows unless configured otherwise. */
export const DEFAULT_TEMPORAL_NAMESPACE = "satp";

/**
 * Default wait for the counterparty, per step of recovery and rollback and
 * before a silent counterparty counts as gone. Overridden per gateway with
 * `crashRecoveryTimeoutMs`.
 */
export const DEFAULT_RECOVERY_TIMEOUT_MS = 60_000;

/**
 * Failure types the crash manager acts on. They cross the Temporal boundary
 * as the `type` of an ApplicationFailure.
 */
export const RECOVERY_FAILURE_TYPE = {
  /** The counterparty refused RECOVER: it already rolled the session back. */
  PEER_ROLLED_BACK: "PeerRolledBack",
} as const;

/** RECOVER-UPDATE was stored locally. Carries hashes only, never entries. */
export interface IRecoverUpdateSignal {
  sessionId: string;
  hashRecoverUpdateMessage: string;
  entriesChanged: string[];
}

export interface IRecoverUpdateAckSignal {
  sessionId: string;
  success: boolean;
  entriesChanged: string[];
}

export interface IRecoverSuccessSignal {
  sessionId: string;
}

/** The counterparty sent ROLLBACK. */
export interface IPeerRollbackSignal {
  sessionId: string;
  hashRollbackMessage: string;
}

/** The counterparty reported its own rollback with ROLLBACK-ACK. */
export interface IRollbackAckSignal {
  sessionId: string;
  success: boolean;
  failedActions: string[];
}

export interface IRollbackWorkflowOptions {
  /**
   * `initiator`: this gateway decided to roll back and tells the peer.
   * `responder`: the peer sent ROLLBACK and this gateway answers.
   */
  mode: "initiator" | "responder";
  /** Responder only: hash of the ROLLBACK being answered. */
  hashRollbackMessage?: string;
  /** Initiator only: how long to wait for ROLLBACK-ACK per attempt. */
  ackTimeoutMs?: number;
}

/**
 * Result of a local rollback as a plain object, so it can cross the Temporal
 * data converter and be turned into ROLLBACK or ROLLBACK-ACK.
 */
export interface IRollbackOutcome {
  /** One of ROLLBACK_STATUS. */
  status: string;
  /** True only when every needed compensation is done. */
  completed: boolean;
  actionsPerformed: string[];
  proofs: IRollbackProof[];
  /** `ACTION (STATUS): details` for every entry that did not complete. */
  failedActions: string[];
}

export interface IRollbackProof {
  action: string;
  stage: string;
  proofHash: string;
  timestampMs: number;
}
