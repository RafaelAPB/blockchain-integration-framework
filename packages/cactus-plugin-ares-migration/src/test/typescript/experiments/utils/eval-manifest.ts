/*
 * The manifest of a cell, and the journal of a sweep: what was measured,
 * where, and under what the machine stood.
 *
 * The manifest of a cell is one JSON file beside its report and named
 * after it, which says what was measured and where. The report says what
 * the figures are; the manifest says of what code, on what machine and in
 * what order of runs, so that two reports of one cell are told apart by
 * cause and not only by date: the variables of the cell, the order of its
 * sweep, the software and the hardware of the run, one entry per run, the
 * warm-up runs included, and the load of the machine around each of them.
 *
 * The manifest is written when the report is, from the result of the cell.
 * The runs are best read off what the reporter observed as it ran them
 * (EvalRunTiming); a result that does not carry it is read off the
 * operation log of the cell instead, where every line names its run and
 * says when it was logged.
 *
 * The journal of a sweep is one file of JSON lines beside the reports of
 * its cells, which grows by one line as each run of the sweep ends: what
 * the run measured, how long its slot took, and where its lines end in the
 * operation log of its cell. A sweep whose chunk is spent, or whose
 * process was killed, is taken up from its journal by the invocation that
 * follows, after the run that ended last; a run that was in flight is
 * measured again. The journal opens with what the sweep must be resumed
 * under: the fingerprint of the code and the digest of the options it
 * began with. A different code or different options starts the sweep again
 * from its first run, and the journal is kept aside.
 */

import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "fs";
import path from "path";

import {
  HardwareEnvironment,
  readHardware,
  readSoftware,
  SoftwareEnvironment,
} from "./eval-environment";
// The ledger of a cell is read through the reporter and never through
// `./experiments`: that module takes its scenario factory from the reporter
// as it loads, and the reporter imports this one, so a path back to it would
// hand it a reporter half loaded.
import {
  EvalCellResult,
  EvalEnvVariables,
  EvalGuardrailResult,
  evalLedgerOf,
  EvalLedger,
  evalReportFileName,
  EvalRunResult,
} from "./eval-reporter";
import {
  ManifestLedgerInstance,
  RunLedgerInstanceRefs,
  pairDisplayLabel,
  pairUsesEvm,
  sourceKindOfPair,
  targetKindOfPair,
} from "./eval-block-ledgers";
import { EvalSlot, medianOf } from "./eval-statistics";
import { streamLines } from "./json-lines";

/** The version of the shape of the manifest: a reader refuses a manifest of another version. */
export const MANIFEST_SCHEMA_VERSION = 1;

/** The name of a cell: the stem of the name of its report, which also opens the name of each of its runs in the operation log. */
export function evalCellName(vars: EvalEnvVariables): string {
  return evalReportFileName(vars).replace(/\.json$/, "");
}

/** The name of the manifest of a cell: the name of the cell, ending in `.manifest.json`. */
export function evalManifestFileName(vars: EvalEnvVariables): string {
  return `${evalCellName(vars)}.manifest.json`;
}

/**
 * The cells a filter takes: those whose name contains the text, every cell
 * when the text is empty. A text that is the whole name of one of the cells
 * takes that cell alone: the name of a cell at packed is the beginning of
 * the names of the same cell at digest and at packed digest, so its
 * beginning would otherwise take the three.
 */
export function filterByCellName<T>(
  items: readonly T[],
  nameOf: (item: T) => string,
  filter: string,
): T[] {
  if (filter === "") {
    return [...items];
  }
  const taken = items.filter((item) => nameOf(item).includes(filter));
  const exact = taken.filter((item) => nameOf(item) === filter);
  return exact.length > 0 ? exact : taken;
}

/**
 * The load of the machine around one run of a cell: the load averages the
 * system reports (1, 5 and 15 minutes) when the slot of the run began,
 * before its scenario was built, and when the run was over, its
 * post-conditions, its claims and its baseline read; and the memory the
 * system had free when the slot began. A report says what a run measured;
 * this says what the machine was doing beside it. Nothing is skipped and
 * nothing is measured again for it: a run that began under a heavy load is
 * noted (EvalCellOptions.maxLoad) and stands in the statistics like any
 * other.
 */
export interface RunLoad {
  /** The load averages of 1, 5 and 15 minutes when the slot of the run began. */
  readonly atStart: readonly [number, number, number];
  /** The load averages of 1, 5 and 15 minutes when the run was over. */
  readonly atEnd: readonly [number, number, number];
  /** The memory the system had free when the slot of the run began, in bytes. */
  readonly freeBytes: number;
}

/**
 * What the reporter observes of one run of a cell as it runs it: the run
 * under the name it has in the operation log, when it started, how long the
 * whole slot took (the scenario, the run and its post-condition checks),
 * and how it ended. A run that threw ended in `failed`.
 */
export interface EvalRunTiming {
  readonly name: string;
  /** True of a warm-up run: it is executed and discarded, and does not count in the statistics. */
  readonly warmup: boolean;
  /** When the run started, in ISO 8601 form. */
  readonly startedAt: string;
  readonly durationMs: number;
  readonly status: "committed" | "aborted" | "failed";
  /** The load of the machine around the run: when its slot began and when the run was over. */
  readonly load: RunLoad;
  /** Which real-ledger container instance(s) and namespace prefix this run used. */
  readonly ledgerInstances?: RunLedgerInstanceRefs;
  /** Container metadata of the block ledger session that served this run. */
  readonly sessionLedgers?: readonly ManifestLedgerInstance[];
}

/** A result that carries what the reporter observed of its runs as it ran them. */
export interface EvalCellResultWithTimings extends EvalCellResult {
  readonly runTimings?: readonly EvalRunTiming[];
  readonly ledgers?: readonly ManifestLedgerInstance[];
}

/**
 * The variables of a cell as it ran. The runs and the warm-ups are those
 * the cell was given: its options override the two in its variables (which
 * read RUNS and WARMUP too), and the variables its result carries are
 * those it was called with, not those it ran with.
 */
export function variablesAsRun(cell: EvalCellResult): EvalEnvVariables {
  return {
    ...cell.variables,
    runs: cell.runs.length,
    warmups: cell.warmups,
  };
}

/** One run of the cell, as the manifest records it. */
export interface ManifestRun {
  /** The name of the run in the operation log of the cell: the name of the cell, then `/run-N` or `/warmup-N`. */
  readonly name: string;
  /** True of a measured run; false of a warm-up run, which is executed and discarded. */
  readonly measured: boolean;
  /** When the run started, in ISO 8601 form. */
  readonly startedAt: string;
  /** How long the run took, in milliseconds: the whole slot when the reporter timed it, first line to last when the log did. */
  readonly durationMs: number;
  /**
   * `committed` or `aborted`: how the run ended. `failed`: the run threw.
   * `incomplete`: the log of the run holds neither its commit nor its
   * abort, so the run was cut before it ended.
   */
  readonly status: "committed" | "aborted" | "failed" | "incomplete";
  /**
   * The load of the machine around the run: the load averages of the
   * system (1, 5 and 15 minutes) when its slot began and when the run was
   * over, and the memory free when its slot began. Absent for a run read
   * off the operation log, which says when a run logged and nothing of the
   * machine, and in a manifest written before the load was recorded.
   */
  readonly load?: RunLoad;
  /** Which real-ledger container instance(s) and namespace prefix this run used. */
  readonly ledgerInstances?: RunLedgerInstanceRefs;
}

/** The manifest of a cell, as it is written beside its report. */
export interface EvalManifest {
  readonly schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  /** The variables of the cell as it ran: those of its report, with the runs and the warm-ups it was given. */
  readonly variables: EvalEnvVariables;
  /** The real-ledger migration pair (`evm-evm`, `evm-fabric`, `fabric-evm`, `fabric-fabric`). */
  readonly ledger: EvalLedger;
  /** Human-readable pair label (`"EVM–EVM"`, `"EVM–Fabric"`, `"Fabric–EVM"`, `"Fabric–Fabric"`). */
  readonly directionPair?: string;
  /** Source and target ledger runtime kinds. */
  readonly sourceLedgerKind?: string;
  readonly targetLedgerKind?: string;
  /** Real-ledger container instances (image, digest, CPU/RAM/tmpfs limits, ordererBatch, startMs, deployMs). */
  readonly ledgers?: readonly ManifestLedgerInstance[];
  /** Node chain, mining, gas, and compiler parameters when an EVM side is present. */
  readonly nodeParameters?: {
    readonly chainId: number;
    readonly blockGasLimit: number;
    readonly eip7825TxGasCap: number;
    readonly hardfork: string;
    readonly miningMode: string;
    readonly baseFeeGwei: number;
    readonly gasPriceGwei: number;
    readonly evmVersion: string;
    readonly receiptPauseMs: number;
    readonly receiptWaitMs: number;
  };
  /** The order in which the slots of the sweep ran, as its report carries it. */
  readonly order: readonly EvalSlot[];
  readonly software: SoftwareEnvironment;
  readonly hardware: HardwareEnvironment;
  /** One entry per run of the cell, the warm-up runs included, in the order they ran. */
  readonly runs: readonly ManifestRun[];
  /**
   * The median of the 1-minute load average of the machine at the start of
   * the slots of the measured runs: the load the cell was measured under.
   * Null when no measured run says what the load was.
   */
  readonly medianLoad1m: number | null;
  /**
   * What was true of the machine while the runs ran, one note per measured
   * run that began under a load at or above the threshold of the sweep
   * (`EvalCellOptions.maxLoad`); empty when none did. A run is neither
   * skipped nor measured again for it: the note is what tells that run
   * from the others, and the load of every run is under `load`.
   */
  readonly notes: readonly string[];
}

/** The status of a run with no observer, from the lines it logged: its commit or its abort, and incomplete when it logged neither. */
function loggedStatusOf(
  committed: boolean,
  aborted: boolean,
): ManifestRun["status"] {
  if (aborted) {
    return "aborted";
  }
  return committed ? "committed" : "incomplete";
}

/**
 * The runs of a cell off its operation log: every line names its run and
 * says when it was logged, so a run started when it logged its first line
 * and took as long as its last. The file is read line by line: the log of
 * a cell of many entries reaches millions of lines.
 */
export async function loggedRunsOf(
  operationLog: string,
): Promise<readonly ManifestRun[]> {
  interface Logged {
    readonly name: string;
    readonly startedAt: number;
    lastAt: number;
    committed: boolean;
    aborted: boolean;
  }
  const byName = new Map<string, Logged>();
  await streamLines(operationLog, (line) => {
    let operation: unknown;
    try {
      operation = JSON.parse(line);
    } catch {
      throw new Error(
        `the operation log ${operationLog} holds a line that is not JSON: ${line.slice(0, 120)}`,
      );
    }
    const { run, timestamp, kind } = operation as {
      run?: unknown;
      timestamp?: unknown;
      kind?: unknown;
    };
    if (typeof run !== "string" || typeof timestamp !== "number") {
      throw new Error(
        `the operation log ${operationLog} holds a line without its run or its time: ${line.slice(0, 120)}`,
      );
    }
    const logged = byName.get(run);
    byName.set(run, {
      name: run,
      startedAt: logged?.startedAt ?? timestamp,
      lastAt: timestamp,
      committed: (logged?.committed ?? false) || kind === "commit-recorded",
      aborted: (logged?.aborted ?? false) || kind === "aborted",
    });
  });
  // In the order in which the runs started: the order of a log that was
  // appended as its runs logged, whatever order the lines of one run came in.
  return [...byName.values()]
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((logged) => ({
      name: logged.name,
      measured: !/\/warmup-\d+$/.test(logged.name),
      startedAt: new Date(logged.startedAt).toISOString(),
      durationMs: logged.lastAt - logged.startedAt,
      status: loggedStatusOf(logged.committed, logged.aborted),
    }));
}

/** The runs of a cell as the reporter timed them, in the order in which they started. */
export function timedRunsOf(
  timings: readonly EvalRunTiming[],
): readonly ManifestRun[] {
  return [...timings]
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map((timing) => ({
      name: timing.name,
      measured: !timing.warmup,
      startedAt: timing.startedAt,
      durationMs: timing.durationMs,
      status: timing.status,
      load: timing.load,
      ...(timing.ledgerInstances === undefined
        ? {}
        : { ledgerInstances: timing.ledgerInstances }),
    }));
}

/**
 * The 1-minute load of the measured runs of a cell that say what it was:
 * one value per such run, in the order of the runs. The load is that at
 * the start of the slot of the run, which is what a threshold is read
 * against.
 */
export function startLoadsOf(runs: readonly EvalRunResult[]): number[] {
  return runs.flatMap((run) =>
    run.load === undefined ? [] : [run.load.atStart[0]],
  );
}

/**
 * The notes of the load of a cell: one for each measured run that began
 * under a 1-minute load at or above the threshold, in the order of the
 * runs; none when no run did. Every run stands in the statistics of its
 * cell all the same: the note is what tells it from the others.
 */
export function loadNotesOf(
  runs: readonly EvalRunResult[],
  maxLoad: number,
): string[] {
  return runs.flatMap((run) => {
    const load = run.load?.atStart[0];
    if (load === undefined || load < maxLoad) {
      return [];
    }
    return [
      `load: the measured run run-${String(run.runIndex)} began under a 1-minute load of ${load.toFixed(2)}, at or above the threshold of ${maxLoad}; the machine was busy when it started, its figures stand in the statistics like any other run, and the load of every run is under load`,
    ];
  });
}

/** What writeManifest may be given in place of what it would read itself. */
export interface WriteManifestOptions {
  /**
   * What the reporter observed of each run as it ran it. When absent, the
   * result of the cell is asked for it (`runTimings`), and a result that
   * carries none is read off the operation log of the cell.
   */
  readonly timings?: readonly EvalRunTiming[];
  readonly software?: SoftwareEnvironment;
  readonly hardware?: HardwareEnvironment;
  /**
   * The notes of the manifest: what was true of the machine while the runs
   * ran (loadNotesOf). Empty when absent.
   */
  readonly notes?: readonly string[];
}

/** The median of the values, and null when there are none. */
function medianOrNull(values: readonly number[]): number | null {
  return values.length === 0 ? null : medianOf(values);
}

/**
 * Writes the manifest of a cell beside its report, `<name>.manifest.json`,
 * and returns its path; null, and nothing written, for a cell that wrote no
 * report. The software is read as the manifest is written, so that it says
 * what the tree of the package was when the report of the cell was closed.
 */
export async function writeManifest(
  cell: EvalCellResultWithTimings,
  options: WriteManifestOptions = {},
): Promise<string | null> {
  if (cell.reportPath === null) {
    return null;
  }
  const timings = options.timings ?? cell.runTimings;
  let runs: readonly ManifestRun[];
  if (timings !== undefined) {
    runs = timedRunsOf(timings);
  } else if (cell.operationLog !== null) {
    runs = await loggedRunsOf(cell.operationLog);
  } else {
    throw new Error(
      `the cell ${evalCellName(cell.variables)} wrote a report and no operation log to read its runs from`,
    );
  }
  const ledger = evalLedgerOf(cell.variables);
  const directionPair = pairDisplayLabel(ledger);
  const sourceLedgerKind =
    sourceKindOfPair(ledger) === "evm"
      ? "foundry-anvil-docker"
      : "fabric-test-ledger-v1";
  const targetLedgerKind =
    targetKindOfPair(ledger) === "evm"
      ? "foundry-anvil-docker"
      : "fabric-test-ledger-v1";

  const ledgerById = new Map<string, ManifestLedgerInstance>();
  for (const timing of timings ?? []) {
    for (const inst of timing.sessionLedgers ?? []) {
      ledgerById.set(`${inst.role}:${inst.instanceId}`, inst);
    }
  }
  for (const inst of cell.ledgers ?? []) {
    ledgerById.set(`${inst.role}:${inst.instanceId}`, inst);
  }
  const ledgers = [...ledgerById.values()];

  const manifest: EvalManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    variables: variablesAsRun(cell),
    ledger,
    directionPair,
    sourceLedgerKind,
    targetLedgerKind,
    ...(ledgers.length > 0 ? { ledgers } : {}),
    ...(pairUsesEvm(ledger)
      ? {
          nodeParameters: {
            chainId: 31_337,
            blockGasLimit: 30_000_000,
            eip7825TxGasCap: 16_777_216,
            hardfork: "cancun",
            miningMode: "auto",
            baseFeeGwei: 0,
            gasPriceGwei: 1,
            evmVersion: "paris",
            receiptPauseMs: 2,
            receiptWaitMs: 60_000,
          },
        }
      : {}),
    order: cell.order,
    software: options.software ?? readSoftware(),
    hardware: options.hardware ?? readHardware(),
    runs,
    medianLoad1m: medianOrNull(startLoadsOf(cell.runs)),
    notes: options.notes ?? [],
  };
  const file = path.join(
    path.dirname(cell.reportPath),
    evalManifestFileName(cell.variables),
  );
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return file;
}

// ---- The journal of a sweep ---------------------------------------------------

/** The version of the shape of the journal of a sweep: a runner refuses a journal of another version. */
export const SWEEP_JOURNAL_SCHEMA_VERSION = 1;

/** What the journal of a sweep opens with: the sweep, and what it must be resumed under. */
export interface SweepJournalHead {
  readonly kind: "sweep";
  readonly schemaVersion: typeof SWEEP_JOURNAL_SCHEMA_VERSION;
  readonly experiment: number;
  /** The place of the sweep among the sweeps of its experiment, as its state file records them. */
  readonly sweep: number;
  readonly band: string;
  readonly ledger: EvalLedger;
  /** The names of the cells of the sweep, in their order. */
  readonly cells: readonly string[];
  readonly runs: number;
  readonly warmups: number;
  readonly seed: number;
  /** The fingerprint of the code of the package when the sweep began (codeFingerprint). */
  readonly code: string;
  /** The digest of the options the sweep was asked for when it began. */
  readonly options: string;
  readonly startedAt: string;
}

/** A run of the sweep that ended: a warm-up run or a measured one, with all it measured. */
export interface SweepJournalRun {
  readonly kind: "run";
  /** The slot of the run: its index in the order of the sweep (interleavedOrder), a warm-up run and a measured run alike. */
  readonly slot: number;
  /** The place of the cell of the run among the cells of the sweep. */
  readonly cell: number;
  readonly timing: EvalRunTiming;
  /** The size of the operation log of the cell, in bytes, once every line the run logged is in the file. */
  readonly logBytes: number;
  readonly run: EvalRunResult;
}

/** The twin run of a cell of the sweep that ended. */
export interface SweepJournalTwin {
  readonly kind: "twin";
  /** The slot of the twin: the index of the last run of the order, plus one, plus the place of its cell among the cells of the sweep. */
  readonly slot: number;
  readonly cell: number;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly result: EvalGuardrailResult;
}

/** A slot of the sweep that ended: a run or a twin. */
export type SweepSlot = SweepJournalRun | SweepJournalTwin;

/** The line that closes the journal: the report of every cell of the sweep is written. */
export interface SweepJournalComplete {
  readonly kind: "complete";
  readonly endedAt: string;
}

/** A line of the journal of a sweep. */
export type SweepJournalLine =
  | SweepJournalHead
  | SweepSlot
  | SweepJournalComplete;

/** The name of the journal of a sweep of an experiment, in the directory of the reports. */
export function sweepJournalFileName(
  experiment: number,
  sweep: number,
): string {
  return `experiment-${experiment}-sweep-${sweep}.journal.jsonl`;
}

/** A journal of a sweep as it is read: what it opened with, the slots that ended in the order they ended, and whether it is closed. */
export interface SweepJournalRead {
  readonly head: SweepJournalHead;
  readonly slots: readonly SweepSlot[];
  readonly complete: boolean;
}

/** A line of the journal as it was parsed: JSON, and an object that names its kind; anything else is an error that says so. */
function lineOf(file: string, line: string): SweepJournalLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(
      `the journal ${file} holds a line that is not JSON: ${line.slice(0, 120)}`,
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { kind?: unknown }).kind !== "string"
  ) {
    throw new Error(
      `the journal ${file} holds a line that is not of a journal: ${line.slice(0, 120)}`,
    );
  }
  return parsed as SweepJournalLine;
}

/**
 * The journal of a sweep off its file; null when there is none. The file
 * ends with a line break after every line written whole: a last line
 * without one is a write the process did not finish, and is passed over,
 * since the run it began to tell of is measured again. A line that is not
 * JSON anywhere else, or a first line that is not the head of a sweep this
 * reader knows, is an error: the journal is not trusted in part.
 */
export function readSweepJournal(file: string): SweepJournalRead | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const lines = text.split("\n");
  const torn = !text.endsWith("\n");
  const held: SweepJournalLine[] = [];
  for (const [at, line] of lines.entries()) {
    if (line === "") {
      continue;
    }
    if (torn && at === lines.length - 1) {
      let last: SweepJournalLine;
      try {
        last = lineOf(file, line);
      } catch {
        break;
      }
      held.push(last);
      break;
    }
    held.push(lineOf(file, line));
  }
  const [first, ...rest] = held;
  if (first === undefined || first.kind !== "sweep") {
    throw new Error(
      `the journal ${file} does not open with the head of a sweep`,
    );
  }
  if (first.schemaVersion !== SWEEP_JOURNAL_SCHEMA_VERSION) {
    throw new Error(
      `the journal ${file} is of schema ${String(first.schemaVersion)}, and this reader reads the schema ${String(SWEEP_JOURNAL_SCHEMA_VERSION)}`,
    );
  }
  const slots = rest.filter(
    (line): line is SweepSlot => line.kind === "run" || line.kind === "twin",
  );
  const complete = rest.some((line) => line.kind === "complete");
  return { head: first, slots, complete };
}

/** The byte of a line break, as the journal of a sweep ends every line with. */
const LINE_BREAK = 0x0a;

/**
 * Cuts off what a file holds after its last line break, when no line
 * break ends it: what is cut is a line a process did not finish writing,
 * which a reader of lines passes over. A file that is not there, that is
 * empty or that a line break ends is left as it is.
 */
function cutTornTail(file: string): void {
  const size = statSync(file, { throwIfNoEntry: false })?.size;
  if (size === undefined || size === 0) {
    return;
  }
  const descriptor = openSync(file, "r");
  try {
    const last = Buffer.alloc(1);
    readSync(descriptor, last, 0, 1, size - 1);
    if (last[0] === LINE_BREAK) {
      return;
    }
    // The file is read backwards, a block at a time, to its last line break.
    const block = Buffer.alloc(65_536);
    let upTo = size;
    while (upTo > 0) {
      const from = Math.max(0, upTo - block.length);
      const read = readSync(descriptor, block, 0, upTo - from, from);
      for (let at = read - 1; at >= 0; at -= 1) {
        if (block[at] === LINE_BREAK) {
          truncateSync(file, from + at + 1);
          return;
        }
      }
      upTo = from;
    }
    truncateSync(file, 0);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Appends a line to the journal of a sweep, making the directory of the
 * reports when it is not there. A tail that no line break ends is cut off
 * first: the line appended would else be glued to it, and the two would
 * read as one line that is not JSON.
 */
export function appendSweepJournal(file: string, line: SweepJournalLine): void {
  mkdirSync(path.dirname(file), { recursive: true });
  cutTornTail(file);
  appendFileSync(file, `${JSON.stringify(line)}\n`);
}

/** The size a file has, in bytes; null when there is no file of that name. */
export function sizeOf(file: string): number | null {
  try {
    return statSync(file).size;
  } catch {
    return null;
  }
}

/**
 * What the reporter is told of the journal of its sweep: the slots that
 * ended before it was called, whether the next slot may be taken now, and
 * where a slot that ends is persisted. A sweep told none of it runs whole,
 * as it always did.
 */
export interface SweepJournal {
  /** The slots that ended before, each with what it ended with; none for a sweep that begins. */
  readonly slots: readonly SweepSlot[];
  /**
   * Whether the slot, by its index in the order of the sweep, may be taken
   * now. Asked before a slot is built, never after it began: a slot that
   * runs is allowed to end.
   */
  readonly mayTake: (slot: number) => boolean;
  /** Persists a slot that ended; nothing of the next slot is built before it returns. */
  readonly persist: (slot: SweepSlot) => void;
}
