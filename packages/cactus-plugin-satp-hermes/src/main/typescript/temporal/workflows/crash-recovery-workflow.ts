import {
  ApplicationFailure,
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";
import type { CrashRecoveryActivities } from "../activities/crash-recovery-activities";
import {
  DEFAULT_RECOVERY_TIMEOUT_MS,
  WORKFLOW_SIGNAL,
  type IRecoverSuccessSignal,
  type IRecoverUpdateAckSignal,
  type IRecoverUpdateSignal,
} from "../workflow-ids";

export const recoverUpdateSignal = defineSignal<[IRecoverUpdateSignal]>(
  WORKFLOW_SIGNAL.RECOVER_UPDATE,
);
export const recoverUpdateAckSignal = defineSignal<[IRecoverUpdateAckSignal]>(
  WORKFLOW_SIGNAL.RECOVER_UPDATE_ACK,
);
export const recoverSuccessSignal = defineSignal<[IRecoverSuccessSignal]>(
  WORKFLOW_SIGNAL.RECOVER_SUCCESS,
);
export const sessionStateQuery = defineQuery<string>("sessionState");

const {
  sendRecoverActivity,
  sendRecoverUpdateAckActivity,
  pushRecoverUpdateActivity,
  pushRecoverSuccessActivity,
} = proxyActivities<CrashRecoveryActivities>({
  startToCloseTimeout: "2 minutes",
  retry: { maximumAttempts: 3 },
});

/**
 * Recovery, run by the gateway that crashed
 * (draft-belchior-satp-gateway-recovery-06 §5.1):
 *
 *   1. send RECOVER
 *   2. wait for RECOVER-UPDATE (the handler stored the log diff)
 *   3. send RECOVER-UPDATE-ACK
 *   4. wait for RECOVER-SUCCESS
 *
 * If the counterparty does not answer within `timeoutMs` at step 2 or 4 the
 * workflow fails. It does not roll back itself: the crash manager owns that
 * decision, so a retried recovery can never race a rollback it started
 * (draft §5.2.2).
 *
 * @param timeoutMs Wait per step, derived from the session by the caller.
 */
export async function crashRecoveryChildWorkflow(
  sessionId: string,
  timeoutMs = DEFAULT_RECOVERY_TIMEOUT_MS,
): Promise<void> {
  let state = "RECOVERING";
  let update: IRecoverUpdateSignal | undefined;
  let successReceived = false;

  setHandler(recoverUpdateSignal, (payload) => {
    update = payload;
  });
  setHandler(recoverSuccessSignal, () => {
    successReceived = true;
  });
  setHandler(sessionStateQuery, () => state);

  await sendRecoverActivity(sessionId);

  state = "WAITING_RECOVER_UPDATE";
  if (!(await condition(() => update !== undefined, timeoutMs))) {
    state = "TIMED_OUT";
    throw ApplicationFailure.create({
      message: `RECOVER-UPDATE not received within ${timeoutMs}ms for session ${sessionId}`,
      type: "RecoverUpdateTimeout",
      nonRetryable: true,
    });
  }

  state = "SENDING_UPDATE_ACK";
  const received = update!;
  await sendRecoverUpdateAckActivity(
    sessionId,
    true,
    received.hashRecoverUpdateMessage,
    received.entriesChanged,
  );

  state = "WAITING_RECOVER_SUCCESS";
  if (!(await condition(() => successReceived, timeoutMs))) {
    state = "TIMED_OUT";
    throw ApplicationFailure.create({
      message: `RECOVER-SUCCESS not received within ${timeoutMs}ms for session ${sessionId}`,
      type: "RecoverSuccessTimeout",
      nonRetryable: true,
    });
  }

  state = "RECOVERED";
}

/**
 * The other half, run by the gateway that did NOT crash, started when it
 * accepts a RECOVER:
 *
 *   1. send RECOVER-UPDATE with its log diff (possibly empty)
 *   2. wait for RECOVER-UPDATE-ACK
 *   3. send RECOVER-SUCCESS
 *
 * It never rolls back: if the crashed gateway goes silent again, this
 * gateway's own crash detection decides what happens to the session.
 */
export async function recoveryResponderWorkflow(
  sessionId: string,
  hashRecoverMessage: string,
  fromSequenceNumber: number,
  timeoutMs = DEFAULT_RECOVERY_TIMEOUT_MS,
): Promise<void> {
  let state = "SENDING_RECOVER_UPDATE";
  let ack: IRecoverUpdateAckSignal | undefined;

  setHandler(recoverUpdateAckSignal, (payload) => {
    ack = payload;
  });
  setHandler(sessionStateQuery, () => state);

  await pushRecoverUpdateActivity(
    sessionId,
    hashRecoverMessage,
    fromSequenceNumber,
  );

  state = "WAITING_RECOVER_UPDATE_ACK";
  if (!(await condition(() => ack !== undefined, timeoutMs))) {
    state = "TIMED_OUT";
    throw ApplicationFailure.create({
      message: `RECOVER-UPDATE-ACK not received within ${timeoutMs}ms for session ${sessionId}`,
      type: "RecoverUpdateAckTimeout",
      nonRetryable: true,
    });
  }
  const received = ack!;
  if (!received.success) {
    state = "UPDATE_REJECTED";
    throw ApplicationFailure.create({
      message: `the crashed gateway could not apply the log diff for session ${sessionId}`,
      type: "RecoverUpdateRejected",
      nonRetryable: true,
    });
  }

  state = "SENDING_RECOVER_SUCCESS";
  await pushRecoverSuccessActivity(sessionId, received.entriesChanged);
  state = "RECOVERY_CONFIRMED";
}
