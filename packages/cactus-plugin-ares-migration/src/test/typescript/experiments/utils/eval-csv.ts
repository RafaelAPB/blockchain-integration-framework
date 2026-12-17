/*
 * The reports and the operation logs of a directory of cells as six CSV
 * tables, under csv/ in that directory, for the plots and for any tool
 * that reads a table. runs.csv holds one row per measured run and
 * cells.csv one row per cell, off the reports; calls.csv holds one row
 * per call to a ledger port, receipts.csv one row per transaction of the
 * escrow and events.csv one row per event of the runs, all three off the
 * operation logs; exit.csv holds one row per cell that ran with a fault,
 * off its report, and says how its runs ended: the time the run took to
 * see the fault and to reach its outcome, counted from the arrival of the
 * fault, what it spent before that, whether the exit was clean, and whom
 * the verifier blamed. Every figure of a run in exit.csv is what the
 * reporter measured as the run ran (`fault` of the run in the report):
 * the table counts and sums up, and measures nothing of its own.
 * The warm-up runs are in the three tables that come off the logs, where
 * their name says what they are, and in none of the statistics.
 *
 * A cost in USD stands beside each gas in runs.csv, at the two prices of
 * the evaluation (GAS_PRICE_GWEI and ETH_USD): the prices are here, and
 * nowhere else, and the figure in gas reads the cost the table computed.
 *
 * The logs are streamed, one line at a time, and never held: a cell of
 * many entries writes millions of lines. The tables are written to
 * temporary files and renamed once every line is in them, so that a run
 * that fails midway leaves the tables of the run before whole, and never a
 * table that looks complete and is not.
 *
 * Every table has a fixed order of columns and a header, and follows RFC
 * 4180: a field is quoted when it holds a comma, a double quote or a line
 * break, and a double quote is written twice inside one. A line ends at a
 * line feed. A field with no value is empty: the gas on a target that
 * meters none, the refusal of a call that was answered.
 */

import type { AresRunEvent } from "../../../../main/typescript/protocol/run";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "fs";
import path from "path";

import { ESCROW_ENTRY_POINTS } from "../../../../main/typescript/evidence/operation-log";
import { FaultOfACell, ledgerOf, scopeEntriesOf } from "./experiments";
import {
  EvalFaultError,
  EvalFaultRegime,
  EvalFaultVariant,
  evalFaultPreset,
} from "./eval-faults";
import { filterByCellName } from "./eval-manifest";
import {
  EvalCellResult,
  EvalEnvVariables,
  EvalLedger,
  evalReportFileName,
} from "./eval-reporter";
import {
  MEDIAN_INTERVAL_LEVEL,
  medianIntervalOf,
  medianOf,
  percentileOf,
} from "./eval-statistics";
import { streamLines } from "./json-lines";

/** One measured run of a cell, as a report holds it. */
type EvalRunResult = EvalCellResult["runs"][number];

/** The directory of the tables, in the directory of the reports. */
export const CSV_DIRECTORY_NAME = "csv";

export const RUNS_TABLE = "runs.csv";
export const CALLS_TABLE = "calls.csv";
export const RECEIPTS_TABLE = "receipts.csv";
export const EVENTS_TABLE = "events.csv";
export const CELLS_TABLE = "cells.csv";
export const EXIT_TABLE = "exit.csv";

/**
 * The price of the gas for a cost in USD, in gwei: the evaluation takes it
 * as a constant of its own, so that the gas of a run on the local node,
 * where no market sets a price, reads as a cost. It is 0.061 gwei per gas,
 * read on Etherscan at 09:16 UTC (https://etherscan.io/gastracker).
 */
export const GAS_PRICE_GWEI = 0.061;

/**
 * The price of ether for the same cost, in USD: 1,437 USD per ETH, read on
 * Etherscan at 09:16 UTC (https://etherscan.io/stat/etherprice).
 */
export const ETH_USD = 1_437;

const GWEI_PER_ETH = 1e9;

const USD_PER_GAS = (GAS_PRICE_GWEI / GWEI_PER_ETH) * ETH_USD;

/**
 * What a gas costs in USD at the two prices above; empty for no gas, as on
 * a ledger that meters none. Twelve significant digits drop the noise of
 * the product in floating point, and keep every digit a cost has.
 */
export function usdOf(gas: number | null | undefined): number | null {
  return typeof gas === "number" && Number.isFinite(gas)
    ? Number((gas * USD_PER_GAS).toPrecision(12))
    : null;
}

/**
 * The columns of figures of a run where a gas is followed by what it costs
 * in USD: a column whose name ends in `GasTotal` is followed by the same
 * name ending in `Usd`.
 */
function withUsd(columns: readonly string[]): string[] {
  return columns.flatMap((column) =>
    column.endsWith("GasTotal") ? [column, `${column}Usd`] : [column],
  );
}

/**
 * The values of a run for the columns `withUsd` makes of `columns`, in
 * their order: the value of each field of the source under the column of
 * the same rank, and the price in USD beside a gas. A source the run has
 * none of leaves every column empty, as a gas it has none of leaves its two.
 */
function besideUsd(
  source: object | null | undefined,
  fields: readonly string[],
  columns: readonly string[],
): unknown[] {
  const figures = source as Record<string, unknown> | null | undefined;
  return columns.flatMap((column, at) => {
    const value = figures?.[fields[at] ?? ""] ?? null;
    return column.endsWith("GasTotal")
      ? [value, usdOf(value as number | null)]
      : [value];
  });
}

/** What the tables are written to before they are renamed to their names. */
const PARTIAL_SUFFIX = ".partial";

/** How much text a table holds before it reaches its file. */
const FLUSH_CHARS = 1 << 20;

/** The kinds of the events of a run. The list is held to the events of the run itself: an event added to the run and not here does not compile. */
const EVENT_KINDS = {
  "phase-started": true,
  "phase-finished": true,
  "subphase-started": true,
  "subphase-finished": true,
  "view-accepted": true,
  "view-rejected": true,
  "conflict-resolved": true,
  "plan-endorsed": true,
  "member-absent": true,
  "member-prepared": true,
  "escrow-prepared": true,
  "layer-staged": true,
  "batch-staged": true,
  "checkpoint-recorded": true,
  "member-approved": true,
  "commit-recorded": true,
  aborted: true,
} as const satisfies Record<AresRunEvent["type"], true>;

/** The kinds of the events of a run, in the order the run emits them in a committed run. */
export const EVENT_KIND_LIST: readonly AresRunEvent["type"][] = Object.keys(
  EVENT_KINDS,
) as AresRunEvent["type"][];

/** The kinds of the calls to a ledger port: one line each in calls.csv. */
export const CALL_KINDS = [
  "escrow-call",
  "reader-call",
  "anchor-call",
] as const;

/** The kind of the line of a transaction of the escrow: one line each in receipts.csv. */
export const RECEIPT_KIND = "escrow-receipt";

/**
 * The kind of the line of an answer that came after its budget ended the
 * call: the line of a call, and one row of calls.csv with the calls.
 */
export const LATE_KIND = "late-answer";

/** Every kind of line an operation log holds today. A kind the logs hold that is not here is a column of runs.csv after these, so that no count is lost. */
export const OPERATION_KINDS: readonly string[] = [
  ...EVENT_KIND_LIST,
  ...CALL_KINDS,
  RECEIPT_KIND,
  LATE_KIND,
];

/** The variables of the cell, one column each, after the columns that say which run it is. The fault of a cell and the members at fault are empty for a cell that runs without one, and so is the wait, which the cells the wait sweeps alone name. */
export const VARIABLE_COLUMNS = [
  "direction",
  "asset",
  "keys",
  "contracts",
  "holdersPerContract",
  "committeeSize",
  "quorumSize",
  "migrationGranularity",
  "runs",
  "warmups",
  "seed",
  "conflicts",
  "abortAt",
  "fault",
  "faultyMembers",
  "waitSeconds",
  "ledger",
] as const;

/** The phases whose latency a report gives, in the order of the report. */
const PHASES = [
  "agree",
  "extract",
  "closure",
  "viewCheck",
  "consolidate",
  "endorseCStar",
  "endorseDStar",
  "prepare",
  "stage",
  "verification",
  "approve",
  "approvalRound",
  "commit",
  "decommission",
  "migrationOther",
  "postMigration",
  "total",
] as const satisfies readonly (keyof EvalRunResult["phaseLatencyMs"])[];

const THROUGHPUTS = [
  "keyCount",
  "stagedTxCount",
  "keysPerSecond",
  "stagedTxPerSecond",
] as const satisfies readonly (keyof EvalRunResult["throughputs"])[];

const COSTS = [
  "targetTxCount",
  "targetWrittenBytes",
  "targetGasTotal",
  "sourceSeedTxCount",
] as const satisfies readonly (keyof EvalRunResult["costs"])[];

/**
 * The claims of the users at packed digest, which the driver makes after a
 * committed run, outside the timed window of the run and after its costs
 * were taken (`run.claims`); a field added to the claims and not here does
 * not compile.
 */
const CLAIMS = [
  "count",
  "refused",
  "totalMs",
  "gasTotal",
] as const satisfies readonly (keyof EvalRunResult["claims"])[];

/** The columns of the claims in runs.csv: the name of the claims in front of each figure. */
const CLAIM_COLUMNS = CLAIMS.map((figure) => `claim${capitalized(figure)}`);

const VERIFIER_TIMES = ["judgeVerificationMs", "judgeBlameMs"] as const;

const CONFIGURATION = [
  "cutoffHeight",
  "confirmationBufferDepth",
  "identityMapEntries",
  "nonIdentityMapEntries",
  "remappedMigratedKeys",
  "application",
  "referencePolicy",
  "migratedKeys",
  "referencedKeys",
  "proofFormat",
  "proofFormatExplicit",
] as const;

const AUDIT = [
  "verdictClean",
  "bundleConsistent",
  "auditCoverage",
  "deploymentIdentity",
  "controllerActions",
  "commitObservation",
  "commitPair",
  "targetStateAt",
  "targetStateRead",
  "blameTiming",
] as const;

const CHECKS = ["B1", "B2", "B3", "B4", "B5"] as const;

/** The sizes of what a run leaves behind, in bytes: the accepted views as JSON, the inclusion proof of an entry (its average and its largest), and the evidence bundle the verifier reads. */
const ARTIFACT_SIZES = [
  "authenticatedLogBytes",
  "viewJsonBytes",
  "perKeyProofBytesAvg",
  "perKeyProofBytesMax",
  "evidenceJsonBytes",
] as const satisfies readonly (keyof EvalRunResult["artifactSizes"])[];

/** The single-operator baseline of a run, which a cell on a local node alone takes (eval-baseline.ts); a field added to the baseline and not here does not compile. */
const BASELINE = [
  "latencyMs",
  "entries",
  "txCount",
  "gasTotal",
  "finalStateEqualsScope",
  "tokenLatencyMs",
  "tokenGasTotal",
] as const satisfies readonly (keyof NonNullable<EvalRunResult["baseline"]>)[];

/** The columns of the baseline in runs.csv: the name of the baseline in front of each figure. */
const BASELINE_COLUMNS = BASELINE.map(
  (figure) => `baseline${capitalized(figure)}`,
);

/** The fields of the events of the runs, each a column of events.csv: a row fills those its event carries and leaves the others empty. */
export const EVENT_FIELDS = [
  "phase",
  "readerId",
  "viewRoot",
  "entryCount",
  "reason",
  "detail",
  "conflictKey",
  "chosenReaderId",
  "endorsementCount",
  "dStarDigest",
  "leafCount",
  "depth",
  "memberId",
  "prepareCount",
  "cStarDigest",
  "layerIndex",
  "layerDigest",
  "transactionCount",
  "batchIndex",
  "batchSize",
  "blockRoot",
  "checkpointIndex",
  "processedPrefixDigest",
  "dStar",
  "recordedBy",
  "approvalCount",
  "cStar",
  "cStarEndorsements",
  "dStarEndorsements",
  "finalCheckpoint",
  "keys",
  "members",
] as const;

const EVENT_FIELD_SET: ReadonlySet<string> = new Set(EVENT_FIELDS);

/** What every line of an operation log carries before the fields of its kind. */
const LINE_OWN_FIELDS: ReadonlySet<string> = new Set([
  "seq",
  "timestamp",
  "run",
  "kind",
]);

export const CALLS_COLUMNS = [
  "cell",
  "run",
  "kind",
  "method",
  "member",
  "durationMs",
  "outcome",
  "refusal",
  "failure",
  "evidence",
] as const;

export const RECEIPTS_COLUMNS = [
  "cell",
  "run",
  "entryPoint",
  "transactionHash",
  "status",
  "gasUsed",
  "receiptMs",
] as const;

/** The columns of events.csv: the run, its number, its kind, then the fields of the event, then what the event carries that none of these names. */
export const EVENTS_COLUMNS = [
  "cell",
  "run",
  "seq",
  "kind",
  ...EVENT_FIELDS,
  "extra",
] as const;

/**
 * The columns of cells.csv, one row per cell: the share of its measured
 * runs whose post-conditions hold. A run that aborted holds none of them,
 * so the share of a cell that is meant to abort is 0: what its runs must
 * show instead is in exit.csv, for a cell that runs with a fault.
 */
export const CELLS_COLUMNS = [
  "cell",
  "ledger",
  "level",
  "entries",
  "committeeSize",
  "quorumSize",
  "fault",
  "warmups",
  "runs",
  "committedRuns",
  "abortedRuns",
  "vettedRuns",
  "challengeCount",
  "postConditionsHoldRuns",
  "postConditionsShare",
  "guardrail",
  "totalMsMedian",
  "totalMsLow",
  "totalMsHigh",
  "targetConfidence",
  "achievedConfidence",
] as const;

/** The percentile, in the tables, of the figures that vary between runs. */
const P95 = 0.95;

/**
 * The columns of exit.csv, one row per cell that ran with a fault: the
 * fault and the committee it ran on, then what the catalogue prescribes
 * and how many runs showed it, then the time to see the fault, the time to
 * the outcome and the time of the whole run, then the same cell without
 * the fault, which the time of the run is read against, what was spent,
 * whether the exit was clean, and the blame.
 *
 * Every time and every cost is what the reporter measured as each run ran.
 * A time is the median of the runs that have one, with the 95 percent
 * interval of the median at its sides and the 95th percentile beside it;
 * a cost is the median. The interval is empty when fewer than six runs
 * were measured, as no interval of theirs reaches the level. The time to
 * see the fault and the time to the outcome are counted from the arrival
 * of the fault; the time of the run from the first phase of the run. The
 * overhead is the time of the run less the time of the same cell without
 * the fault, medians against medians, and empty when the directory holds
 * no report of that cell. The gas is empty where the ledger meters none,
 * and the spending of the members at fault where the escrow hands over no
 * receipt of theirs.
 */
export const EXIT_COLUMNS = [
  "cell",
  "ledger",
  "fault",
  "faultyMembers",
  "waitSeconds",
  "committeeSize",
  "quorumSize",
  "level",
  "entries",
  "detection",
  "prescribed",
  "runs",
  "committedRuns",
  "abortedRuns",
  "abortReason",
  "outcomeAsPrescribedRuns",
  "detectedRuns",
  "detectionMsMedian",
  "detectionMsLow",
  "detectionMsHigh",
  "detectionMsConfidence",
  "detectionMsP95",
  "exitMsMedian",
  "exitMsLow",
  "exitMsHigh",
  "exitMsConfidence",
  "exitMsP95",
  "runMsMedian",
  "runMsLow",
  "runMsHigh",
  "runMsConfidence",
  "faultFreeMsMedian",
  "faultFreeMsLow",
  "faultFreeMsHigh",
  "faultFreeMsConfidence",
  "overheadMs",
  "txBeforeOutcomeMedian",
  "gasBeforeOutcomeMedian",
  "faultyMemberTxMedian",
  "faultyMemberGasMedian",
  "writtenBytesBeforeOutcomeMedian",
  "cleanExitRuns",
  "blame",
  "blameAsPrescribedRuns",
  "blamedMembers",
  "blamedMembersMedian",
  "regime",
] as const;

/** The first letter of a name in upper case. */
function capitalized(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** A kind or a phase as a column reads: its parts in camel case, `escrow-call` as `escrowCall`. */
function identifierOf(name: string): string {
  return name
    .split("-")
    .map((part, index) => (index === 0 ? part : capitalized(part)))
    .join("");
}

/** The columns of runs.csv: the run, the variables of its cell, its phases, its throughputs, its costs with the price in USD of their gas, the gas of each entry point of the escrow, the claims of the users with the price of their gas, the verifier, the sizes of its artifacts, its baseline (empty where the run took none), and its operations counted by kind; `furtherKinds` are kinds the reports hold beyond the known ones. */
export function runsColumns(furtherKinds: readonly string[] = []): string[] {
  return [
    "cell",
    "run",
    "runIndex",
    "status",
    "vetted",
    "challengeCount",
    ...VARIABLE_COLUMNS,
    ...CONFIGURATION,
    ...PHASES.map((phase) => `${phase}Ms`),
    ...THROUGHPUTS,
    ...withUsd(COSTS),
    "deploymentGas",
    "deploymentTxHash",
    ...ESCROW_ENTRY_POINTS.map((entryPoint) => `gas${capitalized(entryPoint)}`),
    ...withUsd(CLAIM_COLUMNS),
    ...VERIFIER_TIMES,
    ...AUDIT,
    ...CHECKS.flatMap((check) => [`${check}Status`, `${check}Members`]),
    ...ARTIFACT_SIZES,
    "peakRssBytes",
    "batchSize",
    "duplicateStagingCallers",
    "stagingCallers",
    "viewCheck",
    "mandatoryViewCheckMs",
    "furtherViewCheckMs",
    "memberExtractMinMs",
    "memberExtractMedianMs",
    "memberExtractMaxMs",
    "memberExecutionMode",
    "messageDelayMs",
    "mpMessagesSent",
    "mpBytesSent",
    "mpRounds",
    "mpMemberCpuMs",
    "mpMemberPeakRssBytes",
    ...withUsd(BASELINE_COLUMNS),
    ...OPERATION_KINDS.map((kind) => `ops${capitalized(identifierOf(kind))}`),
    ...furtherKinds.map((kind) => `ops${capitalized(identifierOf(kind))}`),
  ];
}

/** One field of a CSV table as it is written: RFC 4180. */
export function csvField(value: unknown): string {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else if (typeof value === "number") {
    // A number that is not one (NaN, an infinity) has no place in a table.
    text = Number.isFinite(value) ? String(value) : "";
  } else if (value === null || value === undefined) {
    text = "";
  } else if (typeof value === "boolean") {
    text = value ? "true" : "false";
  } else {
    text = JSON.stringify(value) ?? "";
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One row of a CSV table: its fields separated by commas, closed by a line feed. */
export function csvRow(values: readonly unknown[]): string {
  return `${values.map(csvField).join(",")}\n`;
}

/** Writes a block of a file from a position, and returns how many bytes it wrote: the writeSync of fs. */
export type SyncWriter = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
) => number;

/** A CSV table being written: its header first, then its rows, each reaching the file in the order it was written. */
export class CsvTable {
  public rows = 0;

  private readonly fd: number;
  private lines: string[] = [];
  private heldChars = 0;

  constructor(
    /** The file the table is written to. */
    readonly file: string,
    /** The columns of the table, in their order; the header. */
    readonly columns: readonly string[],
    /** How bytes reach the file; the writeSync of fs when omitted. */
    private readonly write: SyncWriter = writeSync,
  ) {
    this.fd = openSync(file, "w");
    this.hold(columns);
  }

  /** Writes a row: one value per column, in the order of the columns. */
  public writeRow(values: readonly unknown[]): void {
    if (values.length !== this.columns.length) {
      throw new Error(
        `${path.basename(this.file)}: a row has ${this.columns.length} values, one per column, and got ${values.length}`,
      );
    }
    this.hold(values);
    this.rows += 1;
  }

  /** Writes what the table holds and closes its file. */
  public close(): void {
    this.flush();
    closeSync(this.fd);
  }

  private hold(values: readonly unknown[]): void {
    const line = csvRow(values);
    this.lines.push(line);
    this.heldChars += line.length;
    if (this.heldChars >= FLUSH_CHARS) {
      this.flush();
    }
  }

  private flush(): void {
    if (this.lines.length === 0) {
      return;
    }
    const bytes = Buffer.from(this.lines.join(""), "utf8");
    this.lines = [];
    this.heldChars = 0;
    // A write may stop short of the block: the rest is written from where
    // it stopped, until the whole block is in the file.
    let at = 0;
    while (at < bytes.length) {
      const written = this.write(this.fd, bytes, at, bytes.length - at);
      if (written <= 0) {
        throw new Error(`${this.file}: the file took no more of the table`);
      }
      at += written;
    }
  }
}

/** A report in the directory of the reports, with the variables of its cell as it ran and its measured runs. */
export interface CellReport {
  /** The name of the cell: the stem of the name of its report. */
  readonly cell: string;
  /** The file of the report. */
  readonly file: string;
  /** The file of the operations of the runs of the cell. */
  readonly operationLogFile: string;
  readonly variables: EvalEnvVariables;
  readonly runs: readonly EvalRunResult[];
  /** What the report says of the guarded twin run of the cell, as it holds it; `guardrailOfReport` reads it. */
  readonly guardrail: unknown;
}

/** The part of a report the tables read. */
interface ReportShape {
  readonly meta?: {
    readonly variables?: EvalEnvVariables;
    readonly operationLog?: unknown;
    readonly runs?: unknown;
    readonly warmups?: unknown;
    readonly targetConfidence?: unknown;
  };
  readonly runs?: EvalRunResult[];
  readonly guardrail?: unknown;
}

/**
 * The fault a cell runs with, as the variables of its report name it, or
 * null for a cell that runs without one. The campaign writes it as one
 * object under `fault`: the id of the fault in the catalogue, the number
 * of members at fault, and the bounded wait of the run in seconds for the
 * cells that sweep the wait.
 */
export function faultOfVariables(
  variables: EvalEnvVariables,
): FaultOfACell | null {
  const named = (variables as { readonly fault?: unknown }).fault;
  return named === undefined || named === null ? null : (named as FaultOfACell);
}

/**
 * What a report says of the guardrail of its cell: `checked` when a twin
 * run checked its invariants, `skipped` when the caller turned the
 * guardrail off, and empty when the report says nothing of it.
 */
export function guardrailOfReport(value: unknown): "checked" | "skipped" | "" {
  if (typeof value !== "object" || value === null) {
    return "";
  }
  return "skipped" in value && value.skipped === true ? "skipped" : "checked";
}

/**
 * The reports of a directory of reports, by name: every JSON file that is
 * a report (its variables and its runs) and not a manifest, a state or
 * another JSON file of the directory. A report whose log the sweep before
 * it did not name has it beside it, under the name of the cell.
 */
export function listCellReports(reportDir: string): readonly CellReport[] {
  let entries;
  try {
    entries = readdirSync(reportDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const reports: CellReport[] = [];
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".json") ||
      entry.name.endsWith(".manifest.json")
    ) {
      continue;
    }
    const file = path.join(reportDir, entry.name);
    const report = JSON.parse(readFileSync(file, "utf8")) as ReportShape;
    const meta = report.meta;
    const variables = meta?.variables;
    if (variables === undefined || !Array.isArray(report.runs)) {
      continue;
    }
    const cell = entry.name.replace(/\.json$/, "");
    // The reports are taken by name.
    reports.push({
      cell,
      file,
      operationLogFile: path.join(
        reportDir,
        typeof meta?.operationLog === "string"
          ? meta.operationLog
          : `${cell}.operations.jsonl`,
      ),
      // The runs and the warm-ups of a cell are those its report says it
      // was given: the options of a cell override the two in its variables.
      variables: {
        ...variables,
        ...(typeof meta?.runs === "number" ? { runs: meta.runs } : {}),
        ...(typeof meta?.warmups === "number" ? { warmups: meta.warmups } : {}),
        ...(typeof meta?.targetConfidence === "number"
          ? { confidenceLevel: meta.targetConfidence }
          : {}),
      },
      runs: report.runs,
      guardrail: report.guardrail,
    });
  }
  return reports.sort((a, b) => a.cell.localeCompare(b.cell));
}

/** What the tables hold of one cell: its name, its ledger, a row per measured run, per call, per receipt and per event, and its row of the exit table when it ran with a fault. */
export interface CellTableCounts {
  readonly cell: string;
  readonly ledger: EvalLedger;
  readonly runs: number;
  readonly calls: number;
  readonly receipts: number;
  readonly events: number;
  /** 1 for a cell that ran with a fault, whose row is in exit.csv; 0 for another. */
  readonly exit: number;
}

/** The tables written: their directory, and what each holds. */
export interface CsvTables {
  readonly directory: string;
  readonly cells: readonly CellTableCounts[];
}

/** One line of an operation log as it is read: what every line carries, and the fields of its kind. */
type LogLine = Record<string, unknown>;

/** The values of the variables of a cell, in the order of the columns: the level and the ledger are written as they take effect, packed and simulated when the cell names none; the fault, the members at fault and the wait are empty for a cell without a fault, and the wait for a cell that names none. */
function variableValues(variables: EvalEnvVariables): unknown[] {
  const fault = faultOfVariables(variables);
  return [
    variables.direction,
    variables.asset ?? "oracle",
    variables.keys,
    variables.contracts,
    variables.holdersPerContract,
    variables.committeeSize,
    variables.quorumSize,
    variables.migrationGranularity ?? "packed",
    variables.runs,
    variables.warmups,
    variables.seed,
    variables.conflicts,
    variables.abortAt,
    fault?.id,
    fault?.faultyMembers,
    fault?.waitSeconds,
    ledgerOf(variables),
  ];
}

/** The level of a cell as its variables make it: packed when they name none. */
function levelOf(variables: EvalEnvVariables): string {
  return variables.migrationGranularity ?? "packed";
}

/** The row of a cell in cells.csv: what its runs ended in, and how many of them hold the post-conditions of its level. */
function cellValues(
  report: CellReport,
  confidenceOverride?: number,
): unknown[] {
  const { variables, runs } = report;
  const held = runs.filter((run) => run.postConditionsOfLevelHold).length;
  const targetConfidence =
    confidenceOverride ?? variables.confidenceLevel ?? MEDIAN_INTERVAL_LEVEL;
  const totals = runs.map((run) => run.phaseLatencyMs.total);
  const totalInterval = medianIntervalOf(totals, targetConfidence);
  return [
    report.cell,
    ledgerOf(variables),
    levelOf(variables),
    scopeEntriesOf(variables),
    variables.committeeSize,
    variables.quorumSize,
    faultOfVariables(variables)?.id,
    variables.warmups,
    runs.length,
    runs.filter((run) => run.status === "committed").length,
    runs.filter((run) => run.status === "aborted").length,
    runs.length && runs.every((run) => typeof run.vetted === "boolean")
      ? runs.filter((run) => run.vetted).length
      : "unavailable",
    runs.length && runs.every((run) => Number.isInteger(run.challengeCount))
      ? runs.reduce((sum, run) => sum + run.challengeCount, 0)
      : "unavailable",
    held,
    runs.length === 0 ? null : Number((held / runs.length).toFixed(4)),
    guardrailOfReport(report.guardrail),
    totals.length === 0 ? null : medianOf(totals),
    totalInterval?.low ?? null,
    totalInterval?.high ?? null,
    targetConfidence,
    totalInterval === null
      ? null
      : Number(totalInterval.coverage.toPrecision(12)),
  ];
}

/** The row of one measured run of a cell. */
function runValues(
  cell: string,
  report: CellReport,
  run: EvalRunResult,
  kinds: readonly string[],
): unknown[] {
  const { phaseLatencyMs, throughputs, costs, judge, artifactSizes } = run;
  return [
    cell,
    `${cell}/run-${run.runIndex}`,
    run.runIndex,
    run.status,
    run.vetted ?? "unavailable",
    run.challengeCount ?? "unavailable",
    ...variableValues(report.variables),
    ...CONFIGURATION.map((column) => {
      const value = run.configuration?.[column];
      return value === null ? "implicit" : value ?? "unavailable";
    }),
    ...PHASES.map((phase) =>
      phase === "closure" ||
      phase === "viewCheck" ||
      phase === "prepare" ||
      phase === "verification" ||
      phase === "decommission" ||
      phase === "postMigration"
        ? phaseLatencyMs[phase] ?? "unavailable"
        : phaseLatencyMs[phase],
    ),
    throughputs.keyCount,
    throughputs.stagedTxCount,
    throughputs.keysPerSecond,
    throughputs.stagedTxPerSecond,
    ...besideUsd(costs, COSTS, COSTS),
    costs.deploymentGas ?? "unavailable",
    costs.deploymentTxHash ?? "unavailable",
    ...ESCROW_ENTRY_POINTS.map(
      (entryPoint) => costs.targetGasByMethod?.[entryPoint] ?? null,
    ),
    // A report the reporter wrote before it counted the claims of the
    // users leaves their columns empty, as a run of another level does,
    // which claims nothing.
    ...besideUsd(run.claims, CLAIMS, CLAIM_COLUMNS),
    judge.verificationMs,
    judge.blameMs,
    // Historical verdictClean was bundle-only. It is not a strict verdict;
    // no missing check, set of members or observation can be reconstructed.
    ...AUDIT.map((column) =>
      judge.checks ? judge[column] ?? "unavailable" : "unavailable",
    ),
    ...CHECKS.flatMap((name) => {
      const check = judge.checks?.[name];
      return [check?.status ?? "unavailable", check?.members ?? "unavailable"];
    }),
    ...ARTIFACT_SIZES.map((size) =>
      size === "authenticatedLogBytes"
        ? artifactSizes[size] ?? "unavailable"
        : artifactSizes[size],
    ),
    run.peakRssBytes ?? "unavailable",
    report.variables.batchSize ?? report.variables.stageBatchSize ?? 16,
    report.variables.duplicateStagingCallers === true,
    report.variables.stagingCallers ?? 1,
    report.variables.viewCheck ?? "default",
    run.viewCheckTimings?.mandatoryViewCheckMs ?? "",
    run.viewCheckTimings?.furtherViewCheckMs ?? "",
    run.viewCheckTimings?.memberExtractMinMs ?? "",
    run.viewCheckTimings?.memberExtractMedianMs ?? "",
    run.viewCheckTimings?.memberExtractMaxMs ?? "",
    report.variables.memberExecutionMode ?? "in-process",
    report.variables.messageDelayMs ?? 0,
    run.multiprocess?.messagesSent ?? "",
    run.multiprocess?.bytesSent ?? "",
    run.multiprocess?.rounds ?? "",
    run.multiprocess
      ? Number(
          (
            run.multiprocess.memberCpuUserMs +
            run.multiprocess.memberCpuSystemMs
          ).toFixed(3),
        )
      : "",
    run.multiprocess?.memberPeakRssBytes ?? "",
    // A run without a baseline (every run on the simulated pair) leaves
    // its columns empty.
    ...besideUsd(run.baseline, BASELINE, BASELINE_COLUMNS),
    ...kinds.map((kind) =>
      (kind === "subphase-started" || kind === "subphase-finished") &&
      run.phaseLatencyMs.closure === undefined
        ? "unavailable"
        : run.operations[kind] ?? 0,
    ),
  ];
}

/** What an event line carries that no column of events.csv names, as JSON; empty when it carries nothing of the kind. */
function extraOf(line: LogLine): string {
  const extra = Object.entries(line).filter(
    ([field]) => !LINE_OWN_FIELDS.has(field) && !EVENT_FIELD_SET.has(field),
  );
  return extra.length === 0 ? "" : JSON.stringify(Object.fromEntries(extra));
}

/** Parses one line of an operation log; a line that is not JSON is an error that names the file. */
function parseLine(file: string, line: string): LogLine {
  try {
    return JSON.parse(line) as LogLine;
  } catch {
    throw new Error(
      `the operation log ${file} holds a line that is not JSON: ${line.slice(0, 120)}`,
    );
  }
}

// ---- The exit table ----------------------------------------------------------

/** The fault of a report as the catalogue holds it: what it prescribes for the outcome and for the blame, and the mark by which a run shows the fault. */
interface FaultOfTheReport {
  readonly fault: FaultOfACell;
  readonly regime: EvalFaultRegime;
  readonly prescribed: EvalFaultVariant["prescribed"];
  readonly blame: EvalFaultVariant["blame"];
  readonly detection: string;
}

/**
 * The fault a report names, with what the catalogue prescribes for it.
 * The members at fault are the last of the committee, as the builder of
 * the faults takes them, and a forged view names as many of the first.
 * A report is refused, by name, whose fault is not of the catalogue, whose
 * members at fault exceed the bound of its preset, or whose runs
 * say nothing of their fault: every figure of its row would mean nothing,
 * since the row holds what the reporter measured of each run as it ran.
 */
function faultOfReport(report: CellReport): FaultOfTheReport | null {
  const fault = faultOfVariables(report.variables);
  if (fault === null) {
    return null;
  }
  const name = path.basename(report.file);
  const { committeeSize, quorumSize } = report.variables;
  let preset: ReturnType<typeof evalFaultPreset>;
  try {
    if (typeof fault !== "object") {
      throw new EvalFaultError(
        `its fault is ${JSON.stringify(fault)}, and not an object with an id`,
      );
    }
    preset = evalFaultPreset(
      fault.id,
      committeeSize,
      quorumSize,
      fault.faultyMembers,
    );
  } catch (error) {
    throw new Error(
      `${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // A report holds its measured runs in their order; a report the reporter
  // wrote before it measured the faults has none of it under any run.
  const mute = report.runs.findIndex((run) => (run.fault ?? null) === null);
  if (mute !== -1) {
    throw new Error(
      `${name}: its measured run ${mute + 1} of ${report.runs.length} says nothing of the fault of its cell; the reporter that wrote the report measured none`,
    );
  }
  const { variant, regime } = preset;
  return {
    fault,
    regime,
    prescribed: variant.prescribed,
    blame: variant.blame,
    detection: variant.detection.kind,
  };
}

/**
 * The report in the directory of the same cell without its fault: the
 * reference the time of the runs of the fault is read against. Undefined
 * when the directory holds no report of that cell; it is looked for among
 * every report of the directory, whether or not the filter keeps it.
 */
function faultFreeReportOf(
  report: CellReport,
  byCell: ReadonlyMap<string, CellReport>,
): CellReport | undefined {
  return byCell.get(
    evalReportFileName({ ...report.variables, fault: undefined }).replace(
      /\.json$/,
      "",
    ),
  );
}

/** What one measured run of a cell with a fault showed of the fault: what the reporter measured as the run ran, and the time of the whole run. */
interface ExitRun {
  readonly committed: boolean;
  readonly abortReason: string | null;
  /** Whether the run ended as the catalogue prescribes: committed, aborted, or either when the wait decides. */
  readonly asPrescribed: boolean;
  /** How long after the fault arrived the run first showed that it saw it; null when the fault left no mark in the run. */
  readonly detectionMs: number | null;
  /** How long after the fault arrived the run reached its outcome; null when nothing of the fault arrived before the run was over. */
  readonly exitMs: number | null;
  /** The time of the whole run, from its first phase to its outcome. */
  readonly runMs: number;
  /** The transactions the run sent to the escrow, a reverted one and one that landed after the run included. */
  readonly txCount: number;
  readonly gasTotal: number | null;
  /** What the members at fault spent in their own name on the escrow; null where the escrow hands over no receipt of theirs. */
  readonly faultyTxCount: number | null;
  readonly faultyGasTotal: number | null;
  readonly writtenBytes: number;
  /**
   * Whether the exit of the run is clean: it ended as prescribed, by the
   * exit the catalogue prescribes, left the escrow as its outcome must
   * leave it, showed the mark of its fault when the run must show it, and
   * left nothing of itself pending once it was over.
   */
  readonly cleanExit: boolean;
  /** Whether the verifier named exactly the members the catalogue says it must name for the fault, and nobody else. */
  readonly blameExact: boolean;
  /** The members the verifier named, in its order. */
  readonly blame: readonly string[];
}

/** What one measured run of a cell with a fault showed of the fault, read off what the reporter recorded under `fault` in its result. `faultOfReport` refused a report with a run that carries none. */
function exitRunOf(run: EvalRunResult): ExitRun {
  const shown = run.fault ?? null;
  if (shown === null) {
    throw new Error(
      `the measured run ${run.runIndex + 1} says nothing of the fault of its cell`,
    );
  }
  return {
    committed: run.status === "committed",
    abortReason: run.abort?.reason ?? null,
    asPrescribed: shown.asPrescribed,
    detectionMs: shown.detectionMs,
    exitMs: shown.exitMs,
    runMs: run.phaseLatencyMs.total,
    txCount: shown.txCount,
    gasTotal: shown.gasTotal,
    faultyTxCount: shown.faultyMemberTxCount,
    faultyGasTotal: shown.faultyMemberGasTotal,
    writtenBytes: run.costs.targetWrittenBytes,
    cleanExit: shown.cleanExit,
    blameExact: shown.blameExact,
    blame: shown.blame,
  };
}

/** The numbers of a list that are not null: a figure every run need not have, as the detection of a delay the run commits under. */
function someOf(values: readonly (number | null)[]): number[] {
  return values.filter((value): value is number => value !== null);
}

/**
 * A time over the runs that have it: its median, and the low and the high
 * of the interval of its median. Three empty fields when no run has it: a
 * zero would say the run took no time.
 */
function timeOf(
  values: readonly (number | null)[],
  targetConfidence: number,
): unknown[] {
  const some = someOf(values);
  const interval = medianIntervalOf(some, targetConfidence);
  return [
    some.length === 0 ? null : medianOf(some),
    interval?.low ?? null,
    interval?.high ?? null,
    interval === null ? null : Number(interval.coverage.toPrecision(12)),
  ];
}

/**
 * The members the verifier named over the runs: each set of names with
 * the number of runs that named it, the set first named coming first, and
 * `nobody` for the empty set. One set for every run reads `M4 (20)`.
 */
function blameOf(runs: readonly ExitRun[]): string {
  const sets: { readonly names: readonly string[]; runs: number }[] = [];
  for (const run of runs) {
    const set = sets.find(
      (held) => held.names.join(";") === run.blame.join(";"),
    );
    if (set === undefined) {
      sets.push({ names: run.blame, runs: 1 });
    } else {
      set.runs += 1;
    }
  }
  return sets
    .map(
      ({ names, runs: count }) =>
        `${names.length === 0 ? "nobody" : names.join(";")} (${count})`,
    )
    .join(" | ");
}

/**
 * The row of a cell in exit.csv: its fault on its committee, what the
 * catalogue prescribes, and what its measured runs showed of it as the
 * reporter measured them, each time against the same cell without the
 * fault when the directory holds it.
 */
function exitValues(
  report: CellReport,
  fault: FaultOfTheReport,
  reference: CellReport | undefined,
  confidenceOverride?: number,
): unknown[] {
  const { variables } = report;
  const targetConfidence =
    confidenceOverride ?? variables.confidenceLevel ?? MEDIAN_INTERVAL_LEVEL;
  const runs = report.runs.map(exitRunOf);
  const of = (figure: (run: ExitRun) => number | null): number[] =>
    someOf(runs.map(figure));
  // A figure no run has is an empty field, as the gas on a ledger that
  // meters none: not a zero.
  const median = (figure: (run: ExitRun) => number | null): unknown => {
    const some = of(figure);
    return some.length === 0 ? null : medianOf(some);
  };
  const committed = runs.filter((run) => run.committed);
  const aborted = runs.filter((run) => !run.committed);
  const detection = timeOf(
    runs.map((run) => run.detectionMs),
    targetConfidence,
  );
  const exit = timeOf(
    runs.map((run) => run.exitMs),
    targetConfidence,
  );
  const whole = timeOf(
    runs.map((run) => run.runMs),
    targetConfidence,
  );
  const faultFree = timeOf(
    (reference?.runs ?? []).map((run) => run.phaseLatencyMs.total),
    targetConfidence,
  );
  const runMs = whole[0];
  const faultFreeMs = faultFree[0];
  return [
    report.cell,
    ledgerOf(variables),
    fault.fault.id,
    fault.fault.faultyMembers,
    fault.fault.waitSeconds ?? null,
    variables.committeeSize,
    variables.quorumSize,
    levelOf(variables),
    scopeEntriesOf(variables),
    fault.detection,
    fault.prescribed,
    runs.length,
    committed.length,
    aborted.length,
    aborted[0]?.abortReason ?? null,
    runs.filter((run) => run.asPrescribed).length,
    runs.filter((run) => run.detectionMs !== null).length,
    ...detection,
    percentileOf(
      of((run) => run.detectionMs),
      P95,
    ),
    ...exit,
    percentileOf(
      of((run) => run.exitMs),
      P95,
    ),
    ...whole,
    ...faultFree,
    // Twelve significant digits drop the noise of the difference in
    // floating point, as they do for a cost.
    typeof runMs === "number" && typeof faultFreeMs === "number"
      ? Number((runMs - faultFreeMs).toPrecision(12))
      : null,
    median((run) => run.txCount),
    median((run) => run.gasTotal),
    median((run) => run.faultyTxCount),
    median((run) => run.faultyGasTotal),
    median((run) => run.writtenBytes),
    runs.filter((run) => run.cleanExit).length,
    fault.blame,
    runs.filter((run) => run.blameExact).length,
    blameOf(runs),
    median((run) => run.blame.length),
    fault.regime,
  ];
}

export interface WriteCsvTablesOptions {
  /** The directory of the reports. */
  readonly reportDir: string;
  /** A text the name of a cell must contain for the cell to be in the tables; every cell when empty or omitted. */
  readonly only?: string;
  /** Optional target confidence level in (0, 1) overriding report defaults. */
  readonly confidence?: number;
}

/**
 * Writes the six tables of the reports of a directory under csv/ in it,
 * from the reports and from their operation logs, and returns what each
 * table holds. The faults of the reports are read before any table is
 * opened, so that a report whose fault cannot be read leaves the tables of
 * the run before as they were. An error on the way (a report without its
 * log, a line that is not JSON) leaves no table behind either.
 */
export async function writeCsvTables(
  options: WriteCsvTablesOptions,
): Promise<CsvTables> {
  const reportDir = path.resolve(options.reportDir);
  const only = options.only ?? "";
  const every = listCellReports(reportDir);
  const reports = filterByCellName(every, (report) => report.cell, only);
  if (reports.length === 0) {
    throw new Error(
      `writeCsvTables: no report in ${reportDir} is named with "${only}"`,
    );
  }
  // A kind the reports count that no list knows is a column after the
  // known ones, so that the count is not lost.
  const furtherKinds = [
    ...new Set(
      reports.flatMap((report) =>
        report.runs.flatMap((run) => Object.keys(run.operations)),
      ),
    ),
  ]
    .filter((kind) => !OPERATION_KINDS.includes(kind))
    .sort();
  // The fault of every report that names one, read against the committee
  // of its cell, and the report of the same cell without the fault.
  const byCell = new Map(every.map((report) => [report.cell, report]));
  const faults = reports.map(faultOfReport);
  const references = reports.map((report) => faultFreeReportOf(report, byCell));

  const directory = path.join(reportDir, CSV_DIRECTORY_NAME);
  mkdirSync(directory, { recursive: true });
  const runs = new CsvTable(
    path.join(directory, `${RUNS_TABLE}${PARTIAL_SUFFIX}`),
    runsColumns(furtherKinds),
  );
  const calls = new CsvTable(
    path.join(directory, `${CALLS_TABLE}${PARTIAL_SUFFIX}`),
    CALLS_COLUMNS,
  );
  const receipts = new CsvTable(
    path.join(directory, `${RECEIPTS_TABLE}${PARTIAL_SUFFIX}`),
    RECEIPTS_COLUMNS,
  );
  const events = new CsvTable(
    path.join(directory, `${EVENTS_TABLE}${PARTIAL_SUFFIX}`),
    EVENTS_COLUMNS,
  );
  const cells = new CsvTable(
    path.join(directory, `${CELLS_TABLE}${PARTIAL_SUFFIX}`),
    CELLS_COLUMNS,
  );
  const exit = new CsvTable(
    path.join(directory, `${EXIT_TABLE}${PARTIAL_SUFFIX}`),
    EXIT_COLUMNS,
  );
  const tables = [runs, calls, receipts, events, cells, exit];
  const kinds = [...OPERATION_KINDS, ...furtherKinds];
  const counts: CellTableCounts[] = [];

  try {
    for (const [at, report] of reports.entries()) {
      const cell = report.cell;
      const fault = faults[at] ?? null;
      cells.writeRow(cellValues(report, options.confidence));
      for (const run of report.runs) {
        runs.writeRow(runValues(cell, report, run, kinds));
      }
      const before = {
        calls: calls.rows,
        receipts: receipts.rows,
        events: events.rows,
      };
      await streamLines(report.operationLogFile, (line) => {
        const logged = parseLine(report.operationLogFile, line);
        const run = logged.run;
        const kind = logged.kind;
        // A late answer is the end of a call: it is a row of the calls, like the line that reported the call as expired.
        if (
          (CALL_KINDS as readonly unknown[]).includes(kind) ||
          kind === LATE_KIND
        ) {
          calls.writeRow([
            cell,
            run,
            kind,
            logged.method,
            logged.member,
            logged.durationMs,
            logged.outcome,
            logged.refusal,
            logged.failure,
            logged.evidence,
          ]);
        } else if (kind === RECEIPT_KIND) {
          receipts.writeRow([
            cell,
            run,
            logged.entryPoint,
            logged.transactionHash,
            logged.status,
            logged.gasUsed,
            logged.receiptMs,
          ]);
        } else {
          events.writeRow([
            cell,
            run,
            logged.seq,
            kind,
            ...EVENT_FIELDS.map((field) => logged[field]),
            extraOf(logged),
          ]);
        }
      });
      if (fault !== null) {
        exit.writeRow(
          exitValues(
            report,
            fault,
            references[at] ?? undefined,
            options.confidence,
          ),
        );
      }
      counts.push({
        cell,
        ledger: ledgerOf(report.variables),
        runs: report.runs.length,
        calls: calls.rows - before.calls,
        receipts: receipts.rows - before.receipts,
        events: events.rows - before.events,
        exit: fault === null ? 0 : 1,
      });
    }
  } catch (error) {
    for (const table of tables) {
      table.close();
      // The partial tables are this run's alone: removing them touches
      // no table of a run before.
      rmSync(table.file, { force: true });
    }
    throw error;
  }
  for (const table of tables) {
    table.close();
    renameSync(
      table.file,
      table.file.slice(0, table.file.length - PARTIAL_SUFFIX.length),
    );
  }
  return { directory, cells: counts };
}

/** What the script of the tables was asked for. */
export interface PostProcessArguments {
  /** The directory of the reports; the directory of the reports of the repository when omitted. */
  readonly reportDir: string;
  /** A text the name of a cell must contain; every cell when omitted. */
  readonly only: string;
  /** Optional target confidence level in (0, 1); omitted uses 0.95 / report default. */
  readonly confidence?: number;
}

/** How the script of the tables is called, as it says so when it is called otherwise. */
export const POST_PROCESS_USAGE =
  "usage: post-process.ts [--report-dir <dir>] [--only <text>] [--confidence <level>]";

/** Reads the arguments of the script; an unknown argument, or one without its value, is an error that shows how the script is called. */
export function parsePostProcessArguments(
  argv: readonly string[],
  defaults: { readonly reportDir: string },
): PostProcessArguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] as string;
    const value = argv[index + 1];
    if (
      flag !== "--report-dir" &&
      flag !== "--only" &&
      flag !== "--confidence"
    ) {
      throw new Error(`${POST_PROCESS_USAGE}\n\nunknown argument ${flag}`);
    }
    if (value === undefined) {
      throw new Error(`${POST_PROCESS_USAGE}\n\n${flag} needs a value`);
    }
    values.set(flag, value);
  }
  const confRaw = values.get("--confidence");
  let confidence: number | undefined;
  if (confRaw !== undefined) {
    const parsed = Number(confRaw);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
      throw new Error(
        `${POST_PROCESS_USAGE}\n\n--confidence must lie in (0, 1), got ${confRaw}`,
      );
    }
    confidence = parsed;
  }
  return {
    reportDir: values.get("--report-dir") ?? defaults.reportDir,
    only: values.get("--only") ?? "",
    ...(confidence === undefined ? {} : { confidence }),
  };
}

/** The tables written and what each holds, as a table per CSV table and then one per cell. */
export function formatTablesSummary(tables: CsvTables): string {
  const total = (
    of: "runs" | "calls" | "receipts" | "events" | "exit",
  ): number => tables.cells.reduce((sum, cell) => sum + cell[of], 0);
  const lines = [
    "| Table | Rows |",
    "|---|---|",
    `| ${RUNS_TABLE} | ${total("runs")} |`,
    `| ${CALLS_TABLE} | ${total("calls")} |`,
    `| ${RECEIPTS_TABLE} | ${total("receipts")} |`,
    `| ${EVENTS_TABLE} | ${total("events")} |`,
    `| ${CELLS_TABLE} | ${tables.cells.length} |`,
    `| ${EXIT_TABLE} | ${total("exit")} |`,
    "",
    "| Cell | Ledger | Runs | Calls | Receipts | Events | Exit |",
    "|---|---|---|---|---|---|---|",
    ...tables.cells.map(
      (cell) =>
        `| ${cell.cell} | ${cell.ledger} | ${cell.runs} | ${cell.calls} | ${cell.receipts} | ${cell.events} | ${cell.exit} |`,
    ),
    "",
    `The tables are in ${tables.directory}.`,
  ];
  return `${lines.join("\n")}\n`;
}
