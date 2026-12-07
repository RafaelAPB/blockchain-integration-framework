import { ApplicationFailure, Context } from "@temporalio/activity";
import {
  Client,
  WorkflowExecutionAlreadyStartedError,
} from "@temporalio/client";
import { State } from "../../generated/proto/cacti/satp/v13/session/session_pb";
import type { ILocalLogRepository } from "../../database/repository/interfaces/repository";
import { crashRecoveryWorkflowId, WORKFLOW_TYPE } from "../workflow-ids";

/**
 * Fallback task queue used when (re)starting the crash-recovery workflow for
 * a stale session. Callers should pass the ACTUAL task queue the SATP worker
 * listens on (it is instance-scoped by default — see CrashManager), so this
 * constant is only a last-resort fallback.
 */
const DEFAULT_TASK_QUEUE = "satp-crash-recovery";

/**
 * Factory that returns heartbeat-monitor activities bound to the provided
 * log repository and Temporal client.
 *
 * These activities implement the draft §5.1 heartbeat-based failure detection:
 * - `findStaleSessionsActivity` — queries the log repository to find sessions
 *   whose last log entry is older than the configured threshold.
 * - `signalStaleSessionActivity` — starts (or kicks) the crashed gateway's
 *   `crashRecoveryChildWorkflow` for the stale session via Temporal's
 *   signal-with-start, delivering an empty `recoverUpdate` signal.
 *
 * Both activities are called by `HeartbeatMonitorWorkflow`, which runs as a
 * Temporal Schedule (e.g. every 30 s).
 */
export function makeMonitorActivities(
  localRepository: ILocalLogRepository,
  temporalClient: Client,
  taskQueue?: string,
  /** This gateway's instance id — namespaces the workflow ids (risk #4). */
  instanceId?: string,
) {
  return {
    /**
     * draft §5.1 — heartbeat failure detection.
     *
     * Returns the session IDs of SATP sessions that have had no new log
     * activity within the `staleThresholdMs` window.  A session is considered
     * stale when its most recent log entry timestamp is older than
     * `Date.now() - staleThresholdMs`.
     *
     * Algorithm:
     *  1. Get all unique session IDs by reading all non-proof log entries.
     *  2. Get session IDs that have had recent activity (cutoff = now − threshold).
     *  3. Return the difference: all sessions minus recently active ones.
     */
    async findStaleSessionsActivity(
      staleThresholdMs: number,
    ): Promise<string[]> {
      Context.current().heartbeat({
        op: "findStaleSessions",
        staleThresholdMs,
      });
      try {
        // Cutoff in epoch milliseconds. The repository normalizes BOTH
        // timestamp encodings found in the logs table (numeric-ms strings —
        // the production writer convention — and legacy ISO strings) against
        // this number; previously an ISO cutoff was compared against
        // numeric-ms rows and EVERY session looked stale (risk #6).
        const cutoffMs = Date.now() - staleThresholdMs;

        // The latest snapshot per session; concluded sessions are never
        // stale, however old their last entry is.
        const allLogs = await localRepository.readLogsNotProofs();
        const allSessionIds = new Set(
          allLogs
            .filter((log) => !isConcludedSnapshot(log.data))
            .map((log) => log.sessionId),
        );

        const recentLogs =
          await localRepository.readLogsMoreRecentThanTimestamp(cutoffMs);
        const recentSessionIds = new Set(recentLogs.map((l) => l.sessionId));

        return [...allSessionIds].filter((id) => !recentSessionIds.has(id));
      } catch (err) {
        throw ApplicationFailure.create({
          message: `findStaleSessionsActivity failed: ${String(err)}`,
          type: "FindStaleSessionsError",
          nonRetryable: false,
        });
      }
    },

    /**
     * draft §5.1 — kicks crash-recovery for a stale session.
     *
     * Uses Temporal `signalWithStart` against the crashed gateway's
     * `crashRecoveryChildWorkflow` (id derived via `crashRecoveryWorkflowId`):
     * if the workflow is not running it is started with an empty
     * `recoverUpdate` signal, which drives it straight into its RECOVER flow;
     * if it is already running the empty update is harmless. If neither the
     * workflow nor the session exists any more, the "not found" error is
     * swallowed; every other error is rethrown for Temporal to retry.
     */
    async signalStaleSessionActivity(sessionId: string): Promise<void> {
      Context.current().heartbeat({ op: "signalStaleSession", sessionId });
      try {
        // Starts this gateway's recovery workflow for the session, or
        // leaves an open run alone.
        await temporalClient.workflow.start(WORKFLOW_TYPE.RECOVERY, {
          workflowId: crashRecoveryWorkflowId(instanceId, sessionId),
          taskQueue:
            taskQueue ??
            process.env["TEMPORAL_TASK_QUEUE"] ??
            DEFAULT_TASK_QUEUE,
          args: [sessionId],
        });
      } catch (err) {
        // WorkflowNotFoundError → session already completed; safe to ignore.
        if (err instanceof WorkflowExecutionAlreadyStartedError) {
          return;
        }
        throw ApplicationFailure.create({
          message: `signalStaleSessionActivity failed for session ${sessionId}: ${String(err)}`,
          type: "SignalStaleSessionError",
          nonRetryable: false,
        });
      }
    },
  };
}

const CONCLUDED_STATES: unknown[] = [
  State.COMPLETED,
  State.REJECTED,
  State.RECOVERED,
  State[State.COMPLETED],
  State[State.REJECTED],
  State[State.RECOVERED],
];

function isConcludedSnapshot(data: string): boolean {
  try {
    return CONCLUDED_STATES.includes(JSON.parse(data)?.state);
  } catch {
    return false;
  }
}

export type MonitorActivities = ReturnType<typeof makeMonitorActivities>;
