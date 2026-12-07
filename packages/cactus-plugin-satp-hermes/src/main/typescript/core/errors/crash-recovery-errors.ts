import { SATPInternalError } from "./satp-errors";
import { SATPErrorType } from "./satp-error-type";

/**
 * Errors of the crash-recovery sub-protocol
 * (draft-belchior-satp-gateway-recovery-06 §5.3). The numeric code is the
 * HTTP-style status the crash handler maps to a ConnectRPC code.
 */

export class RecoverySessionNotFoundError extends SATPInternalError {
  constructor(sessionId: string) {
    super(`crash recovery: session not found: ${sessionId}`, null, 404);
    this.errorType = SATPErrorType.SESSION_NOT_FOUND;
  }
}

/** The session view has no CLIENT or SERVER role, so no side can be chosen. */
export class RecoverySessionRoleError extends SATPInternalError {
  constructor(sessionId: string) {
    super(
      `crash recovery: session ${sessionId} has no CLIENT or SERVER role`,
      null,
      409,
    );
  }
}

/** A message arrived that the session's recovery state does not expect. */
export class RecoveryUnexpectedMessageError extends SATPInternalError {
  constructor(tag: string, sessionId: string, reason: string) {
    super(
      `${tag}, unexpected message for session ${sessionId}: ${reason}`,
      null,
      409,
    );
  }
}

/** A message does not echo the hash of the message it answers. */
export class RecoveryHashMismatchError extends SATPInternalError {
  constructor(tag: string, sessionId: string, field: string) {
    super(
      `${tag}, ${field} does not match the message it answers for session ${sessionId}`,
      null,
      400,
    );
    this.errorType = SATPErrorType.HASH_MISS_MATCH;
  }
}

/** A log entry carried by RECOVER-UPDATE failed validation. */
export class RecoveryLogEntryRejectedError extends SATPInternalError {
  constructor(tag: string, sessionId: string, reason: string) {
    super(
      `${tag}, log entry rejected for session ${sessionId}: ${reason}`,
      null,
      400,
    );
  }
}

/** Primary-backup mode (draft §6) is not implemented. */
export class RecoveryBackupGatewayNotSupportedError extends SATPInternalError {
  constructor(sessionId: string) {
    super(
      `crash recovery: backup-gateway recovery is not supported (session ${sessionId})`,
      null,
      501,
    );
  }
}

/**
 * RECOVER reached a session this gateway already rolled back, or is holding
 * for an operator. There is nothing left to resume: the sender has to roll
 * back its own side.
 */
export class RecoverySessionRolledBackError extends SATPInternalError {
  constructor(sessionId: string, reason: string) {
    super(
      `crash recovery: session ${sessionId} cannot be recovered: ${reason}`,
      null,
      410,
    );
  }
}

/**
 * Rollback was requested after the transfer passed the point of no return
 * (commit-final, draft-ietf-satp-core-16 §11.5).
 */
export class RollbackPastPointOfNoReturnError extends SATPInternalError {
  constructor(sessionId: string) {
    super(
      `crash recovery: session ${sessionId} is past the point of no return; rollback refused`,
      null,
      409,
    );
  }
}

/**
 * A forward SATP message reached a session that is being recovered or
 * rolled back. The forward flow must not act on it concurrently.
 */
export class SessionRecoveringError extends SATPInternalError {
  constructor(tag: string, sessionId: string) {
    super(
      `${tag}, session ${sessionId} is being recovered or rolled back`,
      null,
      409,
    );
  }
}

/** A resume was asked for a session that is not waiting to be resumed. */
export class SessionNotResumableError extends SATPInternalError {
  constructor(tag: string, sessionId: string, reason: string) {
    super(
      `${tag}, session ${sessionId} cannot be resumed: ${reason}`,
      null,
      409,
    );
  }
}

/**
 * `String(error)` followed by each cause. The bridge errors keep their
 * detail in `cause` and a fixed text in `message`, so the message alone
 * says only "Leaf Error".
 */
export function describeError(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (
    let current = error;
    current !== undefined && current !== null && !seen.has(current);
    current = (current as { cause?: unknown }).cause
  ) {
    seen.add(current);
    parts.push(String(current));
    if (!(current instanceof Error)) {
      break;
    }
  }
  return parts.join(": caused by ") || String(error);
}
