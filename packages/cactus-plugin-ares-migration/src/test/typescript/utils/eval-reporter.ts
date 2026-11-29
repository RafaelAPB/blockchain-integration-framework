/*
 * Shared measurement plumbing for the Ares evaluation suites: env-variable
 * parsing, adapter call instrumentation (clock readings around the
 * asynchronous seam implementations), per-phase latency derived from the
 * run's typed events, the invariant guardrail in a twin run outside every
 * timed window, on-chain cost accounting from the simulated facades, judge
 * verification timing, burn-on-source and oracle post-conditions, the
 * statistics of a cell over its measured runs, and JSON report emission
 * under local/reports/eval/ at the root of the repository (defaultReportDir).
 *
 * Every clock reading is process.hrtime.bigint(): nanoseconds on a
 * monotonic clock, converted to milliseconds only when reported. Phases are
 * never inferred from the order of observer calls: the run stamps each of
 * its own typed phase events.
 *
 * A cell is measured by its runs after its warm-up runs, which are
 * discarded; several cells run through interleavedOrder, a seeded shuffle
 * of the measured runs of all the cells once their warm-up runs are over.
 * The statistics of a cell (median, interval of the median, coefficient of
 * variation, staging per call) come from eval-statistics.ts.
 *
 * Nothing here asserts; the eval suites assert against the returned
 * structures so the same driver can serve the demo transcripts later.
 */

import { mkdirSync, writeFileSync } from "fs";
import path from "path";

import {
  AresRunState,
  checkInvariants,
} from "../../../main/typescript/invariants";
import { judgeBlame, judgeVerifies } from "../../../main/typescript/judge";
import {
  ILedgerReader,
  ISourceLedgerAnchor,
  SourceDecommission,
} from "../../../main/typescript/ledger-reader";
import {
  ITargetLedger,
  CommitRecord,
} from "../../../main/typescript/target-ledger";
import { EscrowCommitRecord } from "../../../main/typescript/escrow-rules";
import {
  AresMigrationRun,
  AresRunOutcome,
  AresRunPhase,
} from "../../../main/typescript/run";
import { SimulatedBesuLedger } from "../../../main/typescript/ledgers/besu/simulated-besu-ledger";
import { BesuEscrowTarget } from "../../../main/typescript/ledgers/besu/BesuEscrowTarget";
import { SimulatedFabricLedger } from "../../../main/typescript/ledgers/fabric/simulated-fabric-ledger";
import { FabricEscrowTarget } from "../../../main/typescript/ledgers/fabric/FabricEscrowTarget";
import {
  BuiltEvalScenario,
  EvalDirection,
  EvalScenarioVariables,
  buildEvalScenario,
} from "../../../main/typescript/ledgers/eval-scenario";
import {
  OracleRoleRegrant,
  checkOracleLiveness,
  reestablishOracleRoles,
} from "../../../main/typescript/ledgers/oracle-scenario";
import {
  EvalSlot,
  FigureStatistics,
  interleavedOrder,
  medianOf,
  percentileOf,
  statisticsOf,
} from "./eval-statistics";

/** Monotonic clock reading in nanoseconds. */
export function hrtimeNs(): bigint {
  return process.hrtime.bigint();
}

/** Nanoseconds as fractional milliseconds. */
function nsToMs(nanoseconds: bigint): number {
  return Number(nanoseconds) / 1_000_000;
}

/**
 * Runs one awaited seam call and records its duration (also when it
 * rejects), so instrumentation never swallows a port failure. A call whose
 * duration matters on its own passes `durations` as well, and the call
 * appends to it.
 */
async function timedCall<T>(
  stats: CallStats,
  call: () => Promise<T>,
  durations?: number[],
): Promise<T> {
  const start = hrtimeNs();
  try {
    return await call();
  } finally {
    const elapsedMs = nsToMs(hrtimeNs() - start);
    record(stats, elapsedMs);
    durations?.push(elapsedMs);
  }
}

/** A synchronous function run exactly once, with its duration. */
function timed<T>(fn: () => T): {
  readonly result: T;
  readonly elapsedNs: bigint;
} {
  const start = hrtimeNs();
  const result = fn();
  return { result, elapsedNs: hrtimeNs() - start };
}

/** Aggregate statistics of one instrumented seam operation. */
export interface CallStats {
  count: number;
  totalMs: number;
  maxMs: number;
}

function newCallStats(): CallStats {
  return { count: 0, totalMs: 0, maxMs: 0 };
}

function record(stats: CallStats, elapsedMs: number): void {
  stats.count += 1;
  stats.totalMs += elapsedMs;
  stats.maxMs = Math.max(stats.maxMs, elapsedMs);
}

/** Wraps a target ledger, timing the escrow's entry points individually, and keeping the duration of every stage call on its own. */
export function instrumentTarget(target: ITargetLedger): {
  readonly target: ITargetLedger;
  readonly arm: CallStats;
  readonly stage: CallStats;
  readonly approve: CallStats;
  readonly commit: CallStats;
  /** The duration in milliseconds of every stage call, in the order of the calls. */
  readonly stageDurations: readonly number[];
} {
  const arm = newCallStats();
  const stage = newCallStats();
  const approve = newCallStats();
  const commit = newCallStats();
  const stageDurations: number[] = [];
  const wrapped: ITargetLedger = {
    ledgerId: target.ledgerId,
    arm: (memberId, cStar, dStar, leafCount, depth) =>
      timedCall(arm, () =>
        target.arm(memberId, cStar, dStar, leafCount, depth),
      ),
    stage: (cStar, dStar, transaction) =>
      timedCall(
        stage,
        () => target.stage(cStar, dStar, transaction),
        stageDurations,
      ),
    approve: (memberId, cStar, dStar) =>
      timedCall(approve, () => target.approve(memberId, cStar, dStar)),
    commit: (commitRecord) =>
      timedCall(commit, () => target.commit(commitRecord)),
    armedPair: () => target.armedPair(),
    arms: (cStar, dStar, leafCount, depth) =>
      target.arms(cStar, dStar, leafCount, depth),
    leafCount: () => target.leafCount(),
    depth: () => target.depth(),
    stagedCount: () => target.stagedCount(),
    isStaged: (leafIndex) => target.isStaged(leafIndex),
    fullyStaged: () => target.fullyStaged(),
    approvals: () => target.approvals(),
    commitRecord: () => target.commitRecord(),
    finalState: () => target.finalState(),
    stagedEntries: () => target.stagedEntries(),
    isArmed: () => target.isArmed(),
    isCommitted: () => target.isCommitted(),
    activationCount: () => target.activationCount(),
  };
  return { target: wrapped, arm, stage, approve, commit, stageDurations };
}

/** Wraps a ledger reader, timing extractView calls. */
export function instrumentReader(reader: ILedgerReader): {
  readonly reader: ILedgerReader;
  readonly extract: CallStats;
} {
  const extract = newCallStats();
  class TimedReader implements ILedgerReader {
    public get readerId(): string {
      return reader.readerId;
    }
    public get sourceLedgerId(): string {
      return reader.sourceLedgerId;
    }
    public extractView(
      cfg: Parameters<ILedgerReader["extractView"]>[0],
    ): ReturnType<ILedgerReader["extractView"]> {
      return timedCall(extract, () => reader.extractView(cfg));
    }
  }
  return { reader: new TimedReader(), extract };
}

/** Wraps a state anchor, timing its queries and its decommissioning. */
export function instrumentAnchor(anchor: ISourceLedgerAnchor): {
  readonly anchor: ISourceLedgerAnchor;
  readonly query: CallStats;
  readonly decommission: CallStats;
} {
  const query = newCallStats();
  const decommissionStats = newCallStats();
  const decommission = anchor.decommission;
  // An anchor that cannot decommission stays without the method once wrapped.
  const wrapped: ISourceLedgerAnchor = {
    ledgerId: anchor.ledgerId,
    committedStateRootsAt: (height) =>
      timedCall(query, () => anchor.committedStateRootsAt(height)),
    ...(decommission === undefined
      ? {}
      : {
          decommission: () =>
            timedCall(decommissionStats, () => decommission.call(anchor)),
        }),
  };
  return { anchor: wrapped, query, decommission: decommissionStats };
}

// ---- Environment variables ---------------------------------------------------

/** Parsed evaluation variables (env-parameterized). */
export interface EvalEnvVariables extends EvalScenarioVariables {
  /** RUNS: measured runs per cell; the report carries the statistics over them. */
  readonly runs: number;
  /** WARMUP: warm-up runs per cell, executed and discarded; 0 by default. */
  readonly warmups: number;
  /** SEED: the seed of the order in which the runs of several cells are executed. */
  readonly seed: number;
}

function intEnv(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new Error(
      `eval env: ${name} must be an integer >= ${minimum}, got ${raw}`,
    );
  }
  return parsed;
}

/** The seed of the execution order when the environment names none. */
export const DEFAULT_EVAL_SEED = 1;

/**
 * Reads KEYS / CONTRACTS / N / QUORUM / RUNS / WARMUP / SEED / CONFLICTS /
 * ABORT_AT from the environment. Defaults: KEYS=10, CONTRACTS=1, N=1,
 * QUORUM=1 (2 when N >= 3, the paper's worked example), RUNS=1, WARMUP=0,
 * SEED=1, and both stretch knobs OFF (flag-gated, off by default).
 */
export function readEvalEnvVars(direction: EvalDirection): EvalEnvVariables {
  const abortRaw = process.env.ABORT_AT;
  const abortAt =
    abortRaw === "agree" || abortRaw === "consolidation" ? abortRaw : undefined;
  const committeeSize = intEnv("N", 1, 1);
  return {
    direction,
    keys: intEnv("KEYS", 10, 1),
    contracts: intEnv("CONTRACTS", 1, 1),
    committeeSize,
    quorumSize: intEnv("QUORUM", committeeSize >= 3 ? 2 : 1, 1),
    runs: intEnv("RUNS", 1, 1),
    warmups: intEnv("WARMUP", 0, 0),
    seed: intEnv("SEED", DEFAULT_EVAL_SEED, 0),
    conflicts: intEnv("CONFLICTS", 0, 0),
    abortAt,
  };
}

// ---- Per-run measurement ----------------------------------------------------

export interface EvalRunResult {
  readonly runIndex: number;
  readonly status: "committed" | "aborted";
  readonly abort?: { readonly phase: string; readonly reason: string };
  /**
   * Per-phase latency in milliseconds. agree / extract / consolidate /
   * endorseCStar / endorseDStar / the migration span come from the run's
   * typed phase events; stage, approve and commit are the summed durations
   * of the instrumented port calls; approvalRound is the span from the last
   * checkpoint (the plan fully staged) to the last approval the run
   * collected; migrationOther is what remains of the migration span.
   */
  readonly phaseLatencyMs: {
    readonly agree: number;
    readonly extract: number;
    readonly consolidate: number;
    readonly endorseCStar: number;
    readonly endorseDStar: number;
    readonly stage: number;
    readonly approve: number;
    readonly approvalRound: number;
    readonly commit: number;
    readonly migrationOther: number;
    readonly total: number;
  };
  readonly seamCalls: {
    readonly readerExtract: CallStats;
    readonly anchorQuery: CallStats;
    readonly anchorDecommission: CallStats;
    readonly arm: CallStats;
  };
  readonly throughputs: {
    readonly keyCount: number;
    readonly stagedTxCount: number;
    readonly keysPerSecond: number;
    readonly stagedTxPerSecond: number;
  };
  /** Staging per call of the run: the duration of each stage call, in milliseconds. */
  readonly stageCall: {
    readonly count: number;
    readonly medianMs: number | null;
    readonly p95Ms: number | null;
    readonly maxMs: number | null;
  };
  readonly costs: {
    readonly targetTxCount: number;
    readonly targetWrittenBytes: number;
    readonly targetGasTotal: number | null;
    readonly targetGasByMethod: Readonly<Record<string, number>> | null;
    readonly sourceSeedTxCount: number;
  };
  readonly artifactSizes: {
    readonly viewJsonBytes: number;
    readonly perKeyProofBytesAvg: number;
    readonly perKeyProofBytesMax: number;
    readonly evidenceJsonBytes: number;
  };
  readonly judge: {
    /** judgeVerifies, timed once. */
    readonly verificationMs: number;
    /** judgeBlame, timed once. */
    readonly blameMs: number;
    readonly verdictClean: boolean;
    readonly blamedMembers: number;
  };
  readonly endorsementRounds: {
    readonly config: number;
    readonly decisions: number;
    readonly cStar: number;
    /** Signatures collected on the plan digest d* (E_d). */
    readonly dStar: number;
    /** Approvals the run collected on the escrow. */
    readonly approvals: number;
    readonly rejectedViews: number;
    readonly traceSignActions: number;
  };
  readonly postConditions: {
    readonly targetFinalStateEqualsScope: boolean;
    readonly activationCountIsOne: boolean;
    readonly sourceFrozenMigrated: boolean;
    /** The escrow executed the commit on the quorum of distinct approvals. */
    readonly escrowCommittedOnQuorum: boolean;
    /** The commit record the escrow holds is the one the writers submitted. */
    readonly escrowHoldsTheCommitRecord: boolean;
    /** Oracle liveness: sampled record ids serve the exact source payloads. */
    readonly oracleRecordsServeExactPayloads: boolean;
    /** Oracle liveness: every migrated nonce equals its source nonce. */
    readonly oracleNonceMatchesSource: boolean;
    /** ORACLE_ROLE re-granted to the identity-mapped operator at redeploy. */
    readonly oracleRolesReestablished: boolean;
  };
  readonly transcript: {
    readonly cfgDigest: string;
    readonly cStarDigest: string | null;
    readonly dStarDigest: string | null;
    readonly stagedCount: number;
    readonly commitTxId: string | null;
    readonly activationCount: number;
    /** The commit transaction the writers submitted. */
    readonly commitRecord: CommitRecord | null;
    /** The commit record the escrow holds: what it could verify (labels, approvers, count). */
    readonly escrowCommitRecord: EscrowCommitRecord | null;
    /** The members whose approvals the escrow recorded, in order. */
    readonly approvals: readonly string[];
    /** The run's own burn-on-source step (null when the source cannot). */
    readonly sourceDecommission: SourceDecommission | null;
    readonly oracleLiveness: {
      readonly sampledRecordsOk: number;
      readonly sampledRecordsTotal: number;
      readonly nonceChecksOk: number;
      readonly nonceChecksTotal: number;
    };
    readonly oracleRoleGrants: readonly OracleRoleRegrant[];
  };
}

/** A guardrail check applied to every transition of the twin run. */
export type EvalGuardrail = (state: AresRunState) => void;

/** Result of the guarded twin run of a cell. */
export interface EvalGuardrailResult {
  /** Outcome of the twin run (the same scenario as the timed runs). */
  readonly status: "committed" | "aborted";
  readonly abort?: { readonly phase: string; readonly reason: string };
  /** Transitions of the twin run that passed the guardrail. */
  readonly checkedTransitions: number;
}

export interface EvalCellOptions {
  /** Repeat the cell this many times (env RUNS); the report keeps the statistics over the measured runs. */
  readonly runs: number;
  /**
   * Warm-up runs per cell, executed before the measured ones and
   * discarded (env WARMUP; 0 by default). They warm the caches of the
   * process and of the node, so that the first measured run is not slower
   * for a reason that has nothing to do with the cell.
   */
  readonly warmups?: number;
  /**
   * The seed of the order in which the runs of several cells are executed
   * (env SEED; DEFAULT_EVAL_SEED by default): the warm-up runs first, then
   * the measured runs, each group shuffled.
   */
  readonly seed?: number;
  /**
   * The invariant guardrail. `true` (the default) runs one guarded twin run
   * per cell through checkInvariants; a function runs the twin through that
   * check instead; `false` runs no twin. The timed runs are never guarded.
   */
  readonly guardrail?: boolean | EvalGuardrail;
  /** Where to write the JSON report (default local/reports/eval of the repository). */
  readonly reportDir?: string;
  /** Whether to write the JSON report (default true). */
  readonly writeReport?: boolean;
}

/** The figures of a cell over its measured runs, by name: a phase, a throughput, a verifier, a cost. */
export type EvalFigures = Readonly<Record<string, FigureStatistics>>;

export interface EvalCellResult {
  readonly variables: EvalEnvVariables;
  /** The warm-up runs of the cell, executed and discarded. */
  readonly warmups: number;
  readonly runs: readonly EvalRunResult[];
  /**
   * The order in which the slots of the sweep ran: those of this cell and
   * of the cells it was run with. The index is that of a warm-up run or of
   * a measured run of its cell.
   */
  readonly order: readonly EvalSlot[];
  /** The runs the statistics rest on: the committed runs, or the aborted ones of a cell that is meant to abort. */
  readonly measuredRuns: number;
  /** The statistics of every figure of the cell over its measured runs. */
  readonly statistics: EvalFigures;
  readonly median: {
    readonly totalMs: number;
    readonly keysPerSecond: number;
    readonly stageMs: number;
    readonly commitMs: number;
    readonly judgeVerificationMs: number;
  };
  /** The guarded twin run of the cell, or null when the guardrail was off. */
  readonly guardrail: EvalGuardrailResult | null;
  readonly reportPath: string | null;
  readonly notes: readonly string[];
}

function committedOutcome(
  outcome: AresRunOutcome,
): Extract<AresRunOutcome, { status: "committed" }> | null {
  return outcome.status === "committed" ? outcome : null;
}

function byteLengthOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Executes one timed evaluation run and measures everything asked of it. */
async function measureOneRun(
  scenario: BuiltEvalScenario,
  runIndex: number,
): Promise<EvalRunResult> {
  const anchorTimed = instrumentAnchor(scenario.source.anchor);
  const targetTimed = instrumentTarget(scenario.target.target);
  const readerStats: CallStats[] = [];
  const members = scenario.members.map((member) => {
    const timedReader = instrumentReader(member.reader);
    readerStats.push(timedReader.extract);
    return { ...member, reader: timedReader.reader };
  });

  // Phase boundaries, stamped on the run's typed events: every
  // phase-started / phase-finished pair, and the aborted event that closes
  // an aborted run in place of the finish of the phase it died in. The
  // approval round is stamped on the checkpoint that stages the plan and on
  // the approvals that follow it. No invariant observer is wired here - the
  // guardrail runs in the twin.
  const startedAt = new Map<AresRunPhase, bigint>();
  const finishedAt = new Map<AresRunPhase, bigint>();
  let abortedAt: bigint | null = null;
  // Held in an object: a `let` that only a callback assigns would be
  // narrowed to its initial null where it is read below.
  const round: {
    checkpoint: bigint | null;
    approval: bigint | null;
  } = { checkpoint: null, approval: null };
  const run = new AresMigrationRun({
    config: scenario.config,
    members,
    pubKeyring: scenario.pubKeyring,
    sourceAnchor: anchorTimed.anchor,
    targetLedger: targetTimed.target,
    rounds: scenario.roundsPolicy,
    observer: (event) => {
      const now = hrtimeNs();
      switch (event.type) {
        case "phase-started":
          startedAt.set(event.phase, now);
          break;
        case "phase-finished":
          finishedAt.set(event.phase, now);
          break;
        case "checkpoint-recorded":
          round.checkpoint = now;
          break;
        case "member-approved":
          round.approval = now;
          break;
        case "aborted":
          abortedAt = now;
          break;
        default:
          break;
      }
    },
  });

  const facade = scenario.target.facade;
  // Cost baseline: transactions/bytes already on the target before the run.
  let targetTxBefore = 0;
  let targetBytesBefore = 0;
  if (
    facade.kind === "fabric" &&
    facade.fabric instanceof SimulatedFabricLedger
  ) {
    targetTxBefore = facade.fabric.simulatedCore.txCount;
    targetBytesBefore = facade.fabric.simulatedCore.writtenBytes;
  } else if (
    facade.kind === "besu" &&
    facade.besu instanceof SimulatedBesuLedger
  ) {
    targetTxBefore = facade.besu.simulatedCore.txCount;
    targetBytesBefore = facade.besu.simulatedCore.writtenBytes;
  }

  const startedNs = hrtimeNs();
  const outcome = await run.execute();
  const finishedNs = hrtimeNs();

  const committed = committedOutcome(outcome);
  const evidence = outcome.evidence;

  // Latency of one run phase: from its started event to its finished one. A
  // phase that aborted is never finished, so it runs to the aborted event
  // instead (time-to-abort); a phase the run never reached counts as 0.
  const phaseMs = (phase: AresRunPhase): number => {
    const from = startedAt.get(phase);
    const to = finishedAt.get(phase) ?? abortedAt ?? undefined;
    return from === undefined || to === undefined ? 0 : nsToMs(to - from);
  };
  const migrationMs = phaseMs("migration");
  // The approval round: from the checkpoint that stages the last layer (the
  // plan is on the escrow) to the last approval the run collected.
  const approvalRoundMs =
    round.checkpoint !== null && round.approval !== null
      ? nsToMs(round.approval - round.checkpoint)
      : 0;
  const migrationOther = Math.max(
    0,
    migrationMs -
      targetTimed.stage.totalMs -
      targetTimed.approve.totalMs -
      targetTimed.commit.totalMs,
  );

  // Judge: each verifier function runs exactly once, timed on its own.
  const verdict = timed(() => judgeVerifies(evidence, scenario.pubKeyring));
  const blame = timed(() => judgeBlame(evidence, scenario.pubKeyring));

  // Target-side on-chain cost: transactions/bytes/gas between the snapshots.
  let targetTxCount = 0;
  let targetWrittenBytes = 0;
  let targetGasTotal: number | null = null;
  let targetGasByMethod: Record<string, number> | null = null;
  if (
    facade.kind === "fabric" &&
    facade.fabric instanceof SimulatedFabricLedger
  ) {
    const core = facade.fabric.simulatedCore;
    targetTxCount = core.txCount - targetTxBefore;
    targetWrittenBytes = core.writtenBytes - targetBytesBefore;
  } else if (
    facade.kind === "besu" &&
    facade.besu instanceof SimulatedBesuLedger
  ) {
    const ledger = facade.besu;
    targetTxCount = ledger.simulatedCore.txCount - targetTxBefore;
    targetGasTotal = ledger.totalGasUsed;
    targetGasByMethod = { ...ledger.gasByMethod() };
  }

  // Artifact sizes: view JSON, per-key inclusion proofs, evidence bundle.
  const viewJsonBytes = evidence.acceptedViews.reduce(
    (sum, view) => sum + byteLengthOf(view),
    0,
  );
  const proofSizes = evidence.acceptedViews.flatMap((view) =>
    view.entries.map((entry) => byteLengthOf(entry.proof)),
  );
  const perKeyProofBytesAvg =
    proofSizes.length === 0
      ? 0
      : proofSizes.reduce((sum, size) => sum + size, 0) / proofSizes.length;
  const perKeyProofBytesMax =
    proofSizes.length === 0 ? 0 : Math.max(...proofSizes);
  const evidenceJsonBytes = byteLengthOf(evidence);

  // Burn-on-source and escrow post-conditions (committed runs only), read
  // off the escrow itself. The freeze is the run's own last step; the
  // harness only reads its result.
  let targetFinalStateEqualsScope = false;
  let activationCountIsOne = false;
  let sourceFrozenMigrated = false;
  let escrowCommittedOnQuorum = false;
  let escrowHoldsTheCommitRecord = false;
  let escrowApprovals: readonly string[] = [];
  let escrowCommitRecord: EscrowCommitRecord | null = null;
  if (committed !== null) {
    const finalState = await scenario.target.target.finalState();
    targetFinalStateEqualsScope =
      finalState !== null &&
      equalsState(finalState, scenario.expectedFinalState);
    activationCountIsOne =
      (await scenario.target.target.activationCount()) === 1;
    sourceFrozenMigrated = committed.sourceDecommission?.complete === true;
    escrowApprovals = await scenario.target.target.approvals();
    escrowCommittedOnQuorum =
      new Set(escrowApprovals).size >= scenario.config.endorsementQuorumSize;
    escrowCommitRecord = await scenario.target.target.commitRecord();
    const submitted = committed.evidence.commitRecord;
    escrowHoldsTheCommitRecord =
      escrowCommitRecord !== null &&
      submitted !== null &&
      escrowCommitRecord.cStar === submitted.cStar &&
      escrowCommitRecord.dStar === submitted.dStar;
  }

  // SATP-oracle post-conditions (the use case, alongside the burn-on-source
  // checks): liveness of the redeployed oracle - sampled record reads serve
  // the exact source payloads, the migrated nonce matches the source nonce -
  // and ORACLE_ROLE re-granted to the identity-mapped operator at redeploy.
  let oracleRecordsServeExactPayloads = false;
  let oracleNonceMatchesSource = false;
  let oracleRolesReestablished = false;
  let oracleLiveness = {
    sampledRecordsOk: 0,
    sampledRecordsTotal: 0,
    nonceChecksOk: 0,
    nonceChecksTotal: 0,
  };
  let oracleRoleGrants: readonly OracleRoleRegrant[] = [];
  if (committed !== null) {
    const liveness = await checkOracleLiveness(scenario);
    oracleRecordsServeExactPayloads = liveness.recordsServeExactPayloads;
    oracleNonceMatchesSource = liveness.nonceMatchesSource;
    oracleLiveness = {
      sampledRecordsOk: liveness.sampledRecords.filter((probe) => probe.ok)
        .length,
      sampledRecordsTotal: liveness.sampledRecords.length,
      nonceChecksOk: liveness.nonceProbes.filter((probe) => probe.ok).length,
      nonceChecksTotal: liveness.nonceProbes.length,
    };
    oracleRoleGrants = reestablishOracleRoles(scenario);
    oracleRolesReestablished =
      oracleRoleGrants.length === scenario.sourceDescriptor.contracts.kv.length;
  }

  const commitTarget = scenario.target.target;
  const commitTxId =
    commitTarget instanceof FabricEscrowTarget
      ? commitTarget.getLastCommitTxId()
      : commitTarget instanceof BesuEscrowTarget
        ? commitTarget.getLastCommitTxHash()
        : null;

  const totalMs = nsToMs(finishedNs - startedNs);
  const stagedCount = targetTimed.stage.count;
  const keyCount = scenario.config.scope.length;
  const extractAggregated: CallStats = readerStats.reduce(
    (acc, stats) => ({
      count: acc.count + stats.count,
      totalMs: acc.totalMs + stats.totalMs,
      maxMs: Math.max(acc.maxMs, stats.maxMs),
    }),
    newCallStats(),
  );

  return {
    runIndex,
    status: outcome.status,
    abort:
      outcome.status === "aborted"
        ? { phase: outcome.phase, reason: outcome.reason }
        : undefined,
    phaseLatencyMs: {
      agree: phaseMs("agreement"),
      extract: phaseMs("extraction"),
      consolidate: phaseMs("consolidation"),
      endorseCStar: phaseMs("c-star-endorsement"),
      endorseDStar: phaseMs("plan-endorsement"),
      stage: targetTimed.stage.totalMs,
      approve: targetTimed.approve.totalMs,
      approvalRound: approvalRoundMs,
      commit: targetTimed.commit.totalMs,
      migrationOther,
      total: totalMs,
    },
    seamCalls: {
      readerExtract: extractAggregated,
      anchorQuery: anchorTimed.query,
      anchorDecommission: anchorTimed.decommission,
      arm: targetTimed.arm,
    },
    throughputs: {
      keyCount,
      stagedTxCount: stagedCount,
      keysPerSecond: totalMs > 0 ? keyCount / (totalMs / 1_000) : 0,
      stagedTxPerSecond:
        targetTimed.stage.totalMs > 0
          ? stagedCount / (targetTimed.stage.totalMs / 1_000)
          : 0,
    },
    stageCall: {
      count: targetTimed.stageDurations.length,
      medianMs:
        targetTimed.stageDurations.length === 0
          ? null
          : medianOf(targetTimed.stageDurations),
      p95Ms: percentileOf(targetTimed.stageDurations, 0.95),
      maxMs:
        targetTimed.stageDurations.length === 0
          ? null
          : targetTimed.stage.maxMs,
    },
    costs: {
      targetTxCount,
      targetWrittenBytes,
      targetGasTotal,
      targetGasByMethod,
      sourceSeedTxCount: scenario.sourceSeedTxCount,
    },
    artifactSizes: {
      viewJsonBytes,
      perKeyProofBytesAvg,
      perKeyProofBytesMax,
      evidenceJsonBytes,
    },
    judge: {
      verificationMs: nsToMs(verdict.elapsedNs),
      blameMs: nsToMs(blame.elapsedNs),
      // Pure judgeVerifies result (predicates A/S/C/F hold). Blame is
      // reported separately: a Byzantine reader is correctly blamed for a
      // rejected view even though the run itself verifies.
      verdictClean: verdict.result,
      blamedMembers: blame.result.size,
    },
    endorsementRounds: {
      config: evidence.configEndorsements.length,
      decisions: evidence.decisions.length,
      cStar: evidence.cStarEndorsements.length,
      dStar: evidence.dStarEndorsements.length,
      approvals: escrowApprovals.length,
      rejectedViews: evidence.rejectedViews.length,
      traceSignActions: evidence.trace.filter((event) => event.act === "sign")
        .length,
    },
    postConditions: {
      targetFinalStateEqualsScope,
      activationCountIsOne,
      sourceFrozenMigrated,
      escrowCommittedOnQuorum,
      escrowHoldsTheCommitRecord,
      oracleRecordsServeExactPayloads,
      oracleNonceMatchesSource,
      oracleRolesReestablished,
    },
    transcript: {
      cfgDigest: evidence.cfgDigest,
      cStarDigest: evidence.cStarDigest,
      dStarDigest: evidence.dStarDigest,
      stagedCount,
      commitTxId,
      activationCount: await scenario.target.target.activationCount(),
      commitRecord: committed?.evidence.commitRecord ?? null,
      escrowCommitRecord,
      approvals: escrowApprovals,
      sourceDecommission: committed?.sourceDecommission ?? null,
      oracleLiveness,
      oracleRoleGrants,
    },
  };
}

/**
 * The guarded twin run of a cell: one complete, untimed run of the same
 * scenario whose every transition goes through the guardrail. The invariant
 * checks therefore never sit inside the timed window of a measured run.
 */
async function runGuardedTwin(
  vars: EvalEnvVariables,
  guardrail: EvalGuardrail,
): Promise<EvalGuardrailResult> {
  const scenario = await buildEvalScenario(vars);
  let checkedTransitions = 0;
  const run = new AresMigrationRun({
    config: scenario.config,
    members: scenario.members,
    pubKeyring: scenario.pubKeyring,
    sourceAnchor: scenario.source.anchor,
    targetLedger: scenario.target.target,
    rounds: scenario.roundsPolicy,
    invariantObserver: (state) => {
      checkedTransitions += 1;
      guardrail(state);
    },
  });
  const outcome = await run.execute();
  return {
    status: outcome.status,
    abort:
      outcome.status === "aborted"
        ? { phase: outcome.phase, reason: outcome.reason }
        : undefined,
    checkedTransitions,
  };
}

function equalsState(
  actual: ReadonlyMap<string, string>,
  expected: Readonly<Record<string, string>>,
): boolean {
  const expectedEntries = Object.entries(expected);
  if (actual.size !== expectedEntries.length) {
    return false;
  }
  for (const [key, value] of expectedEntries) {
    if (actual.get(key) !== value) {
      return false;
    }
  }
  return true;
}

/** The directory of the reports by default: local/reports/eval at the root of the repository, outside every source tree of it. */
export function defaultReportDir(): string {
  // src/test/typescript/utils -> six levels up is the root of the repository.
  return path.resolve(__dirname, "../../../../../../local/reports/eval");
}

/** Builds the report file name for one matrix cell. */
export function evalReportFileName(vars: EvalEnvVariables): string {
  const stretch = vars.conflicts > 0 ? `-D${vars.conflicts}` : "";
  const abort = vars.abortAt === undefined ? "" : `-abort-${vars.abortAt}`;
  return `${vars.direction}-K${vars.keys}-C${vars.contracts}-N${vars.committeeSize}-Q${vars.quorumSize}${stretch}${abort}.json`;
}

/** The status a cell is meant to end in: aborted when ABORT_AT is set, committed otherwise. */
function expectedStatusOf(vars: EvalEnvVariables): "committed" | "aborted" {
  return vars.abortAt === undefined ? "committed" : "aborted";
}

/**
 * The figures of one cell: for every measured run of the cell, one value
 * per figure. A cost the ledgers of the cell do not report (gas, on
 * Fabric) is a figure of no run.
 */
function figuresOf(
  runs: readonly EvalRunResult[],
  measured: readonly EvalRunResult[],
): Record<string, readonly number[]> {
  const values = (figure: (run: EvalRunResult) => number): number[] =>
    measured.map(figure);
  const figures: Record<string, readonly number[]> = {
    agreeMs: values((run) => run.phaseLatencyMs.agree),
    extractMs: values((run) => run.phaseLatencyMs.extract),
    consolidateMs: values((run) => run.phaseLatencyMs.consolidate),
    endorseCStarMs: values((run) => run.phaseLatencyMs.endorseCStar),
    endorseDStarMs: values((run) => run.phaseLatencyMs.endorseDStar),
    stageMs: values((run) => run.phaseLatencyMs.stage),
    approveMs: values((run) => run.phaseLatencyMs.approve),
    approvalRoundMs: values((run) => run.phaseLatencyMs.approvalRound),
    commitMs: values((run) => run.phaseLatencyMs.commit),
    migrationOtherMs: values((run) => run.phaseLatencyMs.migrationOther),
    totalMs: values((run) => run.phaseLatencyMs.total),
    keysPerSecond: values((run) => run.throughputs.keysPerSecond),
    stagedTxPerSecond: values((run) => run.throughputs.stagedTxPerSecond),
    judgeVerificationMs: values((run) => run.judge.verificationMs),
    judgeBlameMs: values((run) => run.judge.blameMs),
  };
  // Staging per call and gas: over the runs that have them.
  const stagedRuns = measured.filter((run) => run.stageCall.count > 0);
  if (stagedRuns.length > 0) {
    figures.stageCallMedianMs = stagedRuns.map(
      (run) => run.stageCall.medianMs ?? 0,
    );
    figures.stageCallP95Ms = stagedRuns.map((run) => run.stageCall.p95Ms ?? 0);
  }
  const gas = measured.map((run) => run.costs.targetGasTotal);
  if (gas.every((value): value is number => value !== null)) {
    figures.targetGasTotal = gas;
  }
  return figures;
}

/**
 * Drives several cells of one sweep: the warm-up runs of every cell run
 * first and are discarded, then every measured run of every cell runs
 * once, in an order shuffled under the seed, so that a drift of the
 * machine does not align with a cell. A slot builds a fresh scenario (a
 * completed migration burns its source), executes it in-process, times
 * it, and checks it on its post-conditions; the guardrail runs once per
 * cell, in a twin outside every timed run. Each cell gets its report,
 * local/reports/eval/<direction>-<vars>.json, which carries the order of
 * the whole sweep. The results come back in the order of the cells.
 */
export async function runEvalCells(
  cells: readonly EvalEnvVariables[],
  options: EvalCellOptions,
): Promise<EvalCellResult[]> {
  if (cells.length === 0) {
    throw new Error("runEvalCells: a sweep has at least one cell");
  }
  const names = cells.map(evalReportFileName);
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate !== undefined) {
    throw new Error(
      `runEvalCells: two cells would write the same report (${duplicate})`,
    );
  }
  const runsPerCell = options.runs;
  const warmups = options.warmups ?? 0;
  const seed = options.seed ?? DEFAULT_EVAL_SEED;
  if (!Number.isInteger(runsPerCell) || runsPerCell < 1) {
    throw new Error(`runEvalCells: runs must be an integer >= 1`);
  }
  if (!Number.isInteger(warmups) || warmups < 0) {
    throw new Error(`runEvalCells: warmups must be an integer >= 0`);
  }

  const order = interleavedOrder(cells.length, runsPerCell, warmups, seed);
  const measuredByCell: EvalRunResult[][] = cells.map(() => []);
  for (const slot of order) {
    const vars = cells[slot.cell] as EvalEnvVariables;
    const outcome = await measureOneRun(
      await buildEvalScenario(vars),
      slot.index,
    );
    if (!slot.warmup) {
      (measuredByCell[slot.cell] as EvalRunResult[]).push(outcome);
    }
  }
  // The runs of a cell are reported by their index; the order in which they
  // ran is the sweep's, and is reported with them.
  for (const measured of measuredByCell) {
    measured.sort((a, b) => a.runIndex - b.runIndex);
  }

  const guardrailOption = options.guardrail ?? true;
  const reportDir = options.reportDir ?? defaultReportDir();
  const results: EvalCellResult[] = [];
  for (const [index, vars] of cells.entries()) {
    const runs = measuredByCell[index] as EvalRunResult[];
    const guardrail =
      guardrailOption === false
        ? null
        : await runGuardedTwin(
            vars,
            guardrailOption === true ? checkInvariants : guardrailOption,
          );

    // The statistics rest on the runs that ended as the cell is meant to
    // end: a committed run in a cell meant to abort, or the reverse, is a
    // failure of the cell, and the suite that reads the report asserts it.
    const expected = expectedStatusOf(vars);
    const measuredRuns = runs.filter((run) => run.status === expected);
    const statistics: EvalFigures = Object.fromEntries(
      Object.entries(figuresOf(runs, measuredRuns)).map(([figure, values]) => [
        figure,
        statisticsOf(values),
      ]),
    );
    const median = {
      totalMs: statistics.totalMs?.median ?? 0,
      keysPerSecond: statistics.keysPerSecond?.median ?? 0,
      stageMs: statistics.stageMs?.median ?? 0,
      commitMs: statistics.commitMs?.median ?? 0,
      judgeVerificationMs: statistics.judgeVerificationMs?.median ?? 0,
    };

    const notes: string[] = [
      "ledgers: in-process simulated facades over the documented connector wire shapes (real-ledger runs are the CI follow-up)",
      "committee: in-process assembly of endorsements (documented deviation from the multi-process consortium)",
      "use case: SATP oracle migration - content-addressed records + nonce migrate; ORACLE_ROLE re-grant at redeploy is simulated (TODO-MVP)",
      "timing: process.hrtime.bigint(); phases come from the run's typed events; the invariant guardrail runs in one twin run per cell, outside the timed runs",
      `statistics: ${measuredRuns.length} measured runs after ${warmups} warm-up runs; the median of every figure, its 95% interval by order statistics and its coefficient of variation; staging per call with its median and its 95th percentile`,
      `order: the warm-up runs of the sweep ran first and the measured runs after them, each group shuffled under seed ${seed}, so that the runs of a cell did not follow one another`,
    ];
    if (vars.conflicts > 0) {
      notes.push(
        `CONFLICTS=${vars.conflicts}: fabricated views are expected to be REJECTED at acceptance (Invariant 2); ` +
          `per-conflict decision latency needs a dual-visibility source (follow-up); ` +
          `requires N >= 2 so an honest quorum remains alongside the Byzantine reader`,
      );
    }
    if (vars.abortAt !== undefined) {
      notes.push(
        `ABORT_AT=${vars.abortAt}: the run is expected to abort; timing measures time-to-abort`,
      );
    }

    const reportPath =
      options.writeReport === false
        ? null
        : path.join(reportDir, evalReportFileName(vars));
    if (reportPath !== null) {
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(
        reportPath,
        JSON.stringify(
          {
            meta: {
              generatedAt: new Date().toISOString(),
              useCase: "satp-oracle",
              variables: vars,
              runs: runsPerCell,
              warmups,
              seed,
              order,
              guardrail: guardrail !== null,
            },
            runs,
            measuredRuns: measuredRuns.length,
            statistics,
            median,
            guardrail,
            notes,
          },
          null,
          2,
        ),
      );
    }
    results.push({
      variables: vars,
      warmups,
      runs,
      order,
      measuredRuns: measuredRuns.length,
      statistics,
      median,
      guardrail,
      reportPath,
      notes,
    });
  }
  return results;
}

/** Drives one cell: runEvalCells with that cell alone, in the order of its slots. */
export async function runEvalCell(
  vars: EvalEnvVariables,
  options: EvalCellOptions,
): Promise<EvalCellResult> {
  const [cell] = await runEvalCells([vars], options);
  /* c8 ignore next 3: one cell in, one result out. */
  if (cell === undefined) {
    throw new Error("runEvalCell: no result for the cell");
  }
  return cell;
}
