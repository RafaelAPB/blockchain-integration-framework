import {
  ApplicationFailure,
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
  sleep,
} from "@temporalio/workflow";
import type { CrashRecoveryActivities } from "../activities/crash-recovery-activities";
import {
  DEFAULT_RECOVERY_TIMEOUT_MS,
  WORKFLOW_SIGNAL,
  type IPeerRollbackSignal,
  type IRollbackAckSignal,
  type IRollbackWorkflowOptions,
} from "../workflow-ids";

export const peerRollbackSignal = defineSignal<[IPeerRollbackSignal]>(
  WORKFLOW_SIGNAL.PEER_ROLLBACK,
);
export const rollbackAckSignal = defineSignal<[IRollbackAckSignal]>(
  WORKFLOW_SIGNAL.ROLLBACK_ACK,
);
export const rollbackStateQuery = defineQuery<string>("rollbackState");

/** ROLLBACK is sent this many times before the peer counts as unconfirmed. */
const ROLLBACK_SEND_ATTEMPTS = 3;

// The local rollback issues ledger transactions and is logged per action, so
// it is never retried by Temporal: a second attempt reads the log instead.
const { executeRollbackActivity } = proxyActivities<CrashRecoveryActivities>({
  startToCloseTimeout: "10 minutes",
  retry: { maximumAttempts: 1 },
});

const { sendRollbackActivity, sendRollbackAckActivity, holdSessionActivity } =
  proxyActivities<CrashRecoveryActivities>({
    startToCloseTimeout: "2 minutes",
    retry: { maximumAttempts: 3 },
  });

/**
 * Rollback of one session on this gateway
 * (draft-belchior-satp-gateway-recovery-06 §5.3.4 and §5.3.5).
 *
 * One workflow per gateway per session covers both roles:
 *
 * - initiator: roll back locally, send ROLLBACK, wait for the peer's
 *   ROLLBACK-ACK. ROLLBACK is re-sent while waiting; the peer treats a
 *   repeat as a no-op and acks again.
 * - responder: roll back locally, send ROLLBACK-ACK with the outcome.
 *
 * If both gateways initiate, each receives the other's ROLLBACK while its
 * own workflow runs and answers it from here.
 *
 * The local rollback is at-most-once per compensation. When it does not
 * complete, or the peer does not confirm, the session is held for an
 * operator and the workflow fails with a type naming the reason.
 */
export async function rollbackWorkflow(
  sessionId: string,
  options: IRollbackWorkflowOptions = { mode: "initiator" },
): Promise<void> {
  let state = "ROLLING_BACK";
  let ack: IRollbackAckSignal | undefined;
  const unansweredPeerRollbacks: string[] = [];

  setHandler(peerRollbackSignal, (payload) => {
    unansweredPeerRollbacks.push(payload.hashRollbackMessage);
  });
  setHandler(rollbackAckSignal, (payload) => {
    ack = payload;
  });
  setHandler(rollbackStateQuery, () => state);

  const local = await executeRollbackActivity(sessionId);

  const answerPeer = async (): Promise<void> => {
    while (unansweredPeerRollbacks.length > 0) {
      await sendRollbackAckActivity(
        sessionId,
        local,
        unansweredPeerRollbacks.shift()!,
      );
    }
  };

  if (options.mode === "responder") {
    // The responder was started by the peer's ROLLBACK; the hash arrives in
    // the options and, when this run was already open, as a signal too.
    if (
      options.hashRollbackMessage !== undefined &&
      !unansweredPeerRollbacks.includes(options.hashRollbackMessage)
    ) {
      unansweredPeerRollbacks.push(options.hashRollbackMessage);
    }
    state = "SENDING_ROLLBACK_ACK";
    await answerPeer();
    if (!local.completed) {
      state = "LOCAL_ROLLBACK_INCOMPLETE";
      await holdSessionActivity(sessionId, `local rollback ${local.status}`);
      throw ApplicationFailure.create({
        message: `local rollback did not complete for session ${sessionId} (${local.status}): ${local.failedActions.join("; ")}`,
        type: "LocalRollbackIncomplete",
        nonRetryable: true,
      });
    }
    state = "ROLLED_BACK";
    return;
  }

  if (!local.completed) {
    // Nothing is announced: telling the peer to roll back while this side
    // could not would leave the two ledgers disagreeing.
    state = "LOCAL_ROLLBACK_INCOMPLETE";
    await answerPeer();
    await holdSessionActivity(sessionId, `local rollback ${local.status}`);
    throw ApplicationFailure.create({
      message: `local rollback did not complete for session ${sessionId} (${local.status}): ${local.failedActions.join("; ")}`,
      type: "LocalRollbackIncomplete",
      nonRetryable: true,
    });
  }

  const ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_RECOVERY_TIMEOUT_MS;
  for (let attempt = 1; attempt <= ROLLBACK_SEND_ATTEMPTS; attempt++) {
    state = "SENDING_ROLLBACK";
    try {
      await sendRollbackActivity(sessionId, local);
    } catch {
      // The peer may be down; the next attempt sends again.
    }
    state = "WAITING_ROLLBACK_ACK";
    const deadline = Date.now() + ackTimeoutMs;
    while (ack === undefined && Date.now() < deadline) {
      await condition(
        () => ack !== undefined || unansweredPeerRollbacks.length > 0,
        Math.max(deadline - Date.now(), 1),
      );
      await answerPeer();
    }
    if (ack !== undefined) {
      break;
    }
    if (attempt < ROLLBACK_SEND_ATTEMPTS) {
      await sleep(Math.min(ackTimeoutMs, 10_000) * attempt);
    }
  }
  await answerPeer();

  if (ack === undefined) {
    state = "PEER_ROLLBACK_UNCONFIRMED";
    await holdSessionActivity(sessionId, "peer rollback unconfirmed");
    throw ApplicationFailure.create({
      message: `no ROLLBACK-ACK from the counterparty for session ${sessionId}`,
      type: "PeerRollbackUnconfirmed",
      nonRetryable: true,
    });
  }
  const peer: IRollbackAckSignal = ack;
  if (!peer.success) {
    state = "PEER_ROLLBACK_FAILED";
    await holdSessionActivity(
      sessionId,
      `peer rollback failed: ${peer.failedActions.join("; ")}`,
    );
    throw ApplicationFailure.create({
      message: `counterparty rollback failed for session ${sessionId}: ${peer.failedActions.join("; ")}`,
      type: "CounterpartyRollbackFailed",
      nonRetryable: true,
    });
  }

  state = "ROLLED_BACK";
}
