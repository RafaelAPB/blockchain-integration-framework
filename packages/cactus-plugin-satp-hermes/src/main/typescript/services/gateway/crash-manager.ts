import {
  Checks,
  type JsObjectSigner,
  type LogLevelDesc,
} from "@hyperledger-cacti/cactus-common";
import { context, SpanStatusCode } from "@opentelemetry/api";
import { Connection, WorkflowClient } from "@temporalio/client";
import type { NativeConnection } from "@temporalio/worker";
import schedule, { type Job } from "node-schedule";
import { CrashRecoveryClientService } from "../../core/crash-management/client-service";
import {
  classifySession,
  DEFAULT_CRASH_RECOVERY_TIMINGS,
  maxRecoveryAttempts,
  recoveryStepTimeoutMs,
  stalenessThresholdMs,
  type ICrashRecoveryTimings,
} from "../../core/crash-management/crash-detection";
import { CrashRecoveryHandler } from "../../core/crash-management/crash-handler";
import {
  readSessionHold,
  sessionDataView,
  TERMINAL_STATE_LOG_TYPE,
} from "../../core/crash-management/recovery-messages";
import {
  RollbackStrategyFactory,
  type IRollbackStrategyFactory,
} from "../../core/crash-management/rollback/rollback-strategy-factory";
import { CrashRecoveryServerService } from "../../core/crash-management/server-service";
import { parseSessionSnapshot } from "../../core/crash-management/session-snapshot";
import { type SATPLogger as Logger } from "../../core/satp-logger";
import { SATPLoggerProvider as LoggerProvider } from "../../core/satp-logger-provider";
import { SATPSession } from "../../core/satp-session";
import { CrashStatus, isSnapshotLogType } from "../../core/types";
import type { SATPCrossChainManager } from "../../cross-chain-mechanisms/satp-cc-manager";
import type {
  ILocalLogRepository,
  IRemoteLogRepository,
} from "../../database/repository/interfaces/repository";
import { parseLogTimestampMs } from "../../database/repository/knex-local-log-repository";
import type { ClaimFormat } from "../../generated/proto/cacti/satp/v13/common/message_pb";
import {
  State,
  Type,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import type { ICrashRecoveryActivityDeps } from "../../temporal/activities/crash-recovery-activities";
import {
  createSatpTemporalWorker,
  type ISatpTemporalWorkerHandle,
} from "../../temporal/worker";
import {
  RecoveryWorkflowLauncher,
  type IRecoveryWorkflows,
} from "../../temporal/workflow-launcher";
import {
  DEFAULT_TEMPORAL_NAMESPACE,
  RECOVERY_FAILURE_TYPE,
} from "../../temporal/workflow-ids";
import type { SATPHandler } from "../../types/satp-protocol";
import { MonitorService } from "../monitoring/monitor";
import type { GatewayOrchestrator } from "./gateway-orchestrator";

export interface ICrashRecoveryManagerOptions {
  logLevel?: LogLevelDesc;
  localRepository: ILocalLogRepository;
  remoteRepository?: IRemoteLogRepository;
  instanceId: string;
  ccManager: SATPCrossChainManager;
  orchestrator: GatewayOrchestrator;
  signer: JsObjectSigner;
  /** Crash-detection tick; default every 2 seconds. */
  healthCheckInterval?: string | schedule.RecurrenceRule;
  monitorService: MonitorService;
  /**
   * The session map of the forward path. It must be the same Map instance
   * the stage handlers use, or sessions of running transfers are invisible
   * here.
   */
  sessions?: Map<string, SATPSession>;
  /** Temporal frontend gRPC address; default TEMPORAL_ADDRESS, then "localhost:7233". */
  temporalAddress?: string;
  /** Default TEMPORAL_NAMESPACE, then "satp". */
  temporalNamespace?: string;
  /**
   * Task queue of this gateway's worker, used verbatim. When omitted the
   * queue is TEMPORAL_TASK_QUEUE (or "satp-crash-recovery") suffixed with
   * the instance id, so gateways sharing a namespace never run each other's
   * workflows.
   */
  temporalTaskQueue?: string;
  /** Bring-your-own workflow client (an embedded test server's). */
  temporalWorkflowClient?: WorkflowClient;
  /** Bring-your-own worker connection; not closed on shutdown. */
  temporalNativeConnection?: NativeConnection;
  /** Replaces the Temporal-backed workflows (tests). */
  recoveryWorkflows?: IRecoveryWorkflows;
  /** Claim format of the bridge leaves the forward path uses. */
  claimFormat?: ClaimFormat;
  /**
   * Counterparty silence tolerated before rollback, and wait per recovery
   * or rollback step, for sessions that set no `maxTimeout`. Default 60 s.
   */
  recoveryTimeoutMs?: number;
  /**
   * Recovery attempts before rollback, for sessions that set no
   * `maxRetries`. Default 3.
   */
  maxRecoveryRetries?: number;
  /**
   * How many times startup tries to reach Temporal before it fails, and the
   * pause between tries. Default 5 tries, 2 seconds apart.
   */
  temporalConnectAttempts?: number;
  temporalConnectRetryMs?: number;
  /**
   * Replaces the per-stage rollback strategies, to swap how a session is
   * rolled back on the ledger.
   */
  rollbackStrategyFactory?: IRollbackStrategyFactory;
  /**
   * True while the forward flow of a session waits on an external decision
   * (an adapter approval gate). Such a session is not timed out.
   */
  isAwaitingExternalDecision?: (sessionId: string) => boolean;
}

const DEFAULT_TEMPORAL_CONNECT_ATTEMPTS = 5;
const DEFAULT_TEMPORAL_CONNECT_RETRY_MS = 2_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 10 * 60_000;

/** True when the error, or a cause of it, is a Temporal failure of `type`. */
function hasFailureType(error: unknown, type: string): boolean {
  for (
    let current = error;
    current instanceof Error;
    current = (current as { cause?: unknown }).cause
  ) {
    if ((current as { type?: unknown }).type === type) {
      return true;
    }
  }
  return false;
}

/**
 * Detects crashed sessions and drives them to a conclusion.
 *
 * Detection is an in-process timer that only reads the local log. Every
 * recovery message and every ledger compensation runs in a Temporal
 * workflow, started here (draft-belchior-satp-gateway-recovery-06 §5).
 *
 * Sessions are handled independently: one slow recovery never delays
 * another, and a session has at most one recovery or rollback in flight.
 */
export class CrashManager {
  public static readonly CLASS_NAME = "CrashManager";
  private readonly log: Logger;
  private readonly instanceId: string;
  public sessions: Map<string, SATPSession>;
  public localRepository: ILocalLogRepository;
  public remoteRepository: IRemoteLogRepository | undefined;
  private readonly orchestrator: GatewayOrchestrator;
  private readonly signer: JsObjectSigner;
  private readonly monitorService: MonitorService;
  private readonly workflows: IRecoveryWorkflows;
  private readonly clientService: CrashRecoveryClientService;
  private readonly rollbackStrategyFactory: IRollbackStrategyFactory;
  private readonly timings: ICrashRecoveryTimings;
  private readonly crashRecoveryHandler: CrashRecoveryHandler;
  private readonly temporalNamespace: string;
  private readonly temporalTaskQueue: string;
  private temporalWorker?: ISatpTemporalWorkerHandle;
  private crashScheduler?: Job;
  private isSchedulerPaused = false;
  /** Sessions rebuilt from the log after a restart and not yet resolved. */
  private readonly reconstructed = new Set<string>();
  /** Sessions with a recovery or rollback running. */
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly held = new Set<string>();
  /**
   * Exponential backoff per session after a failed resolution, so a
   * permanently failing one is not retried on every tick.
   */
  private readonly backoff = new Map<
    string,
    { failures: number; nextAttemptAt: number }
  >();

  constructor(public readonly options: ICrashRecoveryManagerOptions) {
    const fnTag = `${CrashManager.CLASS_NAME}#constructor()`;
    Checks.truthy(options, `${fnTag} arg options`);

    this.monitorService = options.monitorService;
    this.log = LoggerProvider.getOrCreate(
      { level: options.logLevel, label: this.className },
      this.monitorService,
    );
    this.instanceId = options.instanceId;
    this.sessions = options.sessions ?? new Map<string, SATPSession>();
    this.localRepository = options.localRepository;
    this.remoteRepository = options.remoteRepository;
    this.signer = options.signer;
    this.orchestrator = options.orchestrator;

    this.temporalNamespace =
      options.temporalNamespace ??
      process.env["TEMPORAL_NAMESPACE"] ??
      DEFAULT_TEMPORAL_NAMESPACE;
    this.temporalTaskQueue =
      options.temporalTaskQueue ??
      `${process.env["TEMPORAL_TASK_QUEUE"] ?? "satp-crash-recovery"}-${this.instanceId}`;

    this.timings = {
      timeoutMs:
        options.recoveryTimeoutMs ?? DEFAULT_CRASH_RECOVERY_TIMINGS.timeoutMs,
      maxRetries:
        options.maxRecoveryRetries ?? DEFAULT_CRASH_RECOVERY_TIMINGS.maxRetries,
    };

    this.workflows =
      options.recoveryWorkflows ??
      new RecoveryWorkflowLauncher({
        // Lazy: no network I/O until the first workflow call.
        client:
          options.temporalWorkflowClient ??
          new WorkflowClient({
            namespace: this.temporalNamespace,
            connection: Connection.lazy({
              address:
                options.temporalAddress ??
                process.env["TEMPORAL_ADDRESS"] ??
                "localhost:7233",
            }),
          }),
        instanceId: this.instanceId,
        taskQueue: this.temporalTaskQueue,
      });

    this.clientService = new CrashRecoveryClientService(this.log, this.signer);
    this.rollbackStrategyFactory =
      options.rollbackStrategyFactory ??
      new RollbackStrategyFactory({
        bridgeManager: options.ccManager.getClientBridgeManagerInterface(),
        logRepository: this.localRepository,
        log: this.log,
        monitorService: this.monitorService,
        sessions: this.sessions,
        claimFormat: options.claimFormat,
      });
    this.crashRecoveryHandler = new CrashRecoveryHandler(
      new CrashRecoveryServerService(
        this.localRepository,
        this.sessions,
        this.signer,
        this.log,
        this.monitorService,
        this.timings,
      ),
      this.workflows,
      this.log,
      this.monitorService,
    );
    this.orchestrator.addHandlers(
      new Map<string, SATPHandler>([
        ["crash-handler", this.crashRecoveryHandler],
      ]),
    );
    this.log.info(`Instantiated ${this.className} OK`);
  }

  get className(): string {
    return CrashManager.CLASS_NAME;
  }

  public getInstanceId(): string {
    return this.instanceId;
  }

  /**
   * Connects the Temporal worker, rebuilds sessions from the local log,
   * lets the worker take tasks and arms crash detection. Throws when
   * Temporal stays unreachable: a gateway with crash recovery enabled and
   * no worker has no recovery.
   */
  public async startTemporalWorker(): Promise<void> {
    const fnTag = `${this.className}#startTemporalWorker()`;
    if (this.temporalWorker) {
      this.log.info(`${fnTag} Temporal worker already running`);
      return;
    }
    this.temporalWorker = await this.createWorkerWithRetry();
    // Before the worker takes a task: a workflow left open by the previous
    // process may run an activity at once, and activities need the session.
    await this.recoverSessions();
    this.temporalWorker.run().catch((err: unknown) => {
      this.log.error(`${fnTag} Temporal worker run loop failed: ${err}`);
    });
    this.log.info(
      `${fnTag} Temporal worker started on queue ${this.temporalTaskQueue} in namespace ${this.temporalNamespace}`,
    );
    this.initializeCrashDetection();
  }

  /** What the recovery and rollback activities of this gateway work with. */
  private activityDeps(): ICrashRecoveryActivityDeps {
    return {
      sessions: this.sessions,
      clientService: this.clientService,
      rollbackStrategyFactory: this.rollbackStrategyFactory,
      monitorService: this.monitorService,
      orchestrator: this.orchestrator,
      localRepository: this.localRepository,
      signer: this.signer,
    };
  }

  private async createWorkerWithRetry(): Promise<ISatpTemporalWorkerHandle> {
    const fnTag = `${this.className}#createWorkerWithRetry()`;
    const attempts =
      this.options.temporalConnectAttempts ?? DEFAULT_TEMPORAL_CONNECT_ATTEMPTS;
    const retryMs =
      this.options.temporalConnectRetryMs ?? DEFAULT_TEMPORAL_CONNECT_RETRY_MS;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await createSatpTemporalWorker(
          { ...this.activityDeps(), log: this.log },
          {
            address: this.options.temporalAddress,
            namespace: this.temporalNamespace,
            taskQueue: this.temporalTaskQueue,
            connection: this.options.temporalNativeConnection,
          },
        );
      } catch (err) {
        lastError = err;
        this.log.warn(`${fnTag} attempt ${attempt}/${attempts} failed: ${err}`);
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, retryMs));
        }
      }
    }
    throw new Error(
      `${fnTag} Temporal worker could not be started; crash recovery is unavailable: ${lastError}`,
    );
  }

  /** Stops crash detection and the Temporal worker. Idempotent. */
  public async shutdownTemporalWorker(): Promise<void> {
    const fnTag = `${this.className}#shutdownTemporalWorker()`;
    this.stopScheduler();
    const worker = this.temporalWorker;
    if (!worker) {
      return;
    }
    this.temporalWorker = undefined;
    try {
      await worker.shutdown();
      this.log.info(`${fnTag} Temporal worker shut down`);
    } catch (err) {
      this.log.warn(`${fnTag} Temporal worker shutdown failed: ${err}`);
    }
  }

  public pauseScheduler(): void {
    this.isSchedulerPaused = true;
  }

  public resumeScheduler(): void {
    this.isSchedulerPaused = false;
  }

  public stopScheduler(): void {
    this.crashScheduler?.cancel();
    this.crashScheduler = undefined;
  }

  /**
   * Rebuilds sessions from the local log after a (re)start. The latest
   * snapshot of each session wins; a session already in memory is never
   * overwritten. Every rebuilt session that had not concluded was
   * interrupted by a crash of this gateway and is marked for recovery.
   */
  public async recoverSessions(): Promise<void> {
    const fnTag = `${this.className}#recoverSessions()`;
    const { span, context: ctx } = this.monitorService.startSpan(fnTag);
    await context.with(ctx, async () => {
      try {
        const latestRows = await this.localRepository.readLogsNotProofs();
        let rebuilt = 0;
        for (const { sessionId } of latestRows) {
          if (this.sessions.has(sessionId)) {
            continue;
          }
          const sessionData = await this.latestSnapshot(sessionId);
          if (!sessionData) {
            this.log.warn(
              `${fnTag} no usable snapshot for session ${sessionId}; not rebuilt`,
            );
            continue;
          }
          this.sessions.set(
            sessionId,
            SATPSession.recreateSession(sessionData, this.monitorService),
          );
          this.reconstructed.add(sessionId);
          rebuilt++;
        }
        this.log.info(
          `${fnTag} rebuilt ${rebuilt} of ${latestRows.length} sessions from the local log`,
        );
      } catch (err) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
        span.recordException(err);
        throw err;
      } finally {
        span.end();
      }
    });
  }

  /**
   * The newest log row of a session that holds a SessionData snapshot. The
   * newest row overall is not always one: the `done` row of a ledger action
   * stores a proof.
   */
  private async latestSnapshot(
    sessionId: string,
  ): Promise<SessionData | undefined> {
    const rows = (
      await this.localRepository.fetchLogsFromSequence(sessionId, -1)
    )
      .filter((row) => isSnapshotLogType(row.type) && row.type !== "proof")
      .sort(
        (a, b) =>
          parseLogTimestampMs(b.timestamp) - parseLogTimestampMs(a.timestamp) ||
          // A conclusion logged in the same millisecond as the step before
          // it must win, or a finished session is rebuilt as unfinished.
          Number(b.type === TERMINAL_STATE_LOG_TYPE) -
            Number(a.type === TERMINAL_STATE_LOG_TYPE) ||
          b.sequenceNumber - a.sequenceNumber ||
          b.key.localeCompare(a.key),
      );
    for (const row of rows) {
      try {
        const sessionData = parseSessionSnapshot(row.data);
        if (
          sessionData.id === sessionId &&
          (sessionData.role === Type.CLIENT || sessionData.role === Type.SERVER)
        ) {
          return sessionData;
        }
      } catch {
        // Not a snapshot; try the next row.
      }
    }
    return undefined;
  }

  private initializeCrashDetection(): void {
    if (this.crashScheduler) {
      return;
    }
    this.crashScheduler = schedule.scheduleJob(
      this.options.healthCheckInterval || "*/2 * * * * *",
      () => {
        if (!this.isSchedulerPaused) {
          void this.checkSessions();
        }
      },
    );
  }

  /**
   * One detection pass over all sessions. Sessions are checked
   * independently, so one slow resolution does not delay the others. The
   * returned promise settles when every check started by this pass has
   * finished; the scheduler does not wait for it.
   */
  public async checkSessions(): Promise<void> {
    const started: Promise<void>[] = [];
    for (const session of [...this.sessions.values()]) {
      const sessionId = session.getSessionId();
      if (this.inFlight.has(sessionId) || this.isBackingOff(sessionId)) {
        continue;
      }
      started.push(this.checkAndResolveCrash(session));
    }
    await Promise.all(started);
  }

  /**
   * Classifies one session and, if needed, resolves it before returning.
   * Never rejects. A session has at most one check running: the entry is
   * registered before the first await, so concurrent callers share it.
   */
  public checkAndResolveCrash(session: SATPSession): Promise<void> {
    const sessionId = session.getSessionId();
    const running = this.inFlight.get(sessionId);
    if (running) {
      return running;
    }
    const run = this.classifyAndResolve(session)
      .catch((err: unknown) => {
        this.log.error(
          `${this.className} resolution failed for session ${sessionId}: ${err}`,
        );
        this.recordFailure(sessionId);
      })
      .finally(() => {
        this.inFlight.delete(sessionId);
      });
    this.inFlight.set(sessionId, run);
    return run;
  }

  private async classifyAndResolve(session: SATPSession): Promise<void> {
    const status = await this.classify(session);
    if (
      status === CrashStatus.IN_RECOVERY ||
      status === CrashStatus.IN_ROLLBACK
    ) {
      await this.resolve(session, status);
    }
  }

  private async classify(session: SATPSession): Promise<CrashStatus> {
    const sessionId = session.getSessionId();
    const sessionData = sessionDataView(session);
    if (!this.held.has(sessionId)) {
      if (await readSessionHold(this.localRepository, sessionId)) {
        this.held.add(sessionId);
      }
    }
    const lastLog = await this.localRepository.readLastestLog(sessionId);
    return classifySession({
      state: sessionData.state,
      held: this.held.has(sessionId),
      reconstructedAfterRestart: this.reconstructed.has(sessionId),
      awaitingExternalDecision:
        this.options.isAwaitingExternalDecision?.(sessionId) ?? false,
      lastLog: lastLog
        ? {
            operation: lastLog.operation,
            timestampMs: parseLogTimestampMs(lastLog.timestamp),
          }
        : undefined,
      nowMs: Date.now(),
      staleAfterMs: stalenessThresholdMs(sessionData, this.timings),
    });
  }

  /**
   * Recovery is tried up to the session's `maxRetries`. Only when every
   * attempt failed does the session roll back, and only from here: the
   * recovery workflow never rolls back on its own, so a retry cannot race a
   * rollback.
   */
  private async resolve(
    session: SATPSession,
    status: CrashStatus,
  ): Promise<void> {
    const fnTag = `${this.className}#resolve()`;
    const sessionId = session.getSessionId();
    const sessionData = sessionDataView(session);
    // RECOVERING keeps the forward handlers off the session meanwhile.
    this.setState(session, State.RECOVERING);

    if (status === CrashStatus.IN_RECOVERY) {
      const attempts = maxRecoveryAttempts(sessionData, this.timings);
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          await this.workflows.runRecovery(
            sessionId,
            recoveryStepTimeoutMs(sessionData, this.timings),
          );
          this.reconstructed.delete(sessionId);
          this.backoff.delete(sessionId);
          await this.monitorService.updateCounter(
            "crash_recovery_successes",
            1,
            { "satp.session_id": sessionId },
          );
          this.log.info(`${fnTag} session ${sessionId} recovered`);
          return;
        } catch (err) {
          this.log.warn(
            `${fnTag} recovery attempt ${attempt}/${attempts} failed for session ${sessionId}: ${err}`,
          );
          if (hasFailureType(err, RECOVERY_FAILURE_TYPE.PEER_ROLLED_BACK)) {
            // Asking again cannot change the answer.
            break;
          }
        }
      }
      await this.monitorService.updateCounter("crash_recovery_failures", 1, {
        "satp.session_id": sessionId,
      });
      this.log.warn(
        `${fnTag} recovery exhausted for session ${sessionId}; rolling back`,
      );
    }

    // A failed rollback workflow has held the session for an operator; the
    // error propagates so the caller backs off.
    await this.workflows.runRollback(
      sessionId,
      recoveryStepTimeoutMs(sessionData, this.timings),
    );
    this.reconstructed.delete(sessionId);
    this.backoff.delete(sessionId);
    this.log.info(`${fnTag} session ${sessionId} rolled back`);
  }

  private setState(session: SATPSession, state: State): void {
    if (session.hasClientSessionData()) {
      session.getClientSessionData().state = state;
    }
    if (session.hasServerSessionData()) {
      session.getServerSessionData().state = state;
    }
  }

  private isBackingOff(sessionId: string): boolean {
    const entry = this.backoff.get(sessionId);
    return entry !== undefined && Date.now() < entry.nextAttemptAt;
  }

  private recordFailure(sessionId: string): void {
    const failures = (this.backoff.get(sessionId)?.failures ?? 0) + 1;
    const delay = Math.min(
      BACKOFF_BASE_MS * 2 ** (failures - 1),
      BACKOFF_MAX_MS,
    );
    this.backoff.set(sessionId, {
      failures,
      nextAttemptAt: Date.now() + delay,
    });
  }
}
