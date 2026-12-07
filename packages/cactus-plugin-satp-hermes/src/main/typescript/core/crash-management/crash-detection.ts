import {
  State,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import { DEFAULT_RECOVERY_TIMEOUT_MS } from "../../temporal/workflow-ids";
import { CrashStatus } from "../types";

const MIN_RECOVERY_TIMEOUT_MS = 1_000;

/**
 * Timing of crash recovery on one gateway, used for every session that did
 * not set its own `maxTimeout` and `maxRetries`.
 */
export interface ICrashRecoveryTimings {
  /**
   * How long the counterparty may stay silent before the session is rolled
   * back, and how long each recovery or rollback step waits for an answer.
   */
  timeoutMs: number;
  /** Recovery attempts before the session is rolled back. */
  maxRetries: number;
}

export const DEFAULT_CRASH_RECOVERY_TIMINGS: ICrashRecoveryTimings = {
  timeoutMs: DEFAULT_RECOVERY_TIMEOUT_MS,
  maxRetries: 3,
};

export interface ICrashDetectionInput {
  state: State;
  /** An operator hold is recorded for the session. */
  held: boolean;
  /**
   * The session was rebuilt from the log after this gateway restarted, and
   * has not been recovered since: this gateway crashed in it.
   */
  reconstructedAfterRestart: boolean;
  /** The forward flow is paused on an external (adapter) decision. */
  awaitingExternalDecision: boolean;
  /** Latest own log row of the session, if any. */
  lastLog?: { operation: string; timestampMs: number };
  nowMs: number;
  /** Silence after which the counterparty counts as gone. */
  staleAfterMs: number;
}

/**
 * Decides what crash handling a session needs.
 *
 * - A session this gateway rebuilt after a restart needs recovery
 *   (draft-belchior-satp-gateway-recovery-06 §5.1: the crashed gateway sends
 *   RECOVER).
 * - A live session needs rollback only when this gateway finished its own
 *   step (`done`) and the counterparty then stayed silent past the timeout
 *   (draft §5.4.3). While this gateway's own step is still running, however
 *   long the ledger or an adapter takes, nothing is wrong.
 */
export function classifySession(input: ICrashDetectionInput): CrashStatus {
  if (
    input.state === State.COMPLETED ||
    input.state === State.REJECTED ||
    input.state === State.RECOVERED ||
    input.held
  ) {
    return CrashStatus.IDLE;
  }
  if (input.reconstructedAfterRestart) {
    return CrashStatus.IN_RECOVERY;
  }
  if (input.awaitingExternalDecision || !input.lastLog) {
    return CrashStatus.IDLE;
  }
  if (input.lastLog.operation !== "done") {
    return CrashStatus.IDLE;
  }
  if (!Number.isFinite(input.lastLog.timestampMs)) {
    return CrashStatus.ERROR;
  }
  return input.nowMs - input.lastLog.timestampMs > input.staleAfterMs
    ? CrashStatus.IN_ROLLBACK
    : CrashStatus.IDLE;
}

function positive(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * How long the counterparty may stay silent: the session's `maxTimeout`,
 * else the gateway's.
 */
export function stalenessThresholdMs(
  sessionData: SessionData,
  timings: ICrashRecoveryTimings,
): number {
  return positive(sessionData.maxTimeout) ?? timings.timeoutMs;
}

/**
 * Wait per recovery or rollback step: the session's `maxTimeout`, else the
 * gateway's, never past the moment the asset lock expires (draft §5.2.2).
 */
export function recoveryStepTimeoutMs(
  sessionData: SessionData,
  timings: ICrashRecoveryTimings,
  nowMs: number = Date.now(),
): number {
  let timeout = positive(sessionData.maxTimeout) ?? timings.timeoutMs;
  const lockExpiresAt = positive(sessionData.lockAssertionExpiration);
  if (lockExpiresAt !== undefined) {
    timeout = Math.min(timeout, lockExpiresAt - nowMs);
  }
  return Math.max(timeout, MIN_RECOVERY_TIMEOUT_MS);
}

export function maxRecoveryAttempts(
  sessionData: SessionData,
  timings: ICrashRecoveryTimings,
): number {
  return positive(sessionData.maxRetries) ?? timings.maxRetries;
}
