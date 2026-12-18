/*
 * Shared measurement plumbing for the Ares evaluation suites: env-variable
 * parsing, adapter call instrumentation (clock readings around the
 * asynchronous seam implementations), per-phase latency derived from the
 * run's typed events, the invariant guardrail in a twin run outside every
 * timed window, on-chain cost accounting from the simulated facades and from
 * the receipts of a local EVM node, judge verification timing, burn-on-source
 * and oracle post-conditions, the post-conditions of each level of migration
 * granularity (the claims of the users at packed digest, made and logged
 * here after the run), the single-operator baseline of a cell on a node
 * (eval-baseline.ts), the statistics of a cell over its measured runs, and
 * JSON report emission under local/reports/eval/ at the root of the
 * repository (defaultReportDir).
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
 * A cell of the exit experiment runs with a fault of the catalogue
 * (eval-faults.ts), named in its variables (`fault`). Every run of such a
 * cell is built with the fault before anything times it, and says under
 * `fault` what it showed of it: whether it ended as the catalogue
 * prescribes, how long the run took to see the fault and to reach its
 * outcome, what the run and the members at fault spent, and whether its
 * exit was clean. The statistics of the cell rest on the runs that ended as
 * prescribed, and its guarded twin runs with the same fault. Nothing here
 * decides what a fault prescribes: that is the catalogue's, read through
 * its functions.
 *
 * Nothing here asserts; the eval suites assert against the returned
 * structures so the same driver can serve the demo transcripts later.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import {
  AresConfig,
  configuredGranularityOf,
  digestConfig,
  endorsementQuorumOf,
  MigrationGranularity,
  proofFormatOf,
} from "../../../../main/typescript/protocol/ares-cfg";
import { policyForKey } from "../../../../main/typescript/protocol/application-domain";
import {
  AresRunState,
  checkInvariants,
} from "../../../../main/typescript/evidence/invariants";
import {
  EvidenceBundle,
  isBundleVerified,
  isFullyVerified,
  judgeReport,
  JudgeReport,
} from "../../../../main/typescript/evidence/judge";
import {
  collectAuditContext,
  IAuditObservation,
} from "../../../../main/typescript/evidence/audit-context";
import {
  ILedgerReader,
  ISourceLedgerAnchor,
  SourceDecommission,
} from "../../../../main/typescript/views/ledger-reader";
import {
  buildPlanWithDigest,
  claimEntry as claimPlanEntry,
  targetKeyOf,
} from "../../../../main/typescript/migration/plan";
import { StagedPlanTransaction } from "../../../../main/typescript/migration/plan-digest";
import {
  EscrowDisciplineError,
  ITargetLedger,
  CommitRecord,
  EscrowReceipt,
  escrowLabelOf,
} from "../../../../main/typescript/migration/target-ledger";
import {
  OperationLog,
  AresOperation,
} from "../../../../main/typescript/evidence/operation-log";
import {
  EscrowCommitRecord,
  EscrowGranularity,
} from "../../../../main/typescript/migration/escrow-rules";
import {
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  AresRunOutcome,
  AresRunPhase,
  AresRunSubphase,
} from "../../../../main/typescript/protocol/run";
import { SimulatedBesuLedger } from "../../../../main/typescript/ledgers/besu/simulated-besu-ledger";
import { BesuEscrowTarget } from "../../../../main/typescript/ledgers/besu/BesuEscrowTarget";
import { SimulatedFabricLedger } from "../../../../main/typescript/ledgers/fabric/simulated-fabric-ledger";
import { FabricEscrowTarget } from "../../../../main/typescript/ledgers/fabric/FabricEscrowTarget";
import {
  LedgerFacadeHandle,
  NodeLedgerFacade,
} from "../../../../main/typescript/ledgers/adapter-registry";
import { JsonRpcTargetLedger } from "../../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import {
  BuiltEvalScenario,
  EvalAsset,
  EvalDirection,
  EvalScenarioVariables,
  buildEvalScenario,
  evalMemberIdsOf,
} from "../scenarios/eval-scenario";
export { buildEvalScenario };
import {
  finalStateAfterTheRun,
  nodeGasOf,
  nodeTargetCostsOf,
} from "../scenarios/eval-node-scenario";
import {
  OracleRoleRegrant,
  checkOracleLiveness,
  reestablishOracleRoles,
} from "../../../../main/typescript/ledgers/oracle-scenario";
import {
  DEFAULT_TOKEN_HOLDERS,
  checkTokenLiveness,
} from "../../../../main/typescript/ledgers/token-scenario";
import {
  EvalSlot,
  FigureStatistics,
  MEDIAN_INTERVAL_LEVEL,
  interleavedOrder,
  medianOf,
  percentileOf,
  statisticsOf,
} from "./eval-statistics";
import { EvalBaselineResult, measureNodeBaseline } from "./eval-baseline";
import {
  BlockLedgerSession,
  EVAL_LEDGER_PAIRS,
  EvalLedgerPair,
  RunLedgerInstanceRefs,
  isEvalLedgerPair,
  pairDisplayLabel,
  pairMetersTargetGas,
  startBlockLedgers,
} from "./eval-block-ledgers";
import {
  BuiltRealEvalScenario,
  buildEvalRealScenario,
} from "../scenarios/eval-real-scenario";
import {
  EvalCellResultWithTimings,
  EvalRunTiming,
  loadNotesOf,
  RunLoad,
  SweepJournal,
  SweepSlot,
  writeManifest,
} from "./eval-manifest";
import { appendRegistry } from "./eval-registry";
import {
  MultiprocessCommittee,
  MultiprocessRunMetrics,
} from "./multiprocess-runner";
import { currentPeakRssBytes } from "../eval-campaign/hardware";
// The catalogue, and nothing that leads back to ./experiments: that module
// takes the default factory of the reporter as it loads, and a path back
// to it from here left the factory of the campaign undefined at run time.
import {
  BuiltEvalFault,
  DetectionMarker,
  EvalFaultRegime,
  agreementMembersUnder,
  buildEvalFault,
  evalFaultAbortIsAsPrescribed,
  evalFaultBlameGap,
  evalFaultLimit,
  evalFaultPreset,
  resolveEvalFault,
  withEvalFault,
} from "./eval-faults";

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

/**
 * A call of the escrow as it starts, for what reads the fault of a run: the
 * calls made in the name of a member, and the calls that stage the plan.
 */
export interface EscrowCallStarted {
  readonly method: "prepare" | "approve" | "storeBatch";
  /**
   * The member the call is in the name of; null for a staging call, which
   * is the writer's and no member's.
   */
  readonly member: string | null;
  /** The index of the first leaf of the plan the call stages; null for a call that stages nothing. */
  readonly leaf: number | null;
  /** How many leaves the call stages; 0 for a call that stages nothing. */
  readonly leafCount: number;
}

/** The entry points a member calls in its own name. */
type MemberEntryPoint = "prepare" | "approve";

/**
 * A receipt the escrow handed over, with the member whose call of its entry
 * point was in flight when it did: the transaction is that member's call's.
 * Null when no call of the entry point was in flight, as for a transaction
 * a ledger sends without waiting for its receipt and reports at a later
 * call.
 */
export interface EscrowReceiptOfACall {
  readonly receipt: EscrowReceipt;
  readonly member: string | null;
}

/**
 * Wraps a target ledger, timing the escrow's entry points individually, and
 * keeping the duration of every staging call on its own: a stage holds one
 * entry at packed, a stageBatch several at digest and packed digest. A
 * stageBatch call is a staging call like a stage call: `stage` counts and
 * times both, and `stageBatch` tells the calls of stageBatch apart.
 *
 * `onCall`, when given, hears of each call that prepares, approves or
 * stages as it starts. The receipts the escrow hands over are kept, each
 * with the member whose call was in flight when it did; an escrow that
 * hands over none (no `onReceipt`) is said so by `receipts`.
 */
export function instrumentTarget(
  target: ITargetLedger,
  onCall?: (call: EscrowCallStarted) => void,
): {
  readonly target: ITargetLedger;
  readonly prepare: CallStats;
  /** The staging calls: stage and stageBatch alike. */
  readonly stage: CallStats;
  /** The calls of stageBatch among the staging calls: every one at digest and packed digest, none at packed. */
  readonly stageBatch: CallStats;
  readonly approve: CallStats;
  readonly commit: CallStats;
  /** The claims of the users at packed digest; no call under another granularity. */
  readonly claim: CallStats;
  /** The duration in milliseconds of every staging call, in the order of the calls. */
  readonly stageDurations: readonly number[];
  /**
   * The receipts the escrow handed over, in the order it did; null when the
   * escrow hands none over.
   */
  readonly receipts: readonly EscrowReceiptOfACall[] | null;
} {
  const prepare = newCallStats();
  const stage = newCallStats();
  const stageBatch = newCallStats();
  const approve = newCallStats();
  const commit = newCallStats();
  const claim = newCallStats();
  const stageDurations: number[] = [];
  const onReceipt = target.onReceipt;
  // A receipt is the transaction of the call of its entry point that is in
  // flight when the escrow hands it over. The run awaits a call that
  // prepares or approves to its end, one at a time, and every ledger here
  // hands the receipt over before that call returns, a refused one too.
  const caller: Partial<Record<MemberEntryPoint, string>> = {};
  const handedOver: EscrowReceiptOfACall[] = [];
  if (onReceipt !== undefined) {
    onReceipt.call(target, (receipt: EscrowReceipt) => {
      const member =
        receipt.entryPoint === "prepare" || receipt.entryPoint === "approve"
          ? caller[receipt.entryPoint] ?? null
          : null;
      handedOver.push({ receipt, member });
    });
  }
  const staging = (leaf: number, leafCount: number): void => {
    onCall?.({ method: "storeBatch", member: null, leaf, leafCount });
  };
  const inTheNameOf = (
    entryPoint: MemberEntryPoint,
    member: string,
    stats: CallStats,
    call: () => Promise<void>,
  ): Promise<void> => {
    onCall?.({ method: entryPoint, member, leaf: null, leafCount: 0 });
    caller[entryPoint] = member;
    const flight = timedCall(stats, call);
    const over = (): void => {
      caller[entryPoint] = undefined;
    };
    void flight.then(over, over);
    return flight;
  };
  const wrapped: ITargetLedger = {
    ledgerId: target.ledgerId,
    deployMigrator: target.deployMigrator?.bind(target),
    inspectMigrator: () => target.inspectMigrator(),
    readControllerActions: target.readControllerActions?.bind(target),
    readControllerCommit: target.readControllerCommit?.bind(target),
    prepare: (memberId, cStar, dStar, leafCount, depth) =>
      inTheNameOf("prepare", memberId, prepare, () =>
        target.prepare(memberId, cStar, dStar, leafCount, depth),
      ),
    storeBatch: (cStar, dStar, batch, callerId) => {
      staging(batch.firstIndex, batch.blockSize);
      return timedCall(stageBatch, () =>
        timedCall(
          stage,
          () => target.storeBatch(cStar, dStar, batch, callerId),
          stageDurations,
        ),
      );
    },
    ...(target.targetLimits && {
      targetLimits: target.targetLimits.bind(target),
    }),
    ...(target.isStagedBatch && {
      isStagedBatch: target.isStagedBatch.bind(target),
    }),
    ...(target.settledFinalState && {
      settledFinalState: target.settledFinalState.bind(target),
    }),
    ...(target.finalGet && { finalGet: target.finalGet.bind(target) }),
    ...(target.finalHas && { finalHas: target.finalHas.bind(target) }),
    ...(target.finalVerify && { finalVerify: target.finalVerify.bind(target) }),
    ...(target.globalTimeoutHeight && {
      globalTimeoutHeight: target.globalTimeoutHeight.bind(target),
    }),
    claim: (cStar, dStar, transaction) =>
      timedCall(claim, () => target.claim(cStar, dStar, transaction)),
    approve: (memberId, cStar, dStar) =>
      inTheNameOf("approve", memberId, approve, () =>
        target.approve(memberId, cStar, dStar),
      ),
    commit: (commitRecord) =>
      timedCall(commit, () => target.commit(commitRecord)),
    preparedPair: () => target.preparedPair(),
    preparers: (cStar, dStar, leafCount, depth) =>
      target.preparers(cStar, dStar, leafCount, depth),
    leafCount: () => target.leafCount(),
    depth: () => target.depth(),
    stagedCount: () => target.stagedCount(),
    isStaged: (leafIndex) => target.isStaged(leafIndex),
    migrationGranularity: () => target.migrationGranularity(),
    claimedCount: () => target.claimedCount(),
    isClaimed: (leafIndex) => target.isClaimed(leafIndex),
    fullyStaged: () => target.fullyStaged(),
    approvals: () => target.approvals(),
    commitRecord: () => target.commitRecord(),
    finalState: () => target.finalState(),
    stagedEntries: () => target.stagedEntries(),
    isPrepared: () => target.isPrepared(),
    isCommitted: () => target.isCommitted(),
    activationCount: () => target.activationCount(),
    // A ledger that reports the receipts of what it sends keeps reporting
    // them through the wrapper: the operation log of a run receives them.
    ...(onReceipt === undefined
      ? {}
      : {
          onReceipt: (listener: (receipt: EscrowReceipt) => void) =>
            onReceipt.call(target, listener),
        }),
  };
  return {
    target: wrapped,
    prepare,
    stage,
    stageBatch,
    approve,
    commit,
    claim,
    stageDurations,
    receipts: onReceipt === undefined ? null : handedOver,
  };
}

/**
 * Wraps a ledger reader, timing extractView calls. `onCall`, when given,
 * hears of each call as it starts and as it is answered: what tells when
 * the view of a member arrived, and when a reader was asked and never
 * answered. A call that fails is never heard as answered: it brought no
 * view.
 */
export function instrumentReader(
  reader: ILedgerReader,
  onCall?: (happened: "started" | "answered") => void,
): {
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
      deadline?: number,
    ): ReturnType<ILedgerReader["extractView"]> {
      onCall?.("started");
      const view = timedCall(extract, () => reader.extractView(cfg, deadline));
      if (onCall !== undefined) {
        void view.then(
          () => onCall("answered"),
          () => undefined,
        );
      }
      return view;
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
    canonicalStateRootAt: anchor.canonicalStateRootAt?.bind(anchor),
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

/** The real-ledger migration pairs of the evaluation campaign. */
export type EvalLedger = EvalLedgerPair;
export { EVAL_LEDGER_PAIRS };

/**
 * The ledger pair a cell runs on, as its report names it: the pair its
 * variables name, or inferred from `direction` (`evm-fabric` / `fabric-evm`)
 * when omitted by single-cell callers.
 */
export function evalLedgerOf(vars: EvalEnvVariables): EvalLedger {
  if (vars.ledger !== undefined) {
    if (!isEvalLedgerPair(vars.ledger)) {
      throw new Error(
        `the ledger "${String(vars.ledger)}" is not a valid ledger pair (${EVAL_LEDGER_PAIRS.join(", ")})`,
      );
    }
    return vars.ledger;
  }
  return vars.direction === "fabric-to-besu" ? "fabric-evm" : "evm-fabric";
}

/**
 * The fault a cell runs with: a fault of the catalogue (eval-faults.ts) by
 * its name, on the last members of the committee, under a bounded wait in
 * seconds where the wait takes a hand in the fault. FAULT, FAULTY_MEMBERS
 * and WAIT_S name the three. The exit table (eval-csv.ts) reads it off the
 * variables of the report, under `fault`, in this shape.
 */
export interface EvalCellFault {
  /**
   * The name of the fault in the catalogue: the id of the fault for its
   * first form, and the id with the name of the form for the others, as
   * `withheld-signature/on-d-star` (FAULT).
   */
  readonly id: string;
  /**
   * How many members are at fault, the last ones of the committee
   * (FAULTY_MEMBERS): one at least, up to the bound of its fault preset.
   */
  readonly faultyMembers: number;
  /**
   * The bounded wait of the run, in seconds (WAIT_S): the budget of a call
   * to a ledger port and of a round. Left out, the run takes the default
   * budget of a call of a run, ten minutes. It is kept as it is given: the
   * run gets it in milliseconds (`fault.waitMs`).
   */
  readonly waitSeconds?: number;
}

/** Parsed evaluation variables (env-parameterized). */
export interface EvalEnvVariables extends EvalScenarioVariables {
  /**
   * LEDGER: the ledgers the cell runs on. The simulated facades when it
   * names none; `node`, a local EVM node. The default factory of a cell
   * builds the scenario of either (`defaultScenarioFactory`).
   */
  readonly ledger?: EvalLedger;
  /**
   * The fault every run of the cell is built with; absent from a cell that
   * runs without one. A cell runs one fault: a fault is refused beside the
   * two stretch knobs, CONFLICTS and ABORT_AT, which inject one each.
   */
  readonly fault?: EvalCellFault;
  /** RUNS: measured runs per cell; the report carries the statistics over them. */
  readonly runs: number;
  /** WARMUP: warm-up runs per cell, executed and discarded; 0 by default. */
  readonly warmups: number;
  /** CONFIDENCE: target confidence level in (0, 1); 0.95 when omitted. */
  readonly confidenceLevel?: number;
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

function confidenceEnv(): number | undefined {
  const raw = process.env.CONFIDENCE;
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
    throw new Error(`eval env: CONFIDENCE must lie in (0, 1), got ${raw}`);
  }
  return parsed;
}

/** The seed of the execution order when the environment names none. */
export const DEFAULT_EVAL_SEED = 1;

/** The asset of the source as the environment names it (ASSET); the oracle when it names none. */
function assetEnv(): EvalAsset {
  const raw = process.env.ASSET;
  if (raw === undefined || raw.trim() === "") {
    return "oracle";
  }
  if (raw === "oracle" || raw === "token") {
    return raw;
  }
  throw new Error(`eval env: ASSET must be oracle or token, got ${raw}`);
}

/**
 * The level of migration granularity as the environment names it
 * (GRANULARITY): nothing, and so the default level, when it names none;
 * packed, digest or packed-digest, the levels an escrow stores. Anything
 * else is refused: full included, since no escrow stores the history of a
 * key and no plan replays it.
 */
function granularityEnv(): EscrowGranularity | undefined {
  const raw = process.env.GRANULARITY;
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  if (raw === "packed" || raw === "digest" || raw === "packed-digest") {
    return raw;
  }
  throw new Error(
    `eval env: GRANULARITY must be packed, digest or packed-digest, got ${raw}`,
  );
}

/**
 * The ledger pair of a cell as the environment names it (`LEDGER`):
 * `evm-evm`, `evm-fabric`, `fabric-evm` or `fabric-fabric`.
 */
function ledgerEnv(): EvalLedger | undefined {
  const raw = process.env.LEDGER;
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  if (isEvalLedgerPair(raw)) {
    return raw;
  }
  throw new Error(
    `eval env: LEDGER must be ${EVAL_LEDGER_PAIRS.join(", ")}, got ${raw}`,
  );
}

/**
 * The name of the cell the variables of a fault name, without the fault:
 * the cell the fault is added to. A refusal of FAULT, FAULTY_MEMBERS or
 * WAIT_S names it, as a report would have been named without the fault.
 */
function cellBeforeTheFault(vars: EvalScenarioVariables): string {
  return evalReportFileName({
    ...vars,
    runs: 1,
    warmups: 0,
    seed: DEFAULT_EVAL_SEED,
  }).replace(/\.json$/, "");
}

/**
 * The fault of a cell as the environment names it (FAULT, with
 * FAULTY_MEMBERS and WAIT_S); undefined when FAULT names none. Every
 * refusal names the variable at fault and the cell.
 *
 * FAULTY_MEMBERS is read only with FAULT: members at fault belong to a
 * fault. WAIT_S without FAULT is refused, since it would bound the run of a
 * cell that has no fault for the wait to take a hand in. A fault beside
 * CONFLICTS or ABORT_AT is refused: each of the three injects a fault of
 * its own, and a cell runs one.
 */
function faultEnv(cell: EvalScenarioVariables): EvalCellFault | undefined {
  const name = cellBeforeTheFault(cell);
  const raw = process.env.FAULT;
  if (raw === undefined || raw.trim() === "") {
    const waitRaw = process.env.WAIT_S;
    if (waitRaw !== undefined && waitRaw.trim() !== "") {
      throw new Error(
        `eval env: WAIT_S bounds the wait of a fault, and FAULT names none, for the cell ${name}: set FAULT, or leave WAIT_S out`,
      );
    }
    return undefined;
  }
  const ref = raw.trim();
  if (cell.conflicts > 0 || cell.abortAt !== undefined) {
    const other =
      cell.abortAt !== undefined
        ? `ABORT_AT=${cell.abortAt}`
        : `CONFLICTS=${cell.conflicts}`;
    throw new Error(
      `eval env: FAULT cannot be set with ${other}, for the cell ${name}: a cell runs one fault, and ${other} injects one of its own`,
    );
  }
  try {
    resolveEvalFault(ref);
  } catch (error) {
    throw new Error(
      `eval env: FAULT must name a fault of the catalogue, for the cell ${name}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const waitSeconds = waitEnv(name);
  return {
    id: ref,
    faultyMembers: faultyMembersEnv(
      name,
      ref,
      cell.committeeSize,
      cell.quorumSize,
    ),
    ...(waitSeconds === undefined ? {} : { waitSeconds }),
  };
}

/**
 * FAULTY_MEMBERS: how many members are at fault, one by default; an integer
 * of one at least, within the limit of the preset, the default included.
 */
function faultyMembersEnv(
  name: string,
  ref: string,
  n: number,
  quorum: number,
): number {
  const raw = process.env.FAULTY_MEMBERS?.trim() || "1";
  // The value must be a whole number in decimal: a fraction is no count of members.
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `eval env: FAULTY_MEMBERS must be an integer >= 1, for the cell ${name}: got ${raw}`,
    );
  }
  const limit = evalFaultLimit(ref, n, quorum);
  if (parsed > limit) {
    const bound =
      limit === n - quorum
        ? "the number of members the committee of the cell tolerates at fault"
        : "the limit for the c* omission";
    throw new Error(
      `eval env: FAULTY_MEMBERS must be at most ${limit}, ${bound}, for the cell ${name}: got ${parsed}`,
    );
  }
  return parsed;
}

/**
 * WAIT_S: the bounded wait of the run in seconds, a number over zero;
 * undefined when it names none. A refusal names the variable and the cell.
 */
function waitEnv(name: string): number | undefined {
  const raw = process.env.WAIT_S;
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `eval env: WAIT_S must be a number of seconds over zero, for the cell ${name}: got ${raw}`,
    );
  }
  return parsed;
}

/**
 * Reads KEYS / CONTRACTS / N / QUORUM / RUNS / WARMUP / SEED / CONFLICTS /
 * ABORT_AT / ASSET / HOLDERS / GRANULARITY / LEDGER / FAULT / FAULTY_MEMBERS
 * / WAIT_S from the environment.
 * Defaults: KEYS=10 (0 for the token, whose balances KEYS does not count),
 * CONTRACTS=1, N=1, QUORUM=ceil((2N + 1) / 3),
 * RUNS=1, WARMUP=0, SEED=1, ASSET=oracle, HOLDERS=10, GRANULARITY=packed
 * (the variable left out, and `migrationGranularity` with it),
 * LEDGER=simulated (left out too, and `ledger` with it), both stretch
 * knobs OFF (flag-gated, off by default), no fault (and `fault` with it),
 * and FAULTY_MEMBERS=1 and no WAIT_S under a fault (the run then takes the
 * default budget of a call).
 */
export function readEvalEnvVars(direction: EvalDirection): EvalEnvVariables {
  const abortRaw = process.env.ABORT_AT;
  const abortAt =
    abortRaw === "agree" || abortRaw === "consolidation" ? abortRaw : undefined;
  const committeeSize = intEnv("N", 1, 1);
  const asset = assetEnv();
  const granularity = granularityEnv();
  const ledger = ledgerEnv();
  const confidenceLevel = confidenceEnv();
  const cell: EvalEnvVariables = {
    direction,
    asset,
    // KEYS counts the records of the oracle; the token has none to count.
    keys: intEnv("KEYS", asset === "token" ? 0 : 10, asset === "token" ? 0 : 1),
    contracts: intEnv("CONTRACTS", 1, 1),
    // HOLDERS counts for the token only; the oracle ignores it.
    ...(asset === "token" && {
      holdersPerContract: intEnv("HOLDERS", DEFAULT_TOKEN_HOLDERS, 1),
    }),
    committeeSize,
    quorumSize: intEnv("QUORUM", endorsementQuorumOf(committeeSize), 1),
    runs: intEnv("RUNS", 1, 1),
    warmups: intEnv("WARMUP", 0, 0),
    ...(confidenceLevel === undefined ? {} : { confidenceLevel }),
    seed: intEnv("SEED", DEFAULT_EVAL_SEED, 0),
    conflicts: intEnv("CONFLICTS", 0, 0),
    abortAt,
    // GRANULARITY names the level of the cell; left out, the cell runs at
    // the default level and its report keeps the name it always had.
    ...(granularity === undefined ? {} : { migrationGranularity: granularity }),
    // LEDGER names the ledgers of the cell; left out, the cell runs on the
    // simulated facades, as it always did.
    ...(ledger === undefined ? {} : { ledger }),
  };
  const fault = faultEnv(cell);
  return fault === undefined ? cell : { ...cell, fault };
}

/**
 * How long the writer of the fault `delayed-transaction` delays the
 * transaction it stages when a cell names no other delay
 * (`EvalCellOptions.delayMs`): ten seconds. The delay is one value whatever
 * the wait, so that the wait is what decides the outcome: the evaluation
 * sweeps the waits of 1, 5, 15 and 60 seconds, and a run gives the
 * transaction up under the first two and commits under the other two. On a
 * committee of one member at fault, which runs at five seconds, the delay
 * is twice the wait, as the catalogue takes it when none is given.
 */
export const EVAL_DELAYED_TRANSACTION_MS = 10_000;

// ---- Per-run measurement ----------------------------------------------------

/**
 * What a run of a cell with a fault showed of the fault, read by the
 * reporter as the run ran. The times are read from the arrival of the fault
 * at the run, which the reporter sees at the ports of the run: the exit
 * table (eval-csv.ts) reads the detection another way, from the first line
 * the run logged to the first that marks the fault.
 */
export interface EvalRunFault {
  /** The name of the fault in the catalogue, as the variables of the cell name it. */
  readonly id: string;
  /** How many members are at fault: the last ones of the committee. */
  readonly faultyMembers: number;
  /** Absent in older reports, whose faults all ran in the first regime. */
  readonly regime?: EvalFaultRegime;
  /** The bounded wait of the run, in milliseconds: the budget of a call to a ledger port and of a round. */
  readonly waitMs: number;
  /** How the run ended; an abort says why under `abort`. */
  readonly outcome: "committed" | "aborted";
  /**
   * Whether the outcome is what the catalogue prescribes for the fault on
   * the committee, as its built fault states it for the scenario: committed
   * or aborted. True of either outcome for the fault the bounded wait
   * decides (a transaction the writer delays), which the run commits under
   * and aborts past. The same reading the exit table makes of the status of
   * the run.
   */
  readonly asPrescribed: boolean;
  /**
   * Whether the round reached a silent member before its budget expired.
   * Undefined under faults other than a silent reader, prepare or approval.
   */
  readonly silentMemberCalled?: boolean;
  /**
   * How long the run took to see the fault, in milliseconds: from the
   * arrival of the fault at the run to the first reaction of the run that
   * marks it, an event or a line of its operation log, whichever came
   * first. The line of the call that never answered, or that reports what
   * the escrow refused, comes before the abort that follows it; a cell that
   * keeps no log dates its fault the same, its run being given one that
   * keeps nothing. Null when the fault left no mark in the run: a
   * transaction the writer delayed leaves none when the run commits under
   * it, and a fault the run never reached leaves none either.
   *
   * When the fault arrives, by what it is: when the reader of a member at
   * fault answered, or when the reader of the last member answered for a
   * view the run is given beside theirs; when the call that never answers
   * started, and when the round a member was left out of began; when the
   * staging call of the transaction the writer stages off the plan, or
   * answers for late, started, and when the migration began for one it
   * leaves out, which no call ever stages.
   */
  readonly detectionMs: number | null;
  /**
   * How long the run took to its outcome from the arrival of the fault, in
   * milliseconds; null when nothing of the fault arrived before the run was
   * over. The time of the whole run is `phaseLatencyMs.total`, which the
   * exit table reads.
   */
  readonly exitMs: number | null;
  /** The transactions the run sent to the escrow, a reverted one and one that landed after the run included (`costs.targetTxCount`). */
  readonly txCount: number;
  /** The gas of those transactions; null where the target meters none (`costs.targetGasTotal`). */
  readonly gasTotal: number | null;
  /**
   * The transactions the run sent to the escrow in the name of the members
   * at fault: the receipts the escrow handed over while a call of theirs
   * was in flight. `prepare` and `approve` are the entry points a member
   * calls in its own name; the staging is the writer's, and the commit the
   * run's. Null where the escrow hands over no receipt, a ledger of this
   * package none of.
   */
  readonly faultyMemberTxCount: number | null;
  /** The gas of the transactions sent in the name of the members at fault; null where the target meters none, or hands over a receipt of theirs without its gas. */
  readonly faultyMemberGasTotal: number | null;
  /**
   * Whether the run left the escrow as an outcome of its kind must leave
   * it: a committed run holds the post-conditions of its level
   * (`postConditionsOfLevelHold`), and an aborted run activated nothing and
   * committed nothing. Read after every write the fault delayed has landed.
   * The two readings the exit table makes of a run.
   */
  readonly integrityPreserved: boolean;
  /** The members the verifier names, by name and in order. */
  readonly blame: readonly string[];
  /**
   * Whether the verifier named exactly the members the catalogue says it
   * must name for the fault, and nobody else: the members at fault for a
   * fault that leaves signed evidence, nobody for one that leaves something
   * undone. Read through the catalogue (`evalFaultBlameGap`), as its
   * deviations are.
   */
  readonly blameExact: boolean;
  /**
   * Whether the exit of the run is clean: it ended as prescribed, by the
   * exit the catalogue prescribes (an abort with its reason, naming the
   * members it must name), left the escrow as its outcome must leave it
   * (`integrityPreserved`), showed the mark of its fault when the run must
   * show it (a delay the run commits under is not seen), and left nothing
   * of itself pending once it was over. A write the fault delayed that
   * could not be made, or whose receipt could not be read, fails the
   * measurement of the run instead: nothing then says what the run cost.
   * The blame is not part of it; it is `blameExact`, as the two are apart
   * in the exit table. A run whose exit is clean and whose blame is exact
   * holds the post-conditions of a fault cell.
   */
  readonly cleanExit: boolean;
}

export interface EvalRunResult {
  readonly runIndex: number;
  readonly status: "committed" | "aborted";
  readonly configuration: ReturnType<typeof evalConfigurationOf>;
  readonly vetted: boolean;
  /** Signed challenges actually appended, including those on an aborted run. */
  readonly challengeCount: number;
  readonly abort?: { readonly phase: string; readonly reason: string };
  /**
   * Per-phase latency in milliseconds. agree / extract / consolidate /
   * endorseCStar / endorseDStar / the migration span come from the run's
   * typed phase events; stage, approve and commit are the summed durations
   * of the instrumented port calls; approvalRound is the span from the last
   * checkpoint (the plan fully staged) to the last approval the run
   * collected. This last diagnostic overlaps verification/approve; do
   * not stack it. Extraction excludes closure; consolidate excludes
   * viewCheck; migrationOther excludes prepare, staging, member
   * verification, approvals and commit.
   */
  readonly phaseLatencyMs: {
    readonly agree: number;
    readonly extract: number;
    readonly closure: number;
    readonly viewCheck: number;
    readonly consolidate: number;
    readonly endorseCStar: number;
    readonly endorseDStar: number;
    readonly prepare: number;
    readonly stage: number;
    readonly verification: number;
    readonly approve: number;
    readonly approvalRound: number;
    readonly commit: number;
    readonly decommission: number;
    readonly migrationOther: number;
    readonly postMigration: number;
    readonly total: number;
  };
  /**
   * The operations logged under the name of the run, by kind: its lines in
   * the operation log of the cell, beside its report. At packed digest the
   * claims the driver made after the run are among them, as calls and as
   * transactions: each is one `escrow-call` line, under the name of the run
   * after its last own line, and the `escrow-receipt` line of its
   * transaction just before it, since the escrow hands the receipt of every
   * transaction it takes to the log of the run that registered with it,
   * the claims included.
   */
  readonly operations: Readonly<Record<string, number>>;
  readonly seamCalls: {
    readonly readerExtract: CallStats;
    readonly anchorQuery: CallStats;
    readonly anchorDecommission: CallStats;
    readonly prepare: CallStats;
  };
  readonly throughputs: {
    /**
     * The entries of the scope: what the plan of the run holds, one
     * transaction each. The oracle's records and one nonce per contract;
     * the balances of the holders of each token.
     */
    readonly keyCount: number;
    /**
     * The entries staged: the leaves of the plan the escrow holds after the
     * run, with an entry at packed and digest and with a bit at packed
     * digest. Whatever the level, a committed run stages one entry per
     * entry of the scope; what the level changes is the number of calls it
     * takes, which `stageCall` counts: one stage per entry at packed, one
     * stageBatch per block of entries at digest and packed digest.
     */
    readonly stagedTxCount: number;
    /** The entries of the scope per second of the run. */
    readonly keysPerSecond: number;
    /** The entries staged per second of the staging calls of the run. */
    readonly stagedTxPerSecond: number;
  };
  /**
   * Staging per call of the run: the duration in milliseconds of every
   * staging call, a stage at packed and a stageBatch at digest and packed
   * digest alike.
   */
  readonly stageCall: {
    /** The staging calls of the run. */
    readonly count: number;
    /**
     * The calls of stageBatch among them: every one at digest and packed
     * digest, where a call stages a block of entries; none at packed, where
     * a call stages one entry.
     */
    readonly stageBatchCount: number;
    readonly medianMs: number | null;
    readonly p95Ms: number | null;
    readonly maxMs: number | null;
  };
  /**
   * What the run sent to the escrow of the target, and what it cost there.
   * The claims of the users at packed digest are apart (`claims`).
   */
  readonly costs: {
    /** The transactions the run sent to the escrow: one per call of an entry point, a reverted one included. */
    readonly targetTxCount: number;
    /**
     * What the run wrote to the target, in bytes. On a node: the bytes of
     * the calldata of the transactions it sent to the escrow, the four
     * bytes of each selector included, as the node holds them. On the
     * simulated ledgers: the bytes the facade of the target counts as
     * written, over the calls of the run.
     */
    readonly targetWrittenBytes: number;
    /** The gas the transactions used; null where the target meters none. */
    readonly targetGasTotal: number | null;
    /** Agreement CREATE only; not included in targetGasTotal (entry points). */
    readonly deploymentGas: number | null;
    readonly deploymentTxHash: string | null;
    /** That gas by entry point of the escrow; null where the target meters none. */
    readonly targetGasByMethod: Readonly<Record<string, number>> | null;
    readonly sourceSeedTxCount: number;
  };
  readonly artifactSizes: {
    readonly authenticatedLogBytes: number;
    readonly viewJsonBytes: number;
    readonly perKeyProofBytesAvg: number;
    readonly perKeyProofBytesMax: number;
    readonly evidenceJsonBytes: number;
  };
  readonly judge: {
    /** One complete judgeReport evaluation and its strict verdict projection. */
    readonly verificationMs: number;
    /** Extracting the blame set from that report, not a second replay. */
    readonly blameMs: number;
    readonly blameTiming: "report-projection";
    readonly verdictClean: boolean;
    readonly bundleConsistent: boolean;
    readonly checks: JudgeReport["checks"];
    readonly auditCoverage: "complete" | "partial" | "unavailable";
    readonly deploymentIdentity: IAuditObservation["deploymentIdentity"];
    readonly commitPair: IAuditObservation["commitPair"];
    readonly controllerActions: IAuditObservation["controllerActions"];
    readonly commitObservation: IAuditObservation["commitObservation"];
    readonly targetStateAt: IAuditObservation["targetStateAt"];
    readonly targetStateRead: IAuditObservation["targetStateRead"];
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
  /**
   * What a committed run left behind, read off the escrow and the source
   * after the run. Each one is measured as it stands at every level of
   * migration granularity, so the ones of another level are false there by
   * the semantics of the level; `postConditionsOfLevelHold` sums up the ones
   * the level of the cell is held to.
   */
  readonly postConditions: {
    /**
     * The final state of the escrow equals the scope of the migration, key
     * for key and value for value. The post-condition of packed; of packed
     * digest too, read once the driver claimed every entry for its users
     * (`claims`). False at digest, where the escrow holds the digest of each
     * value and no value.
     */
    readonly targetFinalStateEqualsScope: boolean;
    /**
     * digest. The final state of the escrow holds what stageBatch stores at
     * digest, for every entry of the plan and for nothing else: the key of
     * the entry and the hash of its leaf, the digest of the entry, as a
     * 0x-prefixed bytes32. The expected state is built from the plan of the
     * run, rebuilt from its consolidated view and its configuration. False
     * at the other levels, where the escrow holds values.
     */
    readonly targetFinalStateEqualsPlanDigests: boolean;
    /**
     * packed digest. After the run, before any claim, the final state of the
     * escrow held no value at all: stageBatch stored one bit per entry, and
     * the commit delivers nothing until a user claims. False at the other
     * levels, where the commit delivers every entry.
     */
    readonly targetHoldsNoValueBeforeClaims: boolean;
    readonly activationCountIsOne: boolean;
    readonly sourceFrozenMigrated: boolean;
    /** The escrow executed the commit on the quorum of distinct approvals. */
    readonly escrowCommittedOnQuorum: boolean;
    /** The commit record the escrow holds is the one the writers submitted. */
    readonly escrowHoldsTheCommitRecord: boolean;
    /**
     * Oracle liveness: sampled record ids serve the exact source payloads.
     * At packed, and at packed digest once its users claimed the entries;
     * false at digest, where the escrow holds no payload to serve.
     */
    readonly oracleRecordsServeExactPayloads: boolean;
    /**
     * Oracle liveness: every migrated nonce equals its source nonce. At
     * packed, and at packed digest once its users claimed the entries; false
     * at digest.
     */
    readonly oracleNonceMatchesSource: boolean;
    /** ORACLE_ROLE re-granted to the identity-mapped operator at redeploy. */
    readonly oracleRolesReestablished: boolean;
    /**
     * Token liveness: sampled balances on the target serve the balances of
     * the source (ASSET=token). At packed, and at packed digest once its
     * users claimed the entries; false at digest.
     */
    readonly tokenBalancesServeSource: boolean;
  };
  /**
   * Whether the post-conditions of the level of the cell hold, and only
   * those: at packed and at packed digest the final state equals the scope
   * and the asset serves what it served on the source; at digest the final
   * state equals the digests of the plan, and no payload is asked of it; at
   * packed digest the escrow held no value before the claims. At every
   * level the escrow was activated once, committed on the quorum of its
   * approvals, and holds the record of the commit, and the source is frozen.
   * False for an aborted run, which holds none of them.
   */
  readonly postConditionsOfLevelHold: boolean;
  /**
   * The claims of the users at packed digest, which the driver makes after a
   * committed run, outside the timed window of the run: one per transaction
   * of the plan, with the transaction and its proof, under the labels the
   * run prepared the escrow with. No claim is made under another level. Each
   * claim is logged like a call of the run (`operations`). The costs in
   * `costs` are taken before the claims: the gas of the claims is here, on
   * its own.
   */
  readonly claims: {
    /** The claims made, one per transaction of the plan; 0 under another level. */
    readonly count: number;
    /** The claims the escrow refused; 0 when it took every one. */
    readonly refused: number;
    /** The summed duration of the claims, in milliseconds; 0 under another level. */
    readonly totalMs: number;
    /** The gas the claims used; null where the target meters no gas, and under another level. */
    readonly gasTotal: number | null;
  };
  /**
   * The single-operator baseline of the run, on a cell on a local node only
   * (eval-baseline.ts): after a measured run that committed, outside its
   * timed window and after its claims, the driver read the state of the
   * source at the cut-off height through the node, without views or proofs,
   * and wrote it to a plain store deployed for that, one transaction per
   * key. Null on the simulated ledgers, for a run that aborted, and after a
   * warm-up run, whose result is discarded and whose baseline nobody reads.
   */
  readonly baseline: EvalBaselineResult | null;
  readonly transcript: {
    readonly cfgDigest: string;
    readonly cStarDigest: string | null;
    readonly dStarDigest: string | null;
    /**
     * The entries the escrow holds staged after the run, with an entry or
     * with a bit: the plan entire after a commit. `stagedTxCount`, in
     * `throughputs`, is the same number.
     */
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
    /** The token checks of the run (ASSET=token): the sampled balances that served the balance of the source. */
    readonly tokenLiveness: {
      readonly sampledBalancesOk: number;
      readonly sampledBalancesTotal: number;
    };
  };
  /** What the run showed of the fault of its cell; null for a cell without one. */
  readonly fault: EvalRunFault | null;
  /**
   * The load of the machine around the run, read by the sweep that ran it
   * and never inside what the run measures: absent in the result of a run
   * measured outside a sweep of the reporter (measureOneRun), and present
   * in every run of a report.
   */
  readonly load?: RunLoad;
  /** Peak resident set size (bytes) observed at the end of the run. */
  readonly peakRssBytes?: number;
  /** Sub-timings of `verifyView` and per-member `extractView` (Part B, item 6). */
  readonly viewCheckTimings?: {
    readonly mandatoryViewCheckMs: number;
    readonly furtherViewCheckMs: number;
    readonly memberExtractMinMs: number | null;
    readonly memberExtractMedianMs: number | null;
    readonly memberExtractMaxMs: number | null;
  };
  /** Multi-process IPC + child-CPU telemetry when `memberExecutionMode === "multiprocess"`. */
  readonly multiprocess?: MultiprocessRunMetrics | null;
}

/** The load averages of the machine: 1, 5 and 15 minutes, as the system reports them. */
function machineLoad(): readonly [number, number, number] {
  const [one = 0, five = 0, fifteen = 0] = os.loadavg();
  return [one, five, fifteen];
}

/**
 * The 1-minute load at or above which a measured run that began under it is
 * noted, when the caller names none: the number of logical processors of
 * the machine. A machine that has as much work waiting as it has processors
 * is a machine a run shares with other work.
 */
export function defaultMaxLoad(): number {
  return os.cpus().length;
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

/**
 * What the report holds of a guardrail that did not run because the caller
 * turned it off: no twin run, and no invariant check, for the cell. It says
 * whose choice that was, so that a report without a twin is never mistaken
 * for one whose twin failed.
 */
export interface EvalGuardrailSkipped {
  readonly skipped: true;
  /** Who turned the guardrail off, and what was left undone. */
  readonly reason: string;
}

/** What the report says of a guardrail the caller turned off. */
export const GUARDRAIL_SKIPPED_BY_CALLER: EvalGuardrailSkipped = Object.freeze({
  skipped: true,
  reason:
    "the caller turned the guardrail off (guardrail: false): no twin run checked the invariants of this cell",
});

/** What became of the guarded twin run of a cell: its result, or the statement that the caller turned it off. */
export type EvalGuardrailOutcome = EvalGuardrailResult | EvalGuardrailSkipped;

/**
 * Builds the scenario of a run from the variables of its cell: both ledgers
 * seeded, the escrow deployed and the committee assembled. A run needs a
 * scenario of its own, a completed migration having burned its source.
 * A scenario that holds something outside the process, a node its factory
 * started, releases it through `dispose`, which the driver awaits once the
 * scenario is no longer used.
 */
export type EvalScenarioFactory = (
  variables: EvalEnvVariables,
) => BuiltEvalScenario | Promise<BuiltEvalScenario>;

/**
 * The scenario of a cell by default. On the simulated facades, or, for a
 * cell whose variables name the local node (`LEDGER=node`), on a node the
 * factory starts for that scenario alone and hands back with it, for the
 * driver to stop once the scenario is no longer used
 * (eval-node-factory.ts). The node needs anvil and the compiled contracts;
 * without either the cell fails before a node is started, on a message that
 * names what is missing. A ledger the reporter knows nothing of is refused
 * with a clear error: without it such a cell would run on the simulated
 * facades without a word.
 *
 * The escrow of the target is deployed for the agreement record the run
 * will have: under a fault on the configuration, without the members at
 * fault, which it leaves outside the record (`agreementMembersUnder`). A
 * factory of its own deploys the escrow the same way, or the builder of the
 * fault refuses the scenario.
 */
export const defaultScenarioFactory: EvalScenarioFactory = (variables) => {
  const agreementMembers = agreementMembersUnder(
    variables.committeeSize,
    variables.fault,
  );
  return buildEvalRealScenario(variables, {
    pair: evalLedgerOf(variables),
    ...(agreementMembers === undefined ? {} : { agreementMembers }),
  });
};

/** Fast in-memory scenario factory for unit-style reporter/fault tests. */
export const simulatedScenarioFactory: EvalScenarioFactory = (variables) => {
  const agreementMembers = agreementMembersUnder(
    variables.committeeSize,
    variables.fault,
  );
  return buildEvalScenario(
    variables,
    agreementMembers === undefined ? undefined : { agreementMembers },
  );
};

/** Optional pre-opened block ledger sessions keyed by cell report stem, for probe->sweep reuse. */
export interface EvalCellOptionsLedgerSessions {
  readonly blockSessions?: ReadonlyMap<string, BlockLedgerSession>;
}

export interface EvalCellOptions {
  /** Repeat the cell this many times (env RUNS); the report keeps the statistics over the measured runs. */
  readonly runs: number;
  /** Warm-up runs per cell, executed before the measured ones and discarded. */
  readonly warmups?: number;
  /** Target confidence level in (0, 1) for intervals (default 0.95). */
  readonly confidenceLevel?: number;
  /**
   * The seed of the order in which the runs of several cells are executed
   * (env SEED; DEFAULT_EVAL_SEED by default): the warm-up runs first, then
   * the measured runs, each group shuffled.
   */
  readonly seed?: number;
  /**
   * The invariant guardrail. `true` (the default) runs one guarded twin run
   * per cell through checkInvariants; a function runs the twin through that
   * check instead; `false` runs no twin, and the report says that the caller
   * turned the guardrail off (`guardrail` and `notes` of the cell). The
   * timed runs are never guarded.
   */
  readonly guardrail?: boolean | EvalGuardrail;
  /**
   * Builds the scenario of every run of the cell and of its twin run from
   * the variables of the cell. The default, `defaultScenarioFactory`,
   * builds the scenario on the simulated facades, or on a local node for a
   * cell whose variables name that ledger (`LEDGER=node`), a fresh node per
   * scenario; a scenario's `dispose` is awaited once it is no longer used,
   * whether its run ended well or not.
   */
  readonly scenarioFactory?: EvalScenarioFactory;
  /** Where to write the JSON report (default local/reports/eval of the repository). */
  readonly reportDir?: string;
  /** Whether to write the JSON report (default true). */
  readonly writeReport?: boolean;
  /**
   * How long the writer of the fault `delayed-transaction` delays the
   * transaction it stages, in milliseconds: a number over zero, which the
   * builder of the fault refuses any other. EVAL_DELAYED_TRANSACTION_MS, the
   * delay of the campaign, when left out. The measured runs of the cell and
   * its twin are built with it; the wait it is read against is the one the
   * cell names (`fault.waitSeconds`). The suites give a short one.
   */
  readonly delayMs?: number;
  /**
   * The journal of the sweep. Given, every run is persisted as it ends,
   * a run that ended in an invocation before is not run again, and the
   * sweep hands itself back (SweepSuspendedError) when the journal says the
   * next slot may not be taken: nothing is written, and the caller that
   * keeps the budget resumes the sweep with the same journal. Left out, a
   * sweep runs whole, as it always did.
   */
  readonly journal?: SweepJournal;
  /**
   * The 1-minute load average at or above which a measured run that began
   * under it is noted: a line in the log, a note in the notes of the cell
   * and one in the notes of its manifest. The number of logical processors
   * of the machine (defaultMaxLoad) when left out. No run is skipped and
   * none is measured again for its load.
   */
  readonly maxLoad?: number;
  /** Receives a line as the sweep goes: a measured run that began under the threshold of the load. */
  readonly log?: (line: string) => void;
  /** Pre-opened block ledger sessions keyed by cell stem (`evalCellName`). */
  readonly blockSessions?: ReadonlyMap<string, BlockLedgerSession>;
}

/**
 * The error a sweep hands itself back with: the slot it stopped before,
 * by its index in the order of the sweep, and how many slots the sweep has.
 * Nothing of the sweep was written; what ended is in its journal.
 */
export class SweepSuspendedError extends Error {
  /** The slot the sweep stopped before: the first one that may not be taken. */
  readonly atSlot: number;
  /** The slots of the sweep: the warm-up runs, the measured runs and the twin of every cell. */
  readonly slotsTotal: number;

  constructor(atSlot: number, slotsTotal: number) {
    super(
      `the sweep is suspended before its slot ${String(atSlot + 1)} of ${String(slotsTotal)}: the runs that ended are in its journal, and the sweep resumes after them`,
    );
    this.name = "SweepSuspendedError";
    this.atSlot = atSlot;
    this.slotsTotal = slotsTotal;
  }
}

/**
 * The figures of a cell over its measured runs, by name: a phase, a
 * throughput, a verifier, staging per call, a cost, at packed digest the
 * claims of the users, and on a local node the baseline of the single
 * operator.
 */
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
  /**
   * The runs the statistics rest on: the committed runs, or the aborted
   * ones of a cell that is meant to abort; for a cell with a fault, the
   * runs that ended as the catalogue prescribes for it, which are all of
   * them when the wait decides (`fault.asPrescribed` of each run).
   */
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
  /**
   * The guarded twin run of the cell, or, when the caller turned the
   * guardrail off, the statement that it was skipped and by whom.
   */
  readonly guardrail: EvalGuardrailOutcome;
  readonly reportPath: string | null;
  /** The file of the operations of the cell's runs, beside its report; null without a report. */
  readonly operationLog: string | null;
  readonly notes: readonly string[];
}

/** The outcome of a committed run: what its post-conditions and the claims at packed digest are read from. */
type CommittedOutcome = Extract<AresRunOutcome, { status: "committed" }>;

function committedOutcome(outcome: AresRunOutcome): CommittedOutcome | null {
  return outcome.status === "committed" ? outcome : null;
}

/**
 * Single-pass, zero-allocation UTF-8 byte counter matching
 * `Buffer.byteLength(JSON.stringify(value))` without materializing one
 * multi-hundred-MB string in V8 heap for 3,000-10,000 entry bundles.
 */
export function byteLengthOf(value: unknown): number {
  if (value === null || value === undefined) {
    return 4;
  }
  if (typeof value === "boolean") {
    return value ? 4 : 5;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value).length : 4;
  }
  if (typeof value === "string") {
    return Buffer.byteLength(JSON.stringify(value));
  }
  if (typeof value !== "object") {
    return 4;
  }
  const withToJson = value as { toJSON?: () => unknown };
  if (typeof withToJson.toJSON === "function") {
    return byteLengthOf(withToJson.toJSON());
  }
  if (Array.isArray(value)) {
    let total = 2;
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) total += 1;
      const item: unknown = value[i];
      total +=
        item === undefined ||
        typeof item === "function" ||
        typeof item === "symbol"
          ? 4
          : byteLengthOf(item);
    }
    return total;
  }
  if (value instanceof Uint8Array) {
    // JSON.stringify(new Uint8Array([a, b])) -> '{"0":a,"1":b}'
    if (value.length === 0) return 2;
    let total = 2;
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) total += 1;
      const byteVal = value[i] ?? 0;
      const valDigits = byteVal < 10 ? 1 : byteVal < 100 ? 2 : 3;
      total += 2 + String(i).length + 1 + valDigits;
    }
    return total;
  }
  let total = 2;
  let count = 0;
  for (const [key, fieldVal] of Object.entries(value)) {
    if (
      fieldVal === undefined ||
      typeof fieldVal === "function" ||
      typeof fieldVal === "symbol"
    ) {
      continue;
    }
    if (count > 0) total += 1;
    count += 1;
    total +=
      Buffer.byteLength(JSON.stringify(key)) + 1 + byteLengthOf(fieldVal);
  }
  return total;
}

/** The operation log of one run of a cell, and the count of its operations by kind. */
interface RunOperationLog {
  readonly log: OperationLog;
  readonly counts: Record<string, number>;
}

// ---- A fault of the catalogue in a run ---------------------------------------

/**
 * When a fault arrives at the run, by what the fault is: the first reading
 * of its kind on the ports of the run or in its events. What the fault is
 * is seen nowhere else: a signature over another digest, a member left out
 * of a round and a transaction the writer leaves out cross no port, and are
 * dated by where the run stands when they happen.
 */
type ArrivalRule =
  /** The view a member at fault signed, as its reader handed it back. */
  | { readonly kind: "view-of-a-member-at-fault" }
  /**
   * A view the run is given beside those of the members, which it publishes
   * once it has theirs: the last view of a member that was answered.
   */
  | { readonly kind: "views-of-the-members" }
  /** A call of a member at fault that never answers: the call as it starts. */
  | {
      readonly kind: "call-of-a-member-at-fault";
      readonly method: "extractView" | "prepare" | "approve";
    }
  /** A member left out of a round: the round as its first call starts, made without it. */
  | { readonly kind: "call-of-a-round"; readonly method: "prepare" | "approve" }
  /**
   * A signature given over another digest, or withheld, in a round that is
   * no call of a port; and the migration, for a transaction the writer
   * leaves out, which no call ever stages. The phase as it starts.
   */
  | { readonly kind: "phase"; readonly phase: AresRunPhase }
  /**
   * A transaction the writer stages off the plan, or answers for late: the
   * staging call that holds the leaf, as it starts.
   */
  | { readonly kind: "staging-of-the-leaf" };

/** The phase of the run a signature round is: the one that collects the digest the round endorses. */
function phaseOfSignatureRound(
  injectionPoint: "configuration" | "c-star" | "d-star",
): AresRunPhase {
  return injectionPoint === "configuration"
    ? "agreement"
    : injectionPoint === "c-star"
      ? "c-star-endorsement"
      : "plan-endorsement";
}

/** The rule of arrival of a fault, by what the fault is and where it enters the run. */
function arrivalRuleOf(fault: BuiltEvalFault): ArrivalRule {
  switch (fault.fault.id) {
    case "fabricated-value":
    case "foreign-proof":
    case "stale-record":
    case "out-of-scope-key":
    case "unsigned-view":
    case "duplicate-key-view":
    case "unequal-view":
      return { kind: "view-of-a-member-at-fault" };
    case "second-view":
    case "forged-view":
      return { kind: "views-of-the-members" };
    case "silent-view":
      return { kind: "call-of-a-member-at-fault", method: "extractView" };
    case "silent-prepare":
      return { kind: "call-of-a-member-at-fault", method: "prepare" };
    case "silent-approve":
      return { kind: "call-of-a-member-at-fault", method: "approve" };
    case "withheld-prepare":
      return { kind: "call-of-a-round", method: "prepare" };
    case "withheld-approval":
      return { kind: "call-of-a-round", method: "approve" };
    case "foreign-digest":
    case "withheld-signature":
      return {
        kind: "phase",
        phase: phaseOfSignatureRound(
          fault.variant.injectionPoint as "configuration" | "c-star" | "d-star",
        ),
      };
    case "incomplete-consolidated-view":
      return { kind: "phase", phase: "c-star-endorsement" };
    case "silent-leader":
      return {
        kind: "phase",
        phase:
          fault.variant.injectionPoint === "closure"
            ? "consolidation"
            : "agreement",
      };
    case "off-plan-staging":
    case "delayed-transaction":
      return { kind: "staging-of-the-leaf" };
    case "omitted-transaction":
    case "primary-writer-takeover":
    case "partial-block-prestage":
    case "expired-global-timeout":
      return { kind: "phase", phase: "migration" };
  }
}

/**
 * When the fault of a run arrived at it and when the run first reacted to
 * it, on the clock of the reporter, read off the ports of the run, its
 * events and the lines of its operation log as they happen.
 */
class FaultWatch {
  private readonly rule: ArrivalRule;
  private arrivedAt: bigint | null = null;
  private wasCalled = false;
  /** When the reader of a member last answered before any reaction of the run. */
  private lastViewAt: bigint | null = null;
  private reactedAt: bigint | null = null;

  constructor(private readonly fault: BuiltEvalFault) {
    this.rule = arrivalRuleOf(fault);
  }

  /** When the fault arrived, in nanoseconds; null when nothing of it arrived. */
  public get arrivalNs(): bigint | null {
    return this.rule.kind === "views-of-the-members"
      ? this.lastViewAt
      : this.arrivedAt;
  }

  /** When the run first showed the mark of the fault, in nanoseconds; null when it never did. */
  public get reactionNs(): bigint | null {
    return this.reactedAt;
  }

  /** Whether the call of a member at fault that never answers was made at all. */
  public get called(): boolean {
    return this.wasCalled;
  }

  /** A call of the reader of a member started, or was answered. */
  public readerCall(memberId: string, happened: "started" | "answered"): void {
    const atFault = this.fault.deviators.includes(memberId);
    switch (this.rule.kind) {
      case "view-of-a-member-at-fault":
        if (atFault && happened === "answered") {
          this.arrive();
        }
        return;
      case "views-of-the-members":
        // The view stands as arrived until the run reacts to it.
        if (happened === "answered" && this.reactedAt === null) {
          this.lastViewAt = hrtimeNs();
        }
        return;
      case "call-of-a-member-at-fault":
        if (
          this.rule.method === "extractView" &&
          atFault &&
          happened === "started"
        ) {
          this.wasCalled = true;
          this.arrive();
        }
        return;
      default:
    }
  }

  /** A call of the escrow started. */
  public escrowCall(call: EscrowCallStarted): void {
    const { deviators } = this.fault;
    switch (this.rule.kind) {
      case "call-of-a-member-at-fault":
        if (
          call.method === this.rule.method &&
          call.member !== null &&
          deviators.includes(call.member)
        ) {
          this.wasCalled = true;
          this.arrive();
        }
        return;
      case "call-of-a-round":
        if (call.method === this.rule.method) {
          this.arrive();
        }
        return;
      case "staging-of-the-leaf": {
        const leaf = this.fault.stagedLeaf;
        if (
          call.leaf !== null &&
          leaf !== null &&
          call.leaf <= leaf &&
          leaf < call.leaf + call.leafCount
        ) {
          this.arrive();
        }
        return;
      }
      default:
    }
  }

  /** An event of the run. */
  public event(event: AresRunEvent): void {
    if (
      this.rule.kind === "phase" &&
      event.type === "phase-started" &&
      event.phase === this.rule.phase
    ) {
      this.arrive();
    }
    if (this.fault.detection.marks(event)) {
      this.react();
    }
  }

  /** A line of the operation log of the run. */
  public line(operation: AresOperation): void {
    if (this.fault.detection.marks(operation)) {
      this.react();
    }
  }

  private arrive(): void {
    this.arrivedAt ??= hrtimeNs();
  }

  private react(): void {
    this.reactedAt ??= hrtimeNs();
  }
}

/** The log of a run with the watch of its fault before its sink: every line reaches the sink as it would have, and the watch hears of it first. */
function watchedLog(log: OperationLog, watch: FaultWatch): OperationLog {
  return {
    run: log.run,
    sink: (operation) => {
      watch.line(operation);
      log.sink(operation);
    },
  };
}

/**
 * A log that keeps nothing, for a run with a fault in a cell that keeps no
 * log. The run writes a line only to a log it is given, and the line that
 * ends a call the fault holds, or that reports what the escrow refused, is
 * where the run first reacts to the fault: without it the fault would be
 * seen at the abort that follows, once the run has read the escrow for its
 * evidence, and a cell would date its fault by whether it has a log.
 */
const KEPT_NOTHING: OperationLog = { run: "not-kept", sink: () => undefined };

/**
 * The log a run is given: none to a run without a fault in a cell that
 * keeps no log; the log of the cell; and, to a run with a fault, that log
 * with the watch of the fault before its sink, or one that keeps nothing.
 */
function logForTheRun(
  operationLog: RunOperationLog | undefined,
  watch: FaultWatch | null,
): OperationLog | undefined {
  return watch === null
    ? operationLog?.log
    : watchedLog(operationLog?.log ?? KEPT_NOTHING, watch);
}

/**
 * The options of a run over a scenario before the reporter adds its own:
 * those of the scenario, with the fault of the cell merged into them when
 * it has one. What the fault replaces, a reader or the escrow, is replaced
 * here, so that what the reporter wraps to time it is what the fault put
 * there, and the call the fault answers late or never is a timed call.
 */
function runOptionsOf(
  scenario: BuiltEvalScenario,
  fault: BuiltEvalFault | undefined,
): AresRunOptions {
  const callerCount = scenario.variables.stagingCallers;
  const stagingCallers =
    callerCount !== undefined && callerCount > 1
      ? Array.from(
          { length: callerCount },
          (_, idx) =>
            scenario.config.committee[idx % scenario.config.committee.length],
        )
      : undefined;
  const base: AresRunOptions = {
    config: scenario.config,
    members: scenario.members,
    pubKeyring: scenario.pubKeyring,
    sourceAnchor: scenario.source.anchor,
    targetLedger: scenario.target.target,
    rounds: scenario.roundsPolicy,
    ...(stagingCallers === undefined ? {} : { stagingCallers }),
    ...(scenario.variables.duplicateStagingCallers === true
      ? { duplicateStagingCallers: true }
      : {}),
    ...(scenario.variables.allowBatchHalving === undefined
      ? {}
      : { allowBatchHalving: scenario.variables.allowBatchHalving }),
  };
  return fault === undefined ? base : withEvalFault(base, fault);
}

/**
 * What a run showed of the fault it was built with. The outcome, the escrow
 * and the blame are read against the catalogue; the times are the watch's;
 * the costs are those of the run and of the calls made in the name of the
 * members at fault.
 */
function faultShownOf(args: {
  readonly fault: BuiltEvalFault;
  readonly outcome: AresRunOutcome;
  /** The members the verifier names. */
  readonly blamed: ReadonlySet<string>;
  readonly watch: FaultWatch;
  /** The receipts the escrow handed over; null when it hands over none. */
  readonly receipts: readonly EscrowReceiptOfACall[] | null;
  readonly txCount: number;
  readonly gasTotal: number | null;
  readonly integrityPreserved: boolean;
  /** When the run ended, in nanoseconds. */
  readonly finishedNs: bigint;
}): EvalRunFault {
  const { fault, outcome, watch, receipts, gasTotal, integrityPreserved } =
    args;
  const committed = outcome.status === "committed";
  const { variant } = fault;
  // The reading of the status the exit table makes: either outcome is as
  // prescribed for the fault the wait decides, and a fault the run does
  // without ends as the built fault prescribes it for the scenario.
  const asPrescribed =
    variant.prescribed === "by-the-wait" ||
    outcome.status === fault.expected.outcome;
  // The delay leaves no mark when the run commits under it.
  const markRequired = !committed || variant.prescribed !== "by-the-wait";
  const arrivalNs = watch.arrivalNs;
  const reactionNs = watch.reactionNs;
  // A receipt of prepare or approve belongs to the member whose call was in
  // flight: a member at fault sent it.
  const atFault = new Set(fault.deviators);
  const sentBy = (receipts ?? []).filter(
    ({ receipt, member }) =>
      member !== null &&
      atFault.has(member) &&
      (receipt.entryPoint === "prepare" || receipt.entryPoint === "approve"),
  );
  const gasOfTheFaulty =
    gasTotal === null ||
    sentBy.some((sent) => sent.receipt.gasUsed === undefined)
      ? null
      : sentBy.reduce((sum, sent) => sum + (sent.receipt.gasUsed ?? 0), 0);
  return {
    id: variant.ref,
    faultyMembers: fault.deviators.length,
    regime: fault.regime,
    waitMs: fault.waits.portCallMs,
    outcome: outcome.status,
    asPrescribed,
    ...(fault.fault.omission === "silent"
      ? { silentMemberCalled: watch.called }
      : {}),
    detectionMs:
      arrivalNs !== null && reactionNs !== null
        ? nsToMs(reactionNs - arrivalNs)
        : null,
    exitMs: arrivalNs === null ? null : nsToMs(args.finishedNs - arrivalNs),
    txCount: args.txCount,
    gasTotal,
    faultyMemberTxCount: receipts === null ? null : sentBy.length,
    faultyMemberGasTotal: gasOfTheFaulty,
    integrityPreserved,
    blame: [...args.blamed].sort(),
    blameExact: evalFaultBlameGap(fault, args.blamed) === "",
    cleanExit:
      asPrescribed &&
      evalFaultAbortIsAsPrescribed(fault, outcome) &&
      integrityPreserved &&
      (!markRequired || reactionNs !== null),
  };
}

/** Describe the actual configuration, not the coordinates requested for the cell. */
export function evalConfigurationOf(cfg: AresConfig) {
  const migrated = cfg.scope.filter(
    (key) => policyForKey(cfg, key) === "migrated",
  );
  return {
    cutoffHeight: cfg.cutoffHeight,
    confirmationBufferDepth: cfg.confirmationBufferDepth,
    identityMapEntries: Object.keys(cfg.identityMap).length,
    nonIdentityMapEntries: Object.entries(cfg.identityMap).filter(
      ([from, to]) => from !== to,
    ).length,
    remappedMigratedKeys: migrated.filter(
      (key) => targetKeyOf(cfg, key) !== key,
    ).length,
    application: cfg.application ?? null,
    referencePolicy: cfg.referencePolicy ?? null,
    migratedKeys: migrated.length,
    referencedKeys: cfg.scope.length - migrated.length,
    proofFormat: proofFormatOf(cfg),
    proofFormatExplicit: cfg.proofFormat !== undefined,
  };
}

function summarizeAudit(
  scenario: BuiltEvalScenario,
  evidence: EvidenceBundle,
  { context, ...observations }: IAuditObservation,
): EvalRunResult["judge"] & { readonly blame: ReadonlySet<string> } {
  const verification = timed(() => {
    const report = judgeReport(
      evidence,
      scenario.pubKeyring,
      undefined,
      context,
    );
    return { report, verified: isFullyVerified(report) };
  });
  const { report, verified } = verification.result;
  const blame = timed(
    () => new Set(report.blame.map((entry) => entry.memberId)),
  );
  const complete =
    observations.controllerActions === "matched" &&
    context.ledgerReads?.target.complete === true &&
    Object.values(report.checks).every((check) => check.status !== "unknown");
  return {
    verificationMs: nsToMs(verification.elapsedNs),
    blameMs: nsToMs(blame.elapsedNs),
    blameTiming: "report-projection",
    verdictClean: complete && verified,
    bundleConsistent: isBundleVerified(report),
    checks: report.checks,
    auditCoverage: complete
      ? "complete"
      : !context.sourceCommitment && !context.bindings
        ? "unavailable"
        : "partial",
    ...observations,
    blamedMembers: blame.result.size,
    blame: blame.result,
  };
}

/**
 * Executes one timed evaluation run and measures everything asked of it. A
 * run given an operation log hands its operations to it as it runs. A run
 * given a fault is built with it (`runOptionsOf`), before anything times a
 * port: the call the fault answers late, or never, is then a call of the
 * run in the figures. Once such a run is over, the writes the fault delayed
 * are awaited, so that a cost or a state is read after the transaction that
 * landed late; and what the run showed of the fault is read under `fault`.
 *
 * `slot` is the slot of the sweep the run fills. A warm-up run is executed
 * like a measured one and its post-conditions are read like its: the claims
 * at packed digest stay, being part of them. Its result is discarded, so
 * the baseline of the single operator, which a measured run of a cell on a
 * node takes after its claims, is not taken after a warm-up run.
 */
async function measureOneRun(
  scenario: BuiltEvalScenario,
  slot: EvalSlot,
  operationLog?: RunOperationLog,
  fault?: BuiltEvalFault,
): Promise<EvalRunResult> {
  const runIndex = slot.index;
  const base = runOptionsOf(scenario, fault);
  const cfgDigest = digestConfig(base.config);
  const configuration = evalConfigurationOf(base.config);
  const expectedInstance = scenario.members[0]?.expectedInstance;
  const invitation = expectedInstance && { ...expectedInstance };
  const expectedRuntimeCodeDigest =
    scenario.members[0]?.expectedRuntimeCodeDigest;
  // The watch of the fault hears of the calls, the events and the lines of
  // the run as they happen, first of the sink of the log: a line reaches
  // the log as it would have without it. A cell that keeps no log gives a
  // run with a fault one that keeps nothing (`logForTheRun`).
  const watch = fault === undefined ? null : new FaultWatch(fault);
  const log = logForTheRun(operationLog, watch);
  const anchorTimed = instrumentAnchor(base.sourceAnchor);
  const targetTimed = instrumentTarget(base.targetLedger, (call) => {
    watch?.escrowCall(call);
  });
  const readerStats: CallStats[] = [];
  const members = base.members.map((member) => {
    const timedReader = instrumentReader(member.reader, (happened) => {
      watch?.readerCall(member.memberId, happened);
    });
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
  const subphaseStarts = new Map<AresRunSubphase, bigint>();
  const subphaseNs: Record<AresRunSubphase, bigint> = {
    closure: 0n,
    "view-check": 0n,
    prepare: 0n,
    verification: 0n,
    decommission: 0n,
  };
  let abortedAt: bigint | null = null;
  // Held in an object: a `let` that only a callback assigns would be
  // narrowed to its initial null where it is read below.
  const round: {
    checkpoint: bigint | null;
    approval: bigint | null;
  } = { checkpoint: null, approval: null };
  const run = new AresMigrationRun({
    ...base,
    // What the fault replaced is instrumented above, and takes the place
    // of the scenario's own port here.
    members,
    sourceAnchor: anchorTimed.anchor,
    targetLedger: targetTimed.target,
    ...(log === undefined ? {} : { operationLog: log }),
    observer: (event) => {
      watch?.event(event);
      const now = hrtimeNs();
      switch (event.type) {
        case "subphase-started":
          subphaseStarts.set(event.phase, now);
          break;
        case "subphase-finished": {
          const from = subphaseStarts.get(event.phase);
          if (from === undefined)
            throw new Error(`Missing start: ${event.phase}`);
          subphaseNs[event.phase] += now - from;
          subphaseStarts.delete(event.phase);
          break;
        }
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
  const nodeFacade = escrowOnNode(facade);
  // Cost baseline: transactions/bytes already on the target before the run.
  // Nothing is taken on a node: its escrow is deployed for the run alone,
  // and every transaction it sent is the run's.
  let targetTxBefore = 0;
  let targetBytesBefore = 0;
  if (
    facade.kind === "fabric" &&
    facade.fabric instanceof SimulatedFabricLedger
  ) {
    targetTxBefore = facade.fabric.simulatedCore.txCount;
    targetBytesBefore = facade.fabric.simulatedCore.writtenBytes;
  } else if (
    facade.kind === "fabric" &&
    facade.fabric.costMetrics !== undefined
  ) {
    const metrics = facade.fabric.costMetrics();
    targetTxBefore = metrics.escrowTxCount;
    targetBytesBefore = metrics.escrowWrittenBytes;
  } else if (
    facade.kind === "besu" &&
    facade.besu instanceof SimulatedBesuLedger
  ) {
    targetTxBefore = facade.besu.simulatedCore.txCount;
    targetBytesBefore = facade.besu.simulatedCore.writtenBytes;
  }

  let multiprocessCommittee: MultiprocessCommittee | null = null;
  if (scenario.variables.memberExecutionMode === "multiprocess") {
    multiprocessCommittee = new MultiprocessCommittee(
      base.config.committee,
      scenario.keyPairs,
      scenario.pubKeyring,
      scenario.variables.messageDelayMs ?? 0,
    );
    await multiprocessCommittee.start();
  }

  const startedNs = hrtimeNs();
  let outcome: AresRunOutcome;
  let multiprocessMetrics: MultiprocessRunMetrics | null = null;
  try {
    outcome = await run.execute();
    if (multiprocessCommittee !== null) {
      await multiprocessCommittee.executeProtocolRounds({
        cfg: outcome.evidence.config,
        cfgDigest: outcome.evidence.cfgDigest,
        views: outcome.evidence.acceptedViews,
        commitment: outcome.evidence.sourceLedgerCommitment,
        consolidatedView: outcome.evidence.consolidatedView,
        cStar: outcome.evidence.cStarDigest,
        dStar: outcome.evidence.dStarDigest,
      });
    }
  } finally {
    if (multiprocessCommittee !== null) {
      multiprocessMetrics = await multiprocessCommittee.collectMetricsAndStop();
    }
  }
  // The time of the run is the run's own: what the fault still holds in
  // flight when it ends is not part of it.
  const finishedNs = hrtimeNs();
  // A transaction the writer delayed lands after a run that gave it up, and
  // is paid for all the same: every cost and every state below is read once
  // it has landed. For a fault that delays no write this is settled already.
  if (fault !== undefined) {
    await fault.landed;
  }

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
  const closureMs = nsToMs(subphaseNs.closure);
  const viewCheckMs = nsToMs(subphaseNs["view-check"]);
  const prepareMs = nsToMs(subphaseNs.prepare);
  const verificationMs = nsToMs(subphaseNs.verification);
  const decommissionMs = nsToMs(subphaseNs.decommission);
  const migrationFinishedAt = finishedAt.get("migration");
  const postMigrationMs =
    migrationFinishedAt !== undefined && finishedNs >= migrationFinishedAt
      ? nsToMs(finishedNs - migrationFinishedAt)
      : 0;
  // The approval round: from the checkpoint that stages the last layer (the
  // plan is on the escrow) to the last approval the run collected.
  const approvalRoundMs =
    round.checkpoint !== null && round.approval !== null
      ? nsToMs(round.approval - round.checkpoint)
      : 0;
  const migrationOther = Math.max(
    0,
    migrationMs -
      prepareMs -
      verificationMs -
      targetTimed.stage.totalMs -
      targetTimed.approve.totalMs -
      targetTimed.commit.totalMs -
      decommissionMs,
  );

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
    facade.kind === "fabric" &&
    facade.fabric.costMetrics !== undefined
  ) {
    const metrics = facade.fabric.costMetrics();
    targetTxCount = metrics.escrowTxCount - targetTxBefore;
    targetWrittenBytes = metrics.escrowWrittenBytes - targetBytesBefore;
  } else if (
    facade.kind === "besu" &&
    facade.besu instanceof SimulatedBesuLedger
  ) {
    const ledger = facade.besu;
    targetTxCount = ledger.simulatedCore.txCount - targetTxBefore;
    targetWrittenBytes = ledger.simulatedCore.writtenBytes - targetBytesBefore;
    targetGasTotal = ledger.totalGasUsed;
    targetGasByMethod = { ...ledger.gasByMethod() };
  } else if (nodeFacade !== null) {
    // What the run sent to the escrow, as the node measured it: the
    // transactions, the bytes of their calldata, and the gas of their
    // receipts, read once the run is over.
    const costs = await nodeTargetCostsOf(nodeFacade);
    targetTxCount = costs.targetTxCount;
    targetWrittenBytes = costs.targetWrittenBytes;
    targetGasTotal = costs.targetGasTotal;
    targetGasByMethod = { ...costs.targetGasByMethod };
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
  const authenticatedLogBytes = evidence.logRecords.reduce(
    (sum, publication) => sum + byteLengthOf(publication),
    0,
  );
  const challengeCount = evidence.logRecords.filter(
    (publication) =>
      publication.kind === "protocol" &&
      publication.record.kind === "challenge",
  ).length;
  const creation = nodeFacade?.node.deploymentReceipt;
  const deployment =
    creation?.transactionHashVerified === true &&
    creation.status === "success" &&
    creation.contractAddress === base.config.migratorAddress &&
    Number.isSafeInteger(Number(creation.gasUsed))
      ? creation
      : null;

  // The level of the cell: what the escrow of the scenario stores for each
  // entry of the plan, and so what its final state must hold.
  const granularity = configuredGranularityOf(scenario.config);
  // The port of the escrow as the run left it. The claims at packed digest
  // go through the instrumented port instead, which counts and times them.
  const target = scenario.target.target;

  // Burn-on-source and escrow post-conditions (committed runs only), read
  // off the escrow itself. The freeze is the run's own last step; the
  // harness only reads its result. At packed digest the harness then makes
  // the claims of the users, the run being over, and reads the final state
  // a second time: the first read shows the one bit per entry the escrow
  // kept, the second what the claims wrote.
  let targetFinalStateEqualsScope = false;
  let targetFinalStateEqualsPlanDigests = false;
  let targetHoldsNoValueBeforeClaims = false;
  let activationCountIsOne = false;
  let sourceFrozenMigrated = false;
  let escrowCommittedOnQuorum = false;
  let escrowHoldsTheCommitRecord = false;
  let escrowApprovals: readonly string[] = [];
  let escrowCommitRecord: EscrowCommitRecord | null = null;
  let claimed: { readonly count: number; readonly refused: number } | null =
    null;
  let claimGasTotal: number | null = null;
  let baseline: EvalBaselineResult | null = null;
  let finalState: ReadonlyMap<string, string> | null = null;
  if (committed !== null) {
    // The final state as the run left it: the scope at packed, the key and
    // the leaf of every entry at digest, nothing at packed digest. Read
    // after the window and after the costs were taken: through the reading
    // a scenario settles for who reads outside a run, where it has one.
    finalState = await finalStateAfterTheRun(scenario).catch(() => null);
    targetHoldsNoValueBeforeClaims =
      finalState !== null && finalState.size === 0;
    if (granularity === "packed-digest") {
      // After the costs of the run were taken above: the claims are the
      // users', and their gas is not the run's.
      const gasBefore = claimGasOf(scenario);
      claimed = await claimEntry(run, scenario, committed, targetTimed.target);
      const gasAfter = claimGasOf(scenario);
      claimGasTotal =
        gasBefore === null || gasAfter === null ? null : gasAfter - gasBefore;
      finalState = await finalStateAfterTheRun(scenario).catch(() => null);
    }
    targetFinalStateEqualsScope =
      finalState !== null &&
      equalsState(finalState, scenario.expectedFinalState);
    targetFinalStateEqualsPlanDigests =
      finalState !== null &&
      equalsState(finalState, planDigestStateOf(scenario, committed));
    activationCountIsOne = (await target.activationCount()) === 1;
    sourceFrozenMigrated = committed.sourceDecommission?.complete === true;
    escrowApprovals = await target.approvals();
    escrowCommittedOnQuorum =
      new Set(escrowApprovals).size >= scenario.config.endorsementQuorumSize;
    escrowCommitRecord = await target.commitRecord();
    const submitted = committed.evidence.commitRecord;
    escrowHoldsTheCommitRecord =
      escrowCommitRecord !== null &&
      submitted !== null &&
      escrowCommitRecord.cStar === submitted.cStar &&
      escrowCommitRecord.dStar === submitted.dStar;
    // The baseline of the single operator, on a node: after the claims and
    // outside the timed window, the state the run read copied straight into
    // a plain store, for the report to hold the run against. Not after a
    // warm-up run: its result is discarded, and nobody would read it.
    if (!slot.warmup && nodeFacade !== null) {
      baseline = await measureNodeBaseline(scenario, committed);
    }
  }

  const observation = await collectAuditContext({
    invitation,
    expectedRuntimeCodeDigest,
    cfgDigest,
    cutoffHeight: configuration.cutoffHeight,
    sourceAnchor: scenario.source.anchor,
    target,
    claimedPair: evidence,
    readSettledState: async () => finalState,
    afterClaims: claimed !== null,
  });
  const { blame, ...judge } = summarizeAudit(scenario, evidence, observation);

  // The post-conditions of the asset of the scenario, alongside the
  // burn-on-source checks. SATP oracle: liveness of the redeployed oracle -
  // sampled record reads serve the exact source payloads, the migrated nonce
  // matches the source nonce - and ORACLE_ROLE re-granted to the
  // identity-mapped operator at redeploy.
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
  if (
    committed !== null &&
    scenario.asset === "oracle" &&
    finalState !== null
  ) {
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
  }
  if (committed !== null && scenario.asset === "oracle") {
    oracleRoleGrants = reestablishOracleRoles(scenario);
    oracleRolesReestablished =
      oracleRoleGrants.length === scenario.sourceDescriptor.contracts.kv.length;
  }
  // Token: the balances the target holds are the balances of the source,
  // read back on a sample of the scope.
  let tokenBalancesServeSource = false;
  let tokenLiveness = { sampledBalancesOk: 0, sampledBalancesTotal: 0 };
  if (committed !== null && scenario.asset === "token" && finalState !== null) {
    const liveness = await checkTokenLiveness(scenario);
    tokenBalancesServeSource = liveness.balancesServeSource;
    tokenLiveness = {
      sampledBalancesOk: liveness.sampledBalances.filter((probe) => probe.ok)
        .length,
      sampledBalancesTotal: liveness.sampledBalances.length,
    };
  }

  const commitTxId =
    target instanceof FabricEscrowTarget
      ? target.getLastCommitTxId()
      : target instanceof BesuEscrowTarget
        ? target.getLastCommitTxHash()
        : null;

  const totalMs = nsToMs(finishedNs - startedNs);
  // The staging calls the run made, and the entries the escrow holds staged
  // once it is over: one entry per call at packed, a block of entries per
  // call at digest and packed digest.
  const stagingCalls = targetTimed.stage.count;
  const noEscrow = observation.deploymentIdentity === "not-deployed";
  const stagedEntries = noEscrow ? 0 : await target.stagedCount();
  const keyCount = scenario.config.scope.length;
  const extractAggregated: CallStats = readerStats.reduce(
    (acc, stats) => ({
      count: acc.count + stats.count,
      totalMs: acc.totalMs + stats.totalMs,
      maxMs: Math.max(acc.maxMs, stats.maxMs),
    }),
    newCallStats(),
  );
  const postConditions = {
    targetFinalStateEqualsScope,
    targetFinalStateEqualsPlanDigests,
    targetHoldsNoValueBeforeClaims,
    activationCountIsOne,
    sourceFrozenMigrated,
    escrowCommittedOnQuorum,
    escrowHoldsTheCommitRecord,
    oracleRecordsServeExactPayloads,
    oracleNonceMatchesSource,
    oracleRolesReestablished,
    tokenBalancesServeSource,
  };
  const activationCount = noEscrow ? 0 : await target.activationCount();
  const postConditionsOfLevel = postConditionsOfLevelHold(
    postConditions,
    scenario.asset,
    granularity,
  );
  // An aborted run activated nothing and committed nothing, an aborted run
  // of a fault cell is held to: the same two readings the exit table makes
  // of its transcript.
  const integrityPreserved =
    committed !== null
      ? postConditionsOfLevel
      : activationCount === 0 && commitTxId === null;
  const faultShown =
    fault === undefined || watch === null
      ? null
      : faultShownOf({
          fault,
          outcome,
          blamed: blame,
          watch,
          receipts: targetTimed.receipts,
          txCount: targetTxCount,
          gasTotal: targetGasTotal,
          integrityPreserved,
          finishedNs,
        });

  return {
    runIndex,
    status: outcome.status,
    configuration,
    vetted: outcome.vetted,
    challengeCount,
    abort:
      outcome.status === "aborted"
        ? { phase: outcome.phase, reason: outcome.reason }
        : undefined,
    operations: operationLog?.counts ?? {},
    phaseLatencyMs: {
      agree: phaseMs("agreement"),
      extract: Math.max(0, phaseMs("extraction") - closureMs),
      closure: closureMs,
      viewCheck: viewCheckMs,
      consolidate: Math.max(0, phaseMs("consolidation") - viewCheckMs),
      endorseCStar: phaseMs("c-star-endorsement"),
      endorseDStar: phaseMs("plan-endorsement"),
      prepare: prepareMs,
      stage: targetTimed.stage.totalMs,
      verification: verificationMs,
      approve: targetTimed.approve.totalMs,
      approvalRound: approvalRoundMs,
      commit: targetTimed.commit.totalMs,
      decommission: decommissionMs,
      migrationOther,
      postMigration: postMigrationMs,
      total: totalMs,
    },
    seamCalls: {
      readerExtract: extractAggregated,
      anchorQuery: anchorTimed.query,
      anchorDecommission: anchorTimed.decommission,
      prepare: targetTimed.prepare,
    },
    throughputs: {
      keyCount,
      stagedTxCount: stagedEntries,
      keysPerSecond: totalMs > 0 ? keyCount / (totalMs / 1_000) : 0,
      stagedTxPerSecond:
        targetTimed.stage.totalMs > 0
          ? stagedEntries / (targetTimed.stage.totalMs / 1_000)
          : 0,
    },
    stageCall: {
      count: stagingCalls,
      stageBatchCount: targetTimed.stageBatch.count,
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
      deploymentGas: deployment === null ? null : Number(deployment.gasUsed),
      deploymentTxHash: deployment?.transactionHash ?? null,
      targetGasByMethod,
      sourceSeedTxCount: scenario.sourceSeedTxCount,
    },
    artifactSizes: {
      viewJsonBytes,
      authenticatedLogBytes,
      perKeyProofBytesAvg,
      perKeyProofBytesMax,
      evidenceJsonBytes,
    },
    judge,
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
    postConditions,
    postConditionsOfLevelHold: postConditionsOfLevel,
    claims: {
      count: claimed?.count ?? 0,
      refused: claimed?.refused ?? 0,
      totalMs: targetTimed.claim.totalMs,
      gasTotal: claimGasTotal,
    },
    baseline,
    transcript: {
      cfgDigest: evidence.cfgDigest,
      cStarDigest: evidence.cStarDigest,
      dStarDigest: evidence.dStarDigest,
      stagedCount: stagedEntries,
      commitTxId,
      activationCount,
      commitRecord: committed?.evidence.commitRecord ?? null,
      escrowCommitRecord,
      approvals: escrowApprovals,
      sourceDecommission: committed?.sourceDecommission ?? null,
      oracleLiveness,
      oracleRoleGrants,
      tokenLiveness,
    },
    fault: faultShown,
    peakRssBytes: currentPeakRssBytes(),
    ...(outcome.timings === undefined
      ? {}
      : (() => {
          const extractValues = Object.values(outcome.timings.memberExtractMs);
          return {
            viewCheckTimings: {
              mandatoryViewCheckMs: outcome.timings.mandatoryViewCheckMs,
              furtherViewCheckMs: outcome.timings.furtherViewCheckMs,
              memberExtractMinMs:
                extractValues.length > 0 ? Math.min(...extractValues) : null,
              memberExtractMedianMs:
                extractValues.length > 0 ? medianOf(extractValues) : null,
              memberExtractMaxMs:
                extractValues.length > 0 ? Math.max(...extractValues) : null,
            },
          };
        })()),
    ...(multiprocessMetrics === null
      ? {}
      : { multiprocess: multiprocessMetrics }),
  };
}

/**
 * The transactions of the plan of a committed run, each with the index and
 * the proof of its leaf: the plan rebuilt from the consolidated view the run
 * recorded and from its configuration, as every member rebuilt it.
 */
function planTransactionsOf(
  scenario: BuiltEvalScenario,
  committed: CommittedOutcome,
): readonly StagedPlanTransaction[] {
  return buildPlanWithDigest(committed.consolidatedView, scenario.config).tree
    .transactions;
}

/**
 * The final state an escrow holds at digest: for every entry of the plan,
 * what stageBatch stores there, the key of the entry and the hash of its
 * leaf as a 0x-prefixed bytes32 (stageBatchEscrow in escrow-rules.ts; the
 * contract and the chaincode store the same two).
 */
function planDigestStateOf(
  scenario: BuiltEvalScenario,
  committed: CommittedOutcome,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    planTransactionsOf(scenario, committed).map((transaction) => [
      transaction.key,
      transaction.leaf,
    ]),
  );
}

/**
 * The claims of the users at packed digest, after a committed run: one per
 * transaction of the plan, with the transaction and its proof, under the
 * labels the run prepared the escrow with, which are the labels of the two
 * digests of its outcome. The calls go through `target`, the instrumented
 * port, which counts and times them, and each is logged by the run as one
 * of its calls (`loggedCall`): its `escrow-call` line lands in the operation
 * log of the run under the run's name, after the run's last own line, right
 * after the line of the receipt of its transaction. A refusal of the escrow
 * is logged as refused, counted, and the next entry is claimed: the
 * post-conditions then show what the escrow holds. Any other failure of the
 * port surfaces, as it does inside a run.
 */
async function claimEntry(
  run: AresMigrationRun,
  scenario: BuiltEvalScenario,
  committed: CommittedOutcome,
  target: ITargetLedger,
): Promise<{ readonly count: number; readonly refused: number }> {
  const transactions = planTransactionsOf(scenario, committed);
  const cStar = escrowLabelOf(committed.cStarDigest);
  const dStar = escrowLabelOf(committed.dStarDigest);
  let refused = 0;
  for (const transaction of transactions) {
    try {
      await run.loggedCall("escrow-call", "claim", null, () =>
        claimPlanEntry(target, cStar, dStar, transaction),
      );
    } catch (error) {
      if (!(error instanceof EscrowDisciplineError)) {
        throw error;
      }
      refused += 1;
    }
  }
  return { count: transactions.length, refused };
}

/**
 * The gas the entry point claim has used on the target of a scenario so
 * far; null where the target meters no gas.
 */
function claimGasOf(scenario: BuiltEvalScenario): number | null {
  const facade = scenario.target.facade;
  if (facade.kind === "besu" && facade.besu instanceof SimulatedBesuLedger) {
    return facade.besu.gasByMethod().claim ?? 0;
  }
  const node = escrowOnNode(facade);
  return node === null
    ? null
    : nodeGasOf(node.node.entryPointCosts()).gasByMethod.claim ?? 0;
}

/**
 * The target of a scenario when it is an escrow on a node: the facade of
 * that node, with the ledger that keeps the receipt of every transaction
 * sent to the escrow, from which the cost of a run is read. Null for a
 * target on a simulated ledger, and for a node that holds no escrow.
 */
function escrowOnNode(facade: LedgerFacadeHandle): NodeEscrowFacade | null {
  if (facade.kind !== "node" || facade.node === undefined) {
    return null;
  }
  return { ...facade, node: facade.node };
}

/** The facade of a node whose escrow is deployed: the ledger of the escrow is always there. */
type NodeEscrowFacade = NodeLedgerFacade & {
  readonly node: JsonRpcTargetLedger;
};

/**
 * Whether the post-conditions of the level of a cell hold: the ones the
 * level is held to, and no other. The final state is the one of the level.
 * At digest the escrow holds no payload, so the asset is not asked to serve
 * one; the roles of the oracle are still asked for, being configuration and
 * not migrated state. At every level the escrow was activated once,
 * committed on the quorum of its approvals and holds the record of the
 * commit, and the source is frozen.
 */
function postConditionsOfLevelHold(
  postConditions: EvalRunResult["postConditions"],
  asset: EvalAsset,
  granularity: MigrationGranularity,
): boolean {
  const escrow =
    postConditions.activationCountIsOne &&
    postConditions.sourceFrozenMigrated &&
    postConditions.escrowCommittedOnQuorum &&
    postConditions.escrowHoldsTheCommitRecord;
  const roles = asset !== "oracle" || postConditions.oracleRolesReestablished;
  const assetServes =
    asset === "token"
      ? postConditions.tokenBalancesServeSource
      : postConditions.oracleRecordsServeExactPayloads &&
        postConditions.oracleNonceMatchesSource;
  switch (granularity) {
    case "packed":
      return (
        postConditions.targetFinalStateEqualsScope &&
        escrow &&
        roles &&
        assetServes
      );
    case "digest":
      return (
        postConditions.targetFinalStateEqualsPlanDigests && escrow && roles
      );
    case "packed-digest":
      return (
        postConditions.targetHoldsNoValueBeforeClaims &&
        postConditions.targetFinalStateEqualsScope &&
        escrow &&
        roles &&
        assetServes
      );
    default:
      // The level full: no plan is built under it, and no run commits.
      return false;
  }
}

/**
 * Builds a scenario for the run of one slot through the factory, hands it
 * to `use`, and releases it once `use` is over, whether it ended well or
 * not: what the scenario holds outside the process, a node its factory
 * started, does not outlive the run it served.
 */
async function withScenario<T>(
  scenarioFactory: EvalScenarioFactory,
  vars: EvalEnvVariables,
  use: (scenario: BuiltEvalScenario) => Promise<T>,
): Promise<T> {
  const scenario = await scenarioFactory(vars);
  try {
    return await use(scenario);
  } finally {
    await scenario.dispose?.();
  }
}

/**
 * The fault of a cell built on the scenario of one of its runs, as the
 * catalogue builds it from the variables of the cell; undefined for a cell
 * without one. Built on a scenario, and never on the cell: a fault is made
 * over the readers, the keys and the escrow of the scenario it runs with.
 * A fault the catalogue refuses on that scenario refuses the run.
 */
async function buildTheFault(
  vars: EvalEnvVariables,
  scenario: BuiltEvalScenario,
  options: EvalCellOptions,
): Promise<BuiltEvalFault | undefined> {
  const { fault } = vars;
  if (fault === undefined) {
    return undefined;
  }
  return buildEvalFault(fault.id, scenario, {
    faultyCount: fault.faultyMembers,
    // The cell names its wait in seconds, as the exit table reads it; the run takes it in milliseconds.
    ...(fault.waitSeconds === undefined
      ? {}
      : { waitMs: fault.waitSeconds * 1_000 }),
    // Only the writer that delays a transaction has a delay to be given.
    ...(fault.id === "delayed-transaction"
      ? { delayMs: options.delayMs ?? EVAL_DELAYED_TRANSACTION_MS }
      : {}),
  });
}

/**
 * The guarded twin run of a cell: one complete, untimed run of the same
 * scenario whose every transition goes through the guardrail. The invariant
 * checks therefore never sit inside the timed window of a measured run.
 * The scenario is built for the twin alone, and released once it is over.
 * A cell with a fault has its twin built with the same fault, over the same
 * delay: the invariants are then checked on the run the cell measures, the
 * fault included. What the fault holds in flight is awaited before the
 * scenario is released, as it is after a measured run.
 */
async function runGuardedTwin(
  vars: EvalEnvVariables,
  guardrail: EvalGuardrail,
  scenarioFactory: EvalScenarioFactory,
  options: EvalCellOptions,
): Promise<EvalGuardrailResult> {
  return withScenario(scenarioFactory, vars, async (scenario) => {
    const fault = await buildTheFault(vars, scenario, options);
    let checkedTransitions = 0;
    const run = new AresMigrationRun({
      ...runOptionsOf(scenario, fault),
      invariantObserver: (state) => {
        checkedTransitions += 1;
        guardrail(state);
      },
    });
    const outcome = await run.execute();
    if (fault !== undefined) {
      await fault.landed;
    }
    return {
      status: outcome.status,
      abort:
        outcome.status === "aborted"
          ? { phase: outcome.phase, reason: outcome.reason }
          : undefined,
      checkedTransitions,
    };
  });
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
  // src/test/typescript/experiments/utils -> seven levels up is the root of the repository.
  return path.resolve(__dirname, "../../../../../../../local/reports/eval");
}

/**
 * The fault in the name of the report of its cell: the name of the fault in
 * the catalogue, the number of the members at fault, and the wait in
 * seconds when the cell names one. No two cells of the exit experiment then
 * write one report: they differ by their fault, by their committee (which
 * is the same N and QUORUM for one member at fault and for two, and is told
 * apart by that number here) and by their wait. The name holds no slash:
 * the slash of the second form of a fault (`withheld-signature/on-d-star`)
 * becomes a hyphen, which leaves no name of a fault equal to another.
 */
function faultTagOf(fault: EvalCellFault): string {
  const wait =
    fault.waitSeconds === undefined ? "" : `-wait-${fault.waitSeconds}s`;
  return `-${fault.id.replace(/\//g, "-")}-F${fault.faultyMembers}${wait}`;
}

/**
 * Builds the distinct report file name for one cell:
 * `<pair>[-token-H<holders>]-K<keys>-C<contracts>-N<n>-Q<quorum>[-<granularity>][-B<batch>][-W<callers>][-vc-none][-multiprocess...][-D<conflicts>][-abort-<phase>][-<fault>-F<members>[-wait-<seconds>s]].json`.
 */
export function evalReportFileName(vars: EvalEnvVariables): string {
  const stretch = vars.conflicts > 0 ? `-D${vars.conflicts}` : "";
  const abort = vars.abortAt === undefined ? "" : `-abort-${vars.abortAt}`;
  const fault = vars.fault === undefined ? "" : faultTagOf(vars.fault);
  const asset =
    vars.asset === "token"
      ? `-token-H${vars.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS}`
      : "";
  const granularity =
    vars.migrationGranularity === undefined ||
    vars.migrationGranularity === "packed"
      ? ""
      : `-${vars.migrationGranularity}`;
  const resolvedBatch = vars.batchSize ?? vars.stageBatchSize;
  const batchSize =
    resolvedBatch !== undefined && resolvedBatch !== 16
      ? `-B${resolvedBatch}`
      : "";
  const callers =
    vars.stagingCallers !== undefined && vars.stagingCallers > 1
      ? `-W${vars.stagingCallers}${vars.duplicateStagingCallers === true ? "dup" : ""}`
      : "";
  const viewCheckTag = vars.viewCheck === "none" ? "-vc-none" : "";
  const multiprocessTag =
    vars.memberExecutionMode === "multiprocess"
      ? `-multiprocess${vars.messageDelayMs !== undefined && vars.messageDelayMs > 0 ? `-d${vars.messageDelayMs}ms` : ""}`
      : "";
  const pair = evalLedgerOf(vars);
  return `${pair}${asset}-K${vars.keys}-C${vars.contracts}-N${vars.committeeSize}-Q${vars.quorumSize}${granularity}${batchSize}${callers}${viewCheckTag}${multiprocessTag}${stretch}${abort}${fault}.json`;
}

/** The name of the operation log of a cell: the name of its report, ending in `.operations.jsonl`. */
export function evalOperationLogFileName(vars: EvalEnvVariables): string {
  return `${evalReportFileName(vars).replace(/\.json$/, "")}.operations.jsonl`;
}

/** The name of one run of a cell in its operation log: the stem of the cell's report, then `run-N` or `warmup-N`. */
function operationLogRunName(reportName: string, slot: EvalSlot): string {
  const kind = slot.warmup ? "warmup" : "run";
  return `${reportName.replace(/\.json$/, "")}/${kind}-${slot.index}`;
}

/** The operations a block holds before they reach the file. */
const OPERATION_LOG_BLOCK_LINES = 1_000;

/**
 * The operation log of the runs of one cell: JSON lines in one file beside
 * the cell's report. Every line carries the name of its run, so that the
 * warm-up runs and the measured runs of the cell are told apart when the
 * file is read. The lines reach the file in blocks, so that a run of many
 * thousands of operations holds a bounded number of them in memory; the
 * first block replaces the log of the sweep before.
 *
 * A sweep that resumes continues the log of its own sweep instead: the file
 * is cut to the size the journal of the sweep vouches for once the run
 * that ended last was in it. What a run in flight wrote past that is cut
 * away with the rest of it, since that run is measured again.
 */
class OperationLogFile {
  private readonly lines: string[] = [];
  private readonly filePath: string;
  /**
   * The size of the file, in bytes, that the journal of the sweep vouches
   * for; null when the sweep begins, and the log of the sweep before is
   * replaced.
   */
  private readonly resumeAt: number | null;
  private opened = false;

  constructor(filePath: string, resumeAt: number | null = null) {
    this.filePath = filePath;
    this.resumeAt = resumeAt;
  }

  /** The log of one run of the cell, with the count of its operations by kind. */
  public logOf(run: string): RunOperationLog {
    const counts: Record<string, number> = {};
    return {
      counts,
      log: {
        run,
        sink: (operation) => {
          counts[operation.kind] = (counts[operation.kind] ?? 0) + 1;
          this.lines.push(JSON.stringify(operation));
          if (this.lines.length >= OPERATION_LOG_BLOCK_LINES) {
            this.write();
          }
        },
      },
    };
  }

  /** Writes the lines not yet written. */
  public flush(): void {
    this.write();
  }

  /**
   * The size of the file, in bytes, once every line handed over is in it.
   * For the journal of a sweep, which records it and vouches for that many
   * bytes when the sweep resumes.
   */
  public size(): number {
    this.write();
    this.open();
    return statSync(this.filePath).size;
  }

  private write(): void {
    if (this.lines.length === 0) {
      return;
    }
    this.open();
    const block = `${this.lines.join("\n")}\n`;
    this.lines.length = 0;
    appendFileSync(this.filePath, block);
  }

  /** Makes the file the log continues from: empty for a sweep that begins, and as long as its journal says for one that resumes. */
  private open(): void {
    if (this.opened) {
      return;
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (this.resumeAt === null) {
      writeFileSync(this.filePath, "");
    } else {
      const held = existsSync(this.filePath) ? statSync(this.filePath).size : 0;
      if (held < this.resumeAt) {
        throw new Error(
          `the operation log ${this.filePath} holds ${String(held)} bytes where the journal of the sweep says ${String(this.resumeAt)} once the run that ended last was in it: the journal does not tell of this log`,
        );
      }
      truncateSync(this.filePath, this.resumeAt);
    }
    this.opened = true;
  }
}

/** The status a cell is meant to end in: committed, aborted, either when the bounded wait decides, or as the run can do without a silent member. */
export type ExpectedStatus =
  | "committed"
  | "aborted"
  | "by-the-wait"
  | "without-the-member";

/**
 * The status a cell is meant to end in: aborted when ABORT_AT is set,
 * committed otherwise. A cell with a fault is meant to end as the catalogue
 * prescribes for its form of the fault: committed, aborted, as the bounded
 * wait decides (`by-the-wait`), or as the quorum or the coverage of the
 * views lets it do without a silent member (`without-the-member`). The last
 * two are either: a run of the cell says itself whether it ended as meant.
 */
export function expectedStatusOf(vars: EvalEnvVariables): ExpectedStatus {
  if (vars.fault !== undefined) {
    return evalFaultPreset(
      vars.fault.id,
      vars.committeeSize,
      vars.quorumSize,
      vars.fault.faultyMembers,
    ).variant.prescribed;
  }
  return vars.abortAt === undefined ? "committed" : "aborted";
}

/**
 * Whether a run ended as its cell is meant to end, which is what the
 * statistics of the cell rest on. A run of a fault cell says itself whether
 * it did (`fault.asPrescribed`), which is true of either outcome when the
 * wait decides.
 */
function endedAsMeant(run: EvalRunResult, expected: ExpectedStatus): boolean {
  return expected === "by-the-wait" || expected === "without-the-member"
    ? run.fault?.asPrescribed === true
    : run.status === expected;
}

/** What marks the detection of a fault, in words. */
function markerNoteOf(marker: DetectionMarker): string {
  switch (marker.kind) {
    case "view-rejected":
      return "the rejection of a view (view-rejected)";
    case "round-closed":
      return `the close of the round of ${marker.phase} without the member (phase-finished)`;
    case "plan-endorsed":
      return "the endorsement of the plan (plan-endorsed)";
    case "escrow-prepared":
      return "the preparation of the escrow (escrow-prepared)";
    case "approval-quorum":
      return "the approval that completed the quorum (member-approved)";
    case "escrow-refused":
      return "a refusal of the escrow to what was staged, or the abort that follows it";
    case "ledger-silent":
      return "a call that outlived its budget (member-absent), or the abort that follows it when the run cannot do without the member";
    case "abort":
      return `the abort ${marker.reason}`;
    case "writer-takeover":
      return "the checkpoint after the backup writer took over staging";
  }
}

/**
 * A slot that took this many times the median slot of its cell, and at
 * least `STALL_FLOOR_MS`, is a stall: the machine went to sleep or swapped,
 * or the node answered late. The median of the cell is the reference, since
 * what a slot costs is what the other slots of the same cell cost.
 */
const STALL_FACTOR = 10;
const STALL_FLOOR_MS = 30_000;

/**
 * The notes that name the slots of a cell that stalled. A slot is the whole
 * of a run as the reporter saw it: its scenario, the run and the checks
 * after it. The note says what the run of that slot measured inside its
 * timed window, so that a reader sees whether the stall fell inside it or
 * beside it; a stalled run stands in the statistics of its cell like any
 * other, and the note is what tells it apart. A cell of fewer than three
 * slots has no median to stand on and names none.
 */
export function stallNotesOf(
  timings: readonly EvalRunTiming[],
  runs: readonly EvalRunResult[],
): string[] {
  if (timings.length < 3) {
    return [];
  }
  const medianSlotMs = medianOf(timings.map((timing) => timing.durationMs));
  const secondsOf = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
  const totalOf = new Map(
    runs.map((run) => [`run-${run.runIndex}`, run.phaseLatencyMs.total]),
  );
  const thresholdMs = Math.max(STALL_FACTOR * medianSlotMs, STALL_FLOOR_MS);
  return timings
    .filter((timing) => timing.durationMs > thresholdMs)
    .map((timing) => {
      const name = timing.name.slice(timing.name.lastIndexOf("/") + 1);
      const totalMs = totalOf.get(name);
      return (
        `stall: the slot of ${name} took ${secondsOf(timing.durationMs)} for a median slot of ${secondsOf(medianSlotMs)}` +
        (totalMs === undefined
          ? "; that slot was a warm-up run, which measures nothing"
          : `; the run of that slot measured ${totalMs.toFixed(0)} ms inside its timed window`) +
        "; the machine stalled, and the note is what tells that run from the others"
      );
    });
}

/**
 * The note of a cell with a fault: what the catalogue prescribes for the
 * fault on the committee of the cell, and how many of its measured runs
 * showed it.
 */
function faultNoteOf(
  vars: EvalEnvVariables,
  fault: EvalCellFault,
  runs: readonly EvalRunResult[],
): string {
  const {
    description,
    prescribed,
    blame,
    detection: marker,
  } = evalFaultPreset(
    fault.id,
    vars.committeeSize,
    vars.quorumSize,
    fault.faultyMembers,
  ).variant;
  const committee = evalMemberIdsOf(vars.committeeSize);
  const deviators = committee.slice(committee.length - fault.faultyMembers);
  const shown = runs.flatMap((run) => (run.fault === null ? [] : [run.fault]));
  const outcome =
    prescribed === "by-the-wait"
      ? "ends as the bounded wait decides: committed when what the fault delays arrives within the wait, aborted when it does not"
      : prescribed === "committed"
        ? "commits"
        : prescribed === "without-the-member"
          ? "commits without the member when the quorum, or the coverage of the views, allows, and aborts when neither does"
          : "aborts";
  // A call that never answers costs its budget; pending members were not called.
  const silent = shown.filter((run) => run.silentMemberCalled !== undefined);
  return (
    `fault: ${fault.id} on the last ${fault.faultyMembers} member(s) of the committee (${deviators.join(", ")})` +
    (fault.waitSeconds === undefined
      ? ""
      : `, at a wait of ${fault.waitSeconds} s`) +
    // The description of the catalogue ends a sentence of its own; the note goes on after it.
    `: ${description.replace(/\.$/, "")}; the catalogue prescribes that the run ${outcome}, and that the verifier ` +
    (blame === "deviators"
      ? `names ${deviators.join(", ")}, and nobody else`
      : "names nobody") +
    `; the detection of the fault is marked by ${markerNoteOf(marker)}` +
    `; ${shown.filter((run) => run.asPrescribed).length} of ${runs.length} measured runs ended as prescribed, ` +
    `${shown.filter((run) => run.cleanExit).length} with a clean exit and ` +
    `${shown.filter((run) => run.blameExact).length} with the verifier naming exactly those the catalogue says` +
    (silent.length === 0
      ? ""
      : `; the call of the member at fault was made in ${silent.filter((run) => run.silentMemberCalled === true).length} of ${silent.length} measured runs, and a call not made costs no wait`) +
    "; what each run showed of the fault is under fault"
  );
}

/**
 * The notes that name the level of a cell and what it means for its runs.
 * None at the default level, which every note already assumes.
 */
function granularityNotesOf(vars: EvalEnvVariables): readonly string[] {
  switch (vars.migrationGranularity) {
    case "digest":
      return [
        "granularity: digest - the escrow stores the key and the digest of each entry of the plan, staged by blocks through stageBatch, and its final state holds no value: the post-condition of the cell is that this state equals the digests of the plan; the checks that read a payload on the target are false by the semantics of the level and are not among its post-conditions; no entry is claimed",
      ];
    case "packed-digest":
      return [
        "granularity: packed-digest - the escrow stores one bit per entry of the plan, staged by blocks through stageBatch, and holds no value until a user claims an entry after the commit",
        "claims: after each run, outside its timed window, the driver claimed every entry of the plan through claim, with the labels of the run and the transaction and proof of each entry; every run records their count, the ones the escrow refused, their duration and their gas under claims, the gas apart from the costs of the run; claimMs and, where the target meters gas, claimGasTotal are figures of the statistics; the calls and the receipts of the claims are in the operation log under the name of their run, after the lines of the run itself",
      ];
    default:
      return [];
  }
}

/** What the notes of a cell on a local node say of its baseline (eval-baseline.ts). */
const BASELINE_NOTE =
  "baseline: after each measured run that committed, outside its timed window, the single-operator baseline read the state of the source at the cut-off height through the node, without views or proofs, and wrote it to a plain store deployed for that, one transaction per key, waiting for each receipt as the escrow of the run did; it is not taken after a warm-up run, whose result is discarded; every run carries its latency, its transactions, their gas and whether the store then held the scope under baseline; baselineMs, baselineGasTotal and baselineTxCount are figures of the statistics when every measured run has a baseline";

/**
 * The figures of one cell: for every measured run of the cell, one value
 * per figure. A phase, a throughput, a verifier, staging per call, the gas
 * of the target, at packed digest the claims of the users, and on a local
 * node the baseline of the single operator. A cost the ledgers of the cell
 * do not report (gas, on Fabric) is a figure of no run, and so are the
 * claims of a level that makes none and the baseline of a run that has none.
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
  // A resumed sweep may still contain legacy runs with inclusive parent
  // spans and no subphase measurements. Do not invent the missing figures.
  for (const phase of ["closure", "prepare", "verification"] as const) {
    const durations = values((run) => run.phaseLatencyMs[phase]);
    if (durations.length && durations.every(Number.isFinite)) {
      figures[`${phase}Ms`] = durations;
    }
  }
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
  // The claims of the users at packed digest, outside the timed window: a
  // figure of the runs that made them, and of no other cell.
  if (measured.length > 0 && measured.every((run) => run.claims.count > 0)) {
    figures.claimMs = values((run) => run.claims.totalMs);
    const claimGas = measured.map((run) => run.claims.gasTotal);
    if (claimGas.every((value): value is number => value !== null)) {
      figures.claimGasTotal = claimGas;
    }
  }
  // The baseline of the single operator: a figure of the measured runs
  // when every one of them has a baseline, and of no other cell.
  const baselines = measured.map((run) => run.baseline);
  if (
    baselines.length > 0 &&
    baselines.every((value): value is EvalBaselineResult => value !== null)
  ) {
    figures.baselineMs = baselines.map((value) => value.latencyMs);
    figures.baselineGasTotal = baselines.map((value) => value.gasTotal);
    figures.baselineTxCount = baselines.map((value) => value.txCount);
  }
  return figures;
}

/**
 * Drives the cells of one sweep: the warm-up runs of every cell run first
 * and are discarded, then every measured run of every cell runs once, in an
 * order shuffled under the seed, so that a drift of the machine does not
 * align with a cell; the twin run of every cell comes after, a slot of its
 * own. A slot builds a fresh scenario (a completed migration burns its
 * source) through the scenario factory of the options, executes it
 * in-process, times it, and checks it on its post-conditions; at packed
 * digest it then claims every entry of the plan for the users of the run,
 * untimed, and on a local node a measured run that committed then takes
 * the baseline of the single operator, untimed too (a warm-up run does
 * not: its result is discarded). Every scenario is released once its run
 * is over, through its `dispose`, whether the run ended well or not.
 * Around each run, outside everything the run measures, the reporter reads
 * the load of the machine and keeps it with the result under `load`; a
 * measured run that began under a heavy load is said in the log and noted,
 * and is neither skipped nor measured again.
 *
 * A slot is known by its index in the order of the sweep. Given a journal
 * (EvalCellOptions.journal) the sweep is one a caller suspends and resumes:
 * a slot the journal holds is not run again, each slot that ends is
 * persisted as it ends, and before a slot is built the journal is asked
 * whether it may be taken. When it may not, the sweep hands itself back
 * with SweepSuspendedError: nothing is written, and the invocation that
 * follows takes the sweep up after the run that ended last. A run that was
 * in flight when a process ended is in no journal, and is measured again.
 * A resumed sweep writes what a sweep that never stopped writes, field for
 * field. Left out, the sweep runs whole in one call.
 *
 * The guardrail runs once per cell, in a twin outside every timed run, on
 * a scenario of its own from the same factory; a caller that turns it off
 * gets a report that says so. Once every slot and every twin ended, each
 * cell gets its report, <report-dir>/<direction>-<vars>.json, which carries
 * the order of the whole sweep; a cell whose factory refuses it ends the
 * sweep before any report is written. Once the report of a cell is written,
 * its manifest is written beside it and its line is appended to the
 * registry of the directory, both from what the reporter observed of each
 * run as it ran it (`runTimings`); a cell that wrote no report gets
 * neither. The results come back in the order of the cells.
 */
export async function runEvalCells(
  cells: readonly EvalEnvVariables[],
  options: EvalCellOptions,
): Promise<EvalCellResultWithTimings[]> {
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
  const scenarioFactory = options.scenarioFactory ?? defaultScenarioFactory;
  const guardrailOption = options.guardrail ?? true;
  if (!Number.isInteger(runsPerCell) || runsPerCell < 1) {
    throw new Error(`runEvalCells: runs must be an integer >= 1`);
  }
  if (!Number.isInteger(warmups) || warmups < 0) {
    throw new Error(`runEvalCells: warmups must be an integer >= 0`);
  }
  if (
    options.confidenceLevel !== undefined &&
    (!Number.isFinite(options.confidenceLevel) ||
      options.confidenceLevel <= 0 ||
      options.confidenceLevel >= 1)
  ) {
    throw new Error(`runEvalCells: confidenceLevel must lie in (0, 1)`);
  }

  // The operation log of a cell is one file beside its report, holding
  // every run of the cell; the report itself is written at the end.
  const reportDir = options.reportDir ?? defaultReportDir();
  const say = options.log ?? (() => undefined);
  const maxLoad = options.maxLoad ?? defaultMaxLoad();
  const operationLogNames = cells.map((cell) => evalOperationLogFileName(cell));
  const order = interleavedOrder(cells.length, runsPerCell, warmups, seed);
  // The twin of a cell is a slot of the sweep after every run, at the index
  // that follows the last run plus the place of its cell: a sweep that
  // stops before a twin leaves it to the invocation that follows, and a
  // twin that ran is not run again. A caller that turned the guardrail off
  // has no twin, and no slot for it.
  const twins = guardrailOption !== false;
  const slotsTotal = order.length + (twins ? cells.length : 0);

  // What ended before this call, by the slot it ended: the sweep goes on
  // from there, and takes no slot it holds again.
  const journal = options.journal;
  const ended = new Map<number, SweepSlot>();
  for (const slot of [...(journal?.slots ?? [])].sort(
    (left, right) => left.slot - right.slot,
  )) {
    ended.set(slot.slot, slot);
  }
  // Where the operation log of a cell is continued from: the size its
  // journal vouches for once the run of that cell that ended last was in
  // it; a cell no slot of which ended, and a sweep that begins, replace the
  // log of the sweep before.
  const resumeAtOf = (cell: number): number | null => {
    let resumeAt: number | null = null;
    for (const slot of ended.values()) {
      if (slot.kind === "run" && slot.cell === cell) {
        resumeAt = slot.logBytes;
      }
    }
    return resumeAt;
  };
  const operationLogs = operationLogNames.map((name, cell) =>
    options.writeReport === false
      ? null
      : new OperationLogFile(path.join(reportDir, name), resumeAtOf(cell)),
  );
  const measuredByCell: EvalRunResult[][] = cells.map(() => []);
  // What the runs took as whole slots, the scenario and the checks of a run
  // included: the manifest of a cell is written from it.
  const timings: EvalRunTiming[][] = cells.map(() => []);
  const twinsOf = new Map<number, EvalGuardrailResult>();
  // What ended in an invocation before is the sweep's as much as what ends
  // in this one.
  for (const slot of ended.values()) {
    if (slot.kind === "twin") {
      twinsOf.set(slot.cell, slot.result);
      continue;
    }
    (timings[slot.cell] as EvalRunTiming[]).push(slot.timing);
    if (!slot.timing.warmup) {
      (measuredByCell[slot.cell] as EvalRunResult[]).push(slot.run);
    }
  }
  // Whether a slot may be built: the caller that keeps the budget says,
  // before the slot begins; a slot that began is allowed to end.
  const takeSlot = (slot: number): void => {
    if (journal !== undefined && !journal.mayTake(slot)) {
      throw new SweepSuspendedError(slot, slotsTotal);
    }
  };

  // When running with `defaultScenarioFactory` (no custom test factory), open
  // one dedicated `BlockLedgerSession` per cell in this sweep (or reuse one
  // pre-opened by `runChunk` during the probe) and close owned sessions on exit.
  const useManagedBlockSessions =
    options.scenarioFactory === undefined ||
    options.scenarioFactory === defaultScenarioFactory;
  const ownedSessions: BlockLedgerSession[] = [];
  const sessionsByCell = new Map<number, BlockLedgerSession>();

  const getOrOpenBlockSession = async (
    cellIndex: number,
  ): Promise<BlockLedgerSession> => {
    const existing = sessionsByCell.get(cellIndex);
    if (existing !== undefined) {
      return existing;
    }
    const vars = cells[cellIndex] as EvalEnvVariables;
    const stem = (names[cellIndex] ?? "").replace(/\.json$/, "");
    const preOpened = options.blockSessions?.get(stem);
    if (preOpened !== undefined) {
      sessionsByCell.set(cellIndex, preOpened);
      return preOpened;
    }
    const estimatedEntries =
      (vars.asset ?? "oracle") === "token"
        ? (vars.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS) * vars.contracts
        : vars.keys + vars.contracts;
    const opened = await startBlockLedgers({
      pair: evalLedgerOf(vars),
      blockName: stem,
      committeeSize: vars.committeeSize,
      estimatedEntries,
    });
    ownedSessions.push(opened);
    sessionsByCell.set(cellIndex, opened);
    return opened;
  };

  const scenarioFactoryForCell = (
    cellIndex: number,
    slotHint: string,
  ): EvalScenarioFactory => {
    if (!useManagedBlockSessions) {
      return scenarioFactory;
    }
    return async (vars) => {
      const session = await getOrOpenBlockSession(cellIndex);
      const agreementMembers = agreementMembersUnder(
        vars.committeeSize,
        vars.fault,
      );
      return buildEvalRealScenario(vars, {
        pair: evalLedgerOf(vars),
        session,
        slotHint,
        ...(agreementMembers === undefined ? {} : { agreementMembers }),
      });
    };
  };

  try {
    try {
      for (const [at, slot] of order.entries()) {
        if (ended.has(at)) {
          continue;
        }
        takeSlot(at);
        const vars = cells[slot.cell] as EvalEnvVariables;
        const operationLog = operationLogs[slot.cell];
        const runName = operationLogRunName(names[slot.cell] ?? "", slot);
        const slotHint = `${slot.warmup ? "warmup" : "run"}-${slot.index}`;
        const atStart = machineLoad();
        const freeBytes = os.freemem();
        const startedAt = Date.now();
        let ledgerInstances: RunLedgerInstanceRefs | undefined;
        const outcome = await withScenario(
          scenarioFactoryForCell(slot.cell, slotHint),
          vars,
          async (scenario) => {
            if ("ledgerInstanceRefs" in scenario) {
              ledgerInstances = (scenario as BuiltRealEvalScenario)
                .ledgerInstanceRefs;
            }
            const fault = await buildTheFault(vars, scenario, options);
            const run = await measureOneRun(
              scenario,
              slot,
              operationLog?.logOf(runName),
              fault,
            );
            return { run, atEnd: machineLoad() };
          },
        );
        const cellSession = sessionsByCell.get(slot.cell);
        const timing: EvalRunTiming = {
          name: runName,
          warmup: slot.warmup,
          startedAt: new Date(startedAt).toISOString(),
          durationMs: Date.now() - startedAt,
          status: outcome.run.status,
          load: { atStart, atEnd: outcome.atEnd, freeBytes },
          ...(ledgerInstances === undefined ? {} : { ledgerInstances }),
          ...(cellSession === undefined
            ? {}
            : { sessionLedgers: cellSession.manifestLedgers }),
        };
        let logBytes = 0;
        if (journal !== undefined && operationLog !== null) {
          operationLog.flush();
          logBytes = operationLog.size();
        }
        (timings[slot.cell] as EvalRunTiming[]).push(timing);
        const run: EvalRunResult = { ...outcome.run, load: timing.load };
        if (!slot.warmup) {
          (measuredByCell[slot.cell] as EvalRunResult[]).push(run);
          if (timing.load.atStart[0] >= maxLoad) {
            say(
              `${names[slot.cell]?.replace(/\.json$/, "") ?? ""}: run-${String(slot.index)} began under a 1-minute load of ${timing.load.atStart[0].toFixed(2)}, at or above the threshold of ${maxLoad}; it is neither skipped nor measured again for it, and the notes of the cell say it`,
            );
          }
        }
        journal?.persist({
          kind: "run",
          slot: at,
          cell: slot.cell,
          timing,
          logBytes,
          run,
        });
      }
    } finally {
      for (const operationLog of operationLogs) {
        operationLog?.flush();
      }
    }

    // The twin of every cell, after every run: a slot of its own in the sweep.
    if (guardrailOption !== false) {
      for (const [index, vars] of cells.entries()) {
        const at = order.length + index;
        if (ended.has(at)) {
          continue;
        }
        takeSlot(at);
        const startedAt = Date.now();
        const result = await runGuardedTwin(
          vars,
          guardrailOption === true ? checkInvariants : guardrailOption,
          scenarioFactoryForCell(index, "twin"),
          options,
        );
        journal?.persist({
          kind: "twin",
          slot: at,
          cell: index,
          startedAt: new Date(startedAt).toISOString(),
          durationMs: Date.now() - startedAt,
          result,
        });
        twinsOf.set(index, result);
      }
    }
  } finally {
    await Promise.all(
      ownedSessions.map((session) => session.close().catch(() => undefined)),
    );
  }

  // The runs of a cell are reported by their index; the order in which they
  // ran is the sweep's, and is reported with them.
  for (const measured of measuredByCell) {
    measured.sort((a, b) => a.runIndex - b.runIndex);
  }

  const results: EvalCellResultWithTimings[] = [];
  for (const [index, vars] of cells.entries()) {
    const runs = measuredByCell[index] as EvalRunResult[];
    // The twin of the cell: the one that ended, in this call or in an
    // invocation before. A sweep whose guardrail is on ends no other way.
    let guardrail: EvalGuardrailOutcome;
    if (guardrailOption === false) {
      guardrail = GUARDRAIL_SKIPPED_BY_CALLER;
    } else {
      const twin = twinsOf.get(index);
      if (twin === undefined) {
        throw new Error(
          `runEvalCells: the twin run of the cell ${names[index] ?? ""} ended in no journal`,
        );
      }
      guardrail = twin;
    }
    const twinRan = !("skipped" in guardrail);
    const ledger = evalLedgerOf(vars);

    // The statistics rest on the runs that ended as the cell is meant to
    // end: a committed run in a cell meant to abort, or the reverse, is a
    // failure of the cell, and the suite that reads the report asserts it.
    const targetConfidence =
      options.confidenceLevel ?? vars.confidenceLevel ?? MEDIAN_INTERVAL_LEVEL;
    const measuredRuns = runs.filter((run) =>
      endedAsMeant(run, expectedStatusOf(vars)),
    );
    const statistics: EvalFigures = Object.fromEntries(
      Object.entries(figuresOf(runs, measuredRuns)).map(([figure, values]) => [
        figure,
        statisticsOf(values, targetConfidence),
      ]),
    );
    const achievedConfidence = statistics.totalMs?.interval?.coverage ?? null;
    const targetPct = Number((targetConfidence * 100).toFixed(2));
    const achievedPct =
      achievedConfidence === null
        ? "unavailable (< 2 runs)"
        : `${Number((achievedConfidence * 100).toFixed(2))}%`;
    const median = {
      totalMs: statistics.totalMs?.median ?? 0,
      keysPerSecond: statistics.keysPerSecond?.median ?? 0,
      stageMs: statistics.stageMs?.median ?? 0,
      commitMs: statistics.commitMs?.median ?? 0,
      judgeVerificationMs: statistics.judgeVerificationMs?.median ?? 0,
    };
    // One note per measured run that began under the threshold of the
    // load, in the notes of the cell and in those of its manifest.
    const loadNotes = loadNotesOf(runs, maxLoad);

    const notes: string[] = [
      `ledgers: ${pairDisplayLabel(ledger)} (${ledger}) on real containerized test ledgers (EVM = Foundry anvil 1.5.1 in Docker; Fabric = FabricTestLedgerV1 2.5.6 LevelDB with multi-tenant ares-kv chaincode via PluginLedgerConnectorFabric)`,
      "committee: in-process assembly of endorsements unless memberExecutionMode=multiprocess",
      "audit: verificationMs includes one replay over the independently collected context; blameMs is only the extraction of the blamed member set from that report, not a second replay",
      vars.asset === "token"
        ? "use case: migration tokens - ERC-20 contracts that implement IMigrationCapable; each takes a snapshot the members read against, and is closed by its decommission, proven by a refused transfer"
        : "use case: SATP oracle migration - content-addressed records + nonce migrate",
      twinRan
        ? "timing: process.hrtime.bigint(); phases come from the run's typed events; the invariant guardrail runs in one twin run per cell, outside the timed runs"
        : "timing: process.hrtime.bigint(); phases come from the run's typed events; the invariant guardrail was skipped by the caller (guardrail: false): no twin run checked the invariants of this cell",
      `statistics: ${measuredRuns.length} measured runs after ${warmups} warm-up runs; the median of every figure, its order-statistic confidence interval (target ${targetPct}%, obtained ${achievedPct}) and its coefficient of variation; staging per call with its median and its 95th percentile`,
      `order: the warm-up runs of the sweep ran first and the measured runs after them, each group shuffled under seed ${seed}, so that the runs of a cell did not follow one another`,
      ...(pairMetersTargetGas(ledger) ? [BASELINE_NOTE] : []),
      ...granularityNotesOf(vars),
      `operation log: every event of each run and every call it made to a ledger port, one JSON line per operation, in ${operationLogNames[index]}; a transaction of the escrow is one line when its receipt is read; the warm-up runs are in it under their own names; the run of the guardrail is not`,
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
    if (vars.fault !== undefined) {
      notes.push(faultNoteOf(vars, vars.fault, runs));
    }
    notes.push(...stallNotesOf(timings[index] ?? [], runs), ...loadNotes);

    const reportPath =
      options.writeReport === false
        ? null
        : path.join(reportDir, evalReportFileName(vars));
    const operationLogPath =
      options.writeReport === false
        ? null
        : path.join(reportDir, operationLogNames[index] ?? "");
    if (reportPath !== null) {
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(
        reportPath,
        JSON.stringify(
          {
            meta: {
              generatedAt: new Date().toISOString(),
              useCase:
                vars.asset === "token" ? "migration-token" : "satp-oracle",
              variables: vars,
              // The ledger of the cell, named in every report: the one its
              // variables name, the simulated pair when they name none.
              ledger,
              runs: runsPerCell,
              warmups,
              targetConfidence,
              achievedConfidence,
              seed,
              order,
              // Whether a twin run checked the invariants of the cell.
              guardrail: twinRan,
              operationLog: operationLogNames[index],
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
    const stem = (names[index] ?? "").replace(/\.json$/, "");
    const cellSession =
      sessionsByCell.get(index) ?? options.blockSessions?.get(stem);
    const result: EvalCellResultWithTimings = {
      variables: vars,
      warmups,
      runs,
      order,
      measuredRuns: measuredRuns.length,
      statistics,
      median,
      guardrail,
      reportPath,
      operationLog: operationLogPath,
      notes,
      runTimings: timings[index],
      ...(cellSession === undefined
        ? {}
        : { ledgers: cellSession.manifestLedgers }),
    };
    // The manifest follows the report, and the registry grows by the line of
    // a cell once its report is written: a cell that wrote none has neither.
    if (reportPath !== null) {
      await writeManifest(result, { notes: loadNotes });
      appendRegistry(result);
    }
    results.push(result);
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
