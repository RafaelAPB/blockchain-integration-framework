/*
 * The campaign: experiment after experiment, chunk after chunk, until
 * every experiment asked for is settled. A chunk is one invocation of the
 * runner (scripts/eval/run-experiment.ts), started as a child process
 * with Node, the process the validation runs measured in; what a chunk
 * takes is the runner's decision alone (eval-runner.ts). What the
 * campaign adds is what goes around a chunk.
 *
 * It reads the state file of each experiment, which the runner writes, to
 * know what remains, and so takes up where the last invocation stopped,
 * whatever ended it. It writes campaign.log, a line at the start and at
 * the end of every invocation and every line of the runner with the time,
 * and campaign-state.json, the chunks that ran and where each experiment
 * stands, after every chunk.
 *
 * A cell that fails does not stop the campaign: the cells that remain go
 * on, and when nothing else is left to run, the cells that failed are
 * tried once more, each of them once. The invocation ends with the code 1
 * when a cell is still failed after that, and with the code 0 when every
 * cell is settled.
 *
 * It stops with the code 3 when a ledger cannot run in this build; with
 * the code 2 when the runner refused its arguments, when a cell remains
 * whose probe no chunk of the size given can hold, when the runner ended
 * a chunk with a code that is not its own or with a signal the command did
 * not send, and when a chunk changed nothing; with the code 4 when its
 * budget of time is spent, which is looked at before each chunk, a chunk
 * that began being allowed to end; and with the code of a signal that
 * reached the command, which is passed on to the chunk that runs.
 *
 * A chunk may end with a sweep suspended (the code 5 of the runner): the
 * budget of the chunk was spent over it, its runs that ended are kept in
 * its journal, and the campaign goes on, since the chunk that follows
 * resumes the sweep after the run that ended last. A chunk that a signal
 * ended leaves a sweep that is resumed the same way.
 *
 * `report` says where the experiments stand without running anything: per
 * experiment and per ledger, a markdown table of the blocks done, of those
 * that remain and of the time they are estimated at from their probes.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import type { EvalLedger } from "../utils/eval-reporter";
import {
  CampaignCellVariables,
  EVAL_LEDGERS,
  EXPERIMENTS,
  ExperimentDefinition,
  experimentOf,
  ledgerOf,
  withRuns,
} from "../utils/experiments";
import {
  CellRecord,
  cellName,
  DEFAULT_CHUNK_MINUTES,
  estimateRunsMs,
  ExperimentState,
  assertDistinctNames,
  formatDuration,
  interruptedSweeps,
  isSettled,
  readState,
  recordOf,
  selectCells,
  stateFileName,
  workUnitsOf,
} from "../utils/eval-runner";
import { EXIT, exitOfSignal } from "./codes";
import {
  calibrateLogicalProcessors,
  maxWorkersForSelection,
  mergeWorkerReportDirs,
  partitionCellsAcrossWorkers,
  pinnedLaunch,
  selectCalibratedCores,
  splitCoresAcrossWorkers,
} from "./hardware";
import {
  Launch,
  ProcessResult,
  SignalSource,
  nodeLaunch,
  startChild,
  watchSignals,
} from "./process";
import { formatTable, formatTime, whyNotMade } from "./report";

/** The script of the runner, relative to the package. */
export const RUNNER_SCRIPT = "scripts/eval/run-experiment.ts";

/** The script of the post-processing, relative to the package. */
export const POST_PROCESS_SCRIPT = "scripts/eval/post-process.ts";

/** How the runner is started: with Node, from the package. */
export const RUNNER_LAUNCH: Launch = nodeLaunch(RUNNER_SCRIPT);

/** The name of the log of the campaign, in the directory of the reports. */
export const CAMPAIGN_LOG_FILE = "campaign.log";

/** The name of the state of the campaign, in the directory of the reports. */
export const CAMPAIGN_STATE_FILE = "campaign-state.json";

/** The version of the shape of the state of the campaign. */
export const CAMPAIGN_SCHEMA_VERSION = 2;

/**
 * The experiments asked for, by number, in the order the campaign takes them:
 * the four in order when none, or all, is named.
 */
export function experimentsAskedFor(
  experiment: number | "all" | undefined,
): readonly number[] {
  if (experiment === undefined || experiment === "all") {
    return EXPERIMENTS.map((entry) => entry.number);
  }
  return [experiment];
}

/** The smallest cell of the campaign, and the experiment it is a cell of. */
export interface SmallestCell {
  readonly experiment: number;
  readonly cell: CampaignCellVariables;
}

/**
 * The smallest cell of the campaign: the one whose run does the least
 * work on the simulated pair, without a fault (a fault may wait), and the
 * first of those in the order of the grids. A level changes what a run
 * stores, not the work it is counted by, so the first level of the grid
 * is the one taken.
 */
export function smallestCell(): SmallestCell {
  let smallest: SmallestCell | undefined;
  for (const definition of EXPERIMENTS) {
    for (const cell of definition.cells) {
      if (cell.ledger !== "evm-evm" || cell.fault !== undefined) {
        continue;
      }
      if (
        smallest === undefined ||
        workUnitsOf(cell) < workUnitsOf(smallest.cell)
      ) {
        smallest = { experiment: definition.number, cell };
      }
    }
  }
  if (smallest === undefined) {
    throw new Error(
      "smallestCell: the campaign holds no fault-free cell on evm-evm",
    );
  }
  return smallest;
}

/** What one chunk is asked, as the runner reads it. */
export interface ChunkRequest {
  readonly experiment: number;
  readonly chunkMinutes: number;
  readonly ledger: EvalLedger | undefined;
  readonly only: string | undefined;
  /**
   * The text the name of a block must contain for the block to be measured
   * again; given to the first chunk of an experiment alone.
   */
  readonly remeasure?: string;
  /** The 1-minute load at or above which a measured run is noted. */
  readonly maxLoad?: number;
  /** Warm-up repetitions per cell; `CAMPAIGN.warmups` when omitted. */
  readonly warmups?: number;
  /** Measured repetitions per cell; `CAMPAIGN.runs` when omitted. */
  readonly runs?: number;
  /** Target confidence level in (0, 1); `CAMPAIGN.confidence` when omitted. */
  readonly confidence?: number;
  /** Optional cap on blocks (cells) settled in this chunk (`>= 1`). */
  readonly maxBlocks?: number;
  /** Optional cap on sweep batches in this chunk (`>= 1`). */
  readonly maxBatches?: number;
  readonly reportDir: string;
}

/**
 * The arguments of the runner for one chunk. The selection is the same for
 * every chunk of an invocation; --remeasure, --max-load, --warmups, --runs,
 * --confidence, --max-blocks and --max-batches are passed on when asked for.
 */
export function chunkArguments(request: ChunkRequest): readonly string[] {
  return [
    "--experiment",
    String(request.experiment),
    "--chunk-minutes",
    String(request.chunkMinutes),
    ...(request.ledger === undefined ? [] : ["--ledger", request.ledger]),
    ...(request.only === undefined || request.only === ""
      ? []
      : ["--only", request.only]),
    ...(request.remeasure === undefined || request.remeasure === ""
      ? []
      : ["--remeasure", request.remeasure]),
    ...(request.maxLoad === undefined
      ? []
      : ["--max-load", String(request.maxLoad)]),
    ...(request.warmups === undefined
      ? []
      : ["--warmups", String(request.warmups)]),
    ...(request.runs === undefined ? [] : ["--runs", String(request.runs)]),
    ...(request.confidence === undefined
      ? []
      : ["--confidence", String(request.confidence)]),
    ...(request.maxBlocks === undefined
      ? []
      : ["--max-blocks", String(request.maxBlocks)]),
    ...(request.maxBatches === undefined
      ? []
      : ["--max-batches", String(request.maxBatches)]),
    "--report-dir",
    request.reportDir,
  ];
}

/** The cells the selection of an invocation takes in one experiment: none when nothing was asked of it. */
export interface Selection {
  readonly experiment: number;
  readonly title: string;
  readonly cells: readonly CampaignCellVariables[];
}

/**
 * The selection of every experiment asked for, in the order the campaign
 * takes them. The selection is the runner's reading of the grid: the
 * campaign counts what the runner would run. A selection may be empty
 * (--only, or a ledger, may take no cell of an experiment): nothing is
 * asked of that experiment.
 */
export function selectionsAskedFor(
  experiments: readonly number[],
  ledger: EvalLedger | undefined,
  only: string | undefined,
  runs?: number,
  warmups?: number,
  confidence?: number,
): readonly Selection[] {
  return [...experiments]
    .sort((left, right) => left - right)
    .map((number) => {
      const definition = withRuns(
        experimentOf(number),
        runs,
        warmups,
        confidence,
      );
      const cells = selectCells(definition, { ledger, only });
      assertDistinctNames(cells);
      return { experiment: number, title: definition.title, cells };
    });
}

/**
 * Whether any selected cell uses an EVM ledger (`evm-evm`, `evm-fabric`, or `fabric-evm`).
 */
export function selectsTheLocalNode(selections: readonly Selection[]): boolean {
  return selections.some((selection) =>
    selection.cells.some((cell) => cell.ledger !== "fabric-fabric"),
  );
}

/** The experiments as a sentence names them: `experiment 2`, `experiments 1, 2, 3 or 4`. */
function namedOf(numbers: readonly number[]): string {
  return numbers.length === 1
    ? `experiment ${String(numbers[0])}`
    : `experiments ${numbers.slice(0, -1).join(", ")} or ${String(
        numbers.at(-1),
      )}`;
}

/** Why nothing would run: the options take no cell of any experiment asked for. */
function nothingSelected(
  selections: readonly Selection[],
  ledger: EvalLedger | undefined,
  only: string | undefined,
): Error {
  const by = [
    only === undefined ? null : `--only ${only}`,
    ledger === undefined ? null : `--ledger ${ledger}`,
  ]
    .filter((asked): asked is string => asked !== null)
    .join(" and ");
  return new Error(
    `no cell of ${namedOf(selections.map((selection) => selection.experiment))} is selected${by === "" ? "" : ` by ${by}`}`,
  );
}

/** Why nothing would be measured again: the text of --remeasure names no cell of any experiment asked for. */
function nothingToRemeasure(
  experiments: readonly number[],
  remeasure: string,
  only?: string,
): Error {
  return new Error(
    `no cell of ${namedOf(experiments)} is named with ${remeasure} (--remeasure)${only === undefined ? "" : ` in the selection ${only} (--only)`}`,
  );
}

/**
 * Where the selected cells of an experiment stand, as the state of the
 * experiment records them.
 */
export interface ExperimentCounts {
  /** The cells the selection takes. */
  readonly selected: number;
  /** Measured as their cells ask. */
  readonly done: number;
  /** Their probe ran; their measured runs did not finish. */
  readonly probed: number;
  /** Failed in their last attempt. */
  readonly failed: number;
  /** Too long for good: the probe of the cell ran past half an hour. */
  readonly tooLong: number;
  /**
   * On record as done, with other than what their cells ask: they are
   * measured again.
   */
  readonly remeasured: number;
  /**
   * The selected cells a later chunk would run: those the state is not done
   * with for good. The probed, the failed and the remeasured are among them.
   */
  readonly remaining: number;
}

/**
 * The counts of the selected cells of an experiment. Whether a cell is done
 * with for good is the runner's reading (isSettled).
 */
export function countsOf(
  definition: ExperimentDefinition,
  state: ExperimentState,
  selected: readonly CampaignCellVariables[],
): ExperimentCounts {
  const statusOf = (
    cell: CampaignCellVariables,
  ): CellRecord["status"] | undefined => recordOf(state, cell)?.status;
  const settled = (cell: CampaignCellVariables): boolean =>
    isSettled(recordOf(state, cell), cell);
  return {
    selected: selected.length,
    done: selected.filter((cell) => statusOf(cell) === "done" && settled(cell))
      .length,
    probed: selected.filter((cell) => statusOf(cell) === "probed").length,
    failed: selected.filter((cell) => statusOf(cell) === "failed").length,
    tooLong: selected.filter((cell) => statusOf(cell) === "too-long").length,
    remeasured: selected.filter(
      (cell) => statusOf(cell) === "done" && !settled(cell),
    ).length,
    remaining: selected.filter((cell) => !settled(cell)).length,
  };
}

/**
 * What the state of the campaign records of one chunk: when it ran, how long it
 * took, how it ended, and where its experiment stood when it was over.
 */
export interface ChunkRecord {
  /**
   * The number of the chunk of its experiment, from 1 over every invocation.
   */
  readonly chunk: number;
  /**
   * The pass the chunk ran in: the first, over the cells that remain; or
   * the second, over the cells that failed, each tried once more.
   */
  readonly pass: 1 | 2;
  readonly startedAt: string;
  readonly durationMs: number;
  /** The code the runner exited with; null when a signal ended it. */
  readonly exitCode: number | null;
  /** The signal that ended the chunk; null when it exited. */
  readonly signal: string | null;
  /** The command line of the chunk, as it ran. */
  readonly command: string;
  readonly counts: ExperimentCounts;
}

/** What the state of the campaign records of one experiment. */
export interface ExperimentJournal {
  readonly experiment: number;
  readonly title: string;
  /**
   * True when no selected cell remains; for the selection of the invocation
   * that ran it last.
   */
  readonly settled: boolean;
  readonly counts: ExperimentCounts;
  readonly chunks: readonly ChunkRecord[];
  /** The time its chunks took, over every invocation. */
  readonly timeMs: number;
}

/** What the state of the campaign records of one invocation of the command. */
export interface InvocationRecord {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly experiments: readonly number[];
  readonly code: number;
  /** Why the invocation stopped where it did. */
  readonly stopped: string;
  readonly pendingRemeasurement?: {
    readonly text: string;
    readonly ledger?: EvalLedger;
    readonly only?: string;
    readonly askedExperiments: readonly number[];
  };
}

/**
 * The state of the campaign (campaign-state.json): the experiments of every
 * invocation, by number, and the invocations.
 */
export interface CampaignJournal {
  readonly schemaVersion: typeof CAMPAIGN_SCHEMA_VERSION;
  readonly reportDir: string;
  readonly experiments: readonly ExperimentJournal[];
  readonly invocations: readonly InvocationRecord[];
}

/**
 * The state of the campaign off its file: empty when the file is not
 * there yet. A file that is there and is not a state of the campaign is
 * an error, never read as empty: the chunks that ran are not forgotten by
 * a file that was damaged, or written in the shape of an earlier version.
 */
export function readJournal(file: string, reportDir: string): CampaignJournal {
  if (!existsSync(file)) {
    return {
      schemaVersion: CAMPAIGN_SCHEMA_VERSION,
      reportDir,
      experiments: [],
      invocations: [],
    };
  }
  const journal = JSON.parse(
    readFileSync(file, "utf8"),
  ) as Partial<CampaignJournal>;
  if (
    journal.schemaVersion !== CAMPAIGN_SCHEMA_VERSION ||
    !Array.isArray(journal.experiments) ||
    !Array.isArray(journal.invocations)
  ) {
    throw new Error(
      `the campaign state ${file} is not one this command reads (schema ${String(journal.schemaVersion)})`,
    );
  }
  return journal as CampaignJournal;
}

/**
 * Writes the state of the campaign whole: to a temporary name first, renamed
 * over the name of the file once it is all there.
 */
export function writeJournal(file: string, journal: CampaignJournal): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const partial = `${file}.partial`;
  writeFileSync(partial, `${JSON.stringify(journal, null, 2)}\n`);
  renameSync(partial, file);
}

/**
 * What the campaign was asked for, beyond the words: the directories, the
 * chunk, the budget, and what receives its output.
 */
export interface CampaignOptions {
  /**
   * The experiments to run, by number; the campaign takes them in their order.
   */
  readonly experiments: readonly number[];
  readonly reportDir: string;
  readonly packageRoot: string;
  /**
   * What one chunk may take, in minutes; ten when undefined, as for the runner.
   */
  readonly chunkMinutes: number | undefined;
  /**
   * What the invocation may take, in hours; no budget when undefined. The
   * budget is looked at before each chunk: a chunk that began ends.
   */
  readonly maxHours: number | undefined;
  /**
   * The moment the invocation began, in milliseconds since the epoch, from
   * which the budget is counted; the start of the process when undefined.
   */
  readonly beganAt?: number;
  readonly ledger: EvalLedger | undefined;
  readonly only: string | undefined;
  /**
   * The text the name of a block must contain for the block to be measured
   * again; asked of the first chunk of each experiment that holds a block
   * so named, since a chunk that asked for it again would set aside what
   * the one before had measured. A text that names no block of any
   * experiment asked for refuses the invocation before any chunk.
   */
  readonly remeasure?: string;
  /** The 1-minute load at or above which a measured run is noted; the number of logical processors of the machine when undefined. */
  readonly maxLoad?: number;
  /** Warm-up repetitions per cell; `CAMPAIGN.warmups` when undefined. */
  readonly warmups?: number;
  /** Measured repetitions per cell; `CAMPAIGN.runs` when undefined. */
  readonly runs?: number;
  /** Target confidence level in (0, 1); `CAMPAIGN.confidence` when undefined. */
  readonly confidence?: number;
  /** Optional disjoint parallel workers (`>= 1`). */
  readonly workers?: number;
  /** Optional logical CPU core count (`>= 1`) allocated / pinned across workers. */
  readonly cores?: number;
  /** Optional cap on blocks (cells) settled in this invocation (`>= 1`). */
  readonly maxBlocks?: number;
  /** Optional cap on chunk batches executed in this invocation (`>= 1`). */
  readonly maxBatches?: number;
  /** How the runner is started; the runner with Node when omitted. */
  readonly launch?: Launch;
  /** The clock, in milliseconds since the epoch; Date.now when omitted. */
  readonly now?: () => number;
  /**
   * Where a signal that stops the campaign reaches it; the process when
   * omitted.
   */
  readonly signals?: SignalSource;
  /**
   * How long a chunk that was sent a signal is given to end, in
   * milliseconds; the grace period of the process module when omitted.
   */
  readonly signalGraceMs?: number;
  /** Receives the lines of the standard output. */
  readonly out?: (line: string) => void;
  /** Receives the lines of the standard error. */
  readonly err?: (line: string) => void;
}

/** What became of an invocation of the campaign. */
export interface CampaignOutcome {
  readonly code: number;
  /** Why the campaign stopped where it did, in a sentence. */
  readonly stopped: string;
  /** The table of the campaign, for the standard output. */
  readonly table: string;
  readonly journal: CampaignJournal;
  readonly logFile: string;
  readonly stateFile: string;
}

/** A cell that failed, with what failed in it. */
interface FailedCell {
  readonly cell: string;
  readonly error: string;
}

/**
 * The text of a state file of the runner, or null when the runner wrote none
 * yet.
 */
function stateText(file: string): string | null {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/**
 * The line of the runner that says why it stopped, without `Stopped: `; the
 * last line of its error when it said nothing.
 */
function stoppedLineOf(result: ProcessResult): string {
  const line = [...result.stdout]
    .reverse()
    .find((entry) => entry.startsWith("Stopped: "));
  if (line !== undefined) {
    return line.slice("Stopped: ".length).replace(/\.$/, "");
  }
  return result.stderr.at(-1) ?? "the runner said nothing";
}

/** The cells of the selection the state records failed, with what failed in them. */
function failedCellsOf(
  state: ExperimentState,
  selected: readonly CampaignCellVariables[],
): readonly FailedCell[] {
  return selected.flatMap((cell) => {
    const record = recordOf(state, cell);
    return record?.status === "failed"
      ? [
          {
            cell: record.cell,
            error: record.error ?? "nothing was said of the cause",
          },
        ]
      : [];
  });
}

/** Failed cells, as a sentence names them: `the cell: what failed; …`. */
function named(failed: readonly FailedCell[]): string {
  return failed.map((one) => `${one.cell}: ${one.error}`).join("; ");
}

/**
 * How a process ended, in a few words: the signal that ended it, or the code it
 * exited with.
 */
function endOf(end: {
  readonly exitCode: number | null;
  readonly signal: string | null;
}): string {
  return end.signal !== null
    ? `the signal ${end.signal}`
    : `the code ${String(end.exitCode)}`;
}

/** Why the campaign stopped after a chunk, or null when it goes on. */
interface Halt {
  readonly code: number;
  readonly reason: string;
}

/** The chunk to run next, and the pass it runs in. */
interface NextChunk {
  readonly definition: ExperimentDefinition;
  readonly pass: 1 | 2;
}

/** The directory of the reports: made when it is not there, with the reason said when it cannot be. */
function makeReportDir(reportDir: string): void {
  try {
    mkdirSync(reportDir, { recursive: true });
  } catch (error) {
    throw new Error(
      `the directory of the reports, ${reportDir}, cannot be made: ${whyNotMade(error)}. Give with --report-dir a directory that can be written`,
    );
  }
}

/**
 * Runs the campaign. The first experiment with a pending remeasurement
 * request or an unfinished cell that did not fail gets a chunk. After each
 * chunk, the state determines which experiment runs next. When no such
 * work remains, the experiments whose cells failed get a chunk each,
 * in which the runner tries those cells once more. The state of each
 * experiment is the runner's; the journal of the campaign is written
 * after every chunk and says where to look.
 */
export async function runCampaign(
  options: CampaignOptions,
): Promise<CampaignOutcome> {
  const now = options.now ?? Date.now;
  const out = options.out ?? (() => undefined);
  const err = options.err ?? (() => undefined);
  const baseLaunch = options.launch ?? RUNNER_LAUNCH;
  const chunkMinutes = options.chunkMinutes ?? DEFAULT_CHUNK_MINUTES;
  const reportDir = path.resolve(options.reportDir);
  makeReportDir(reportDir);
  const requestedWorkers = Math.max(1, options.workers ?? 1);
  if (requestedWorkers > 1) {
    const selections = selectionsAskedFor(
      options.experiments,
      options.ledger,
      options.only,
      options.runs,
      options.warmups,
      options.confidence,
    );
    const pendingCells = selections.flatMap((s) => {
      const state = readState(
        path.join(reportDir, stateFileName(s.experiment)),
        s.experiment,
      );
      return s.cells.filter((cell) => !isSettled(recordOf(state, cell), cell));
    });
    const cappedCells =
      options.maxBlocks === undefined
        ? pendingCells
        : pendingCells.slice(0, options.maxBlocks);
    const ramCap = maxWorkersForSelection(requestedWorkers, cappedCells);
    if (ramCap.reason !== null) {
      err(ramCap.reason);
    }
    const workerCount = ramCap.workers;
    if (workerCount > 1 && cappedCells.length > 0) {
      const calibration = calibrateLogicalProcessors();
      const activeCores = selectCalibratedCores(calibration, options.cores);
      const coreSlices = splitCoresAcrossWorkers(activeCores, workerCount);
      const buckets = partitionCellsAcrossWorkers(cappedCells, workerCount);
      const workerDirs = buckets.map((_, idx) =>
        path.join(reportDir, "workers", `worker-${idx}`),
      );
      const perWorkerMaxBatches =
        options.maxBatches === undefined
          ? undefined
          : Math.max(1, Math.ceil(options.maxBatches / buckets.length));
      const outcomes = await Promise.all(
        buckets.map(async (bucket, idx) => {
          const workerDir = workerDirs[idx];
          const names = [...new Set(bucket.map(cellName))];
          const cappedNames =
            perWorkerMaxBatches === undefined
              ? names
              : names.slice(0, perWorkerMaxBatches);
          let lastOutcome: CampaignOutcome | null = null;
          for (const name of cappedNames) {
            lastOutcome = await runCampaign({
              ...options,
              workers: 1,
              cores: undefined,
              maxBlocks: undefined,
              maxBatches: 1,
              reportDir: workerDir,
              only: name,
              launch: pinnedLaunch(
                baseLaunch,
                coreSlices[idx] ?? [],
                calibration,
              ),
            });
            if (
              lastOutcome.code !== EXIT.settled &&
              lastOutcome.code !== EXIT.budgetSpent
            ) {
              return lastOutcome;
            }
          }
          return lastOutcome;
        }),
      );
      mergeWorkerReportDirs(workerDirs, reportDir);
      const fatalOutcome = outcomes.find(
        (o): o is CampaignOutcome =>
          o !== null && o.code !== EXIT.settled && o.code !== EXIT.budgetSpent,
      );
      if (fatalOutcome !== undefined) {
        return fatalOutcome;
      }
      const remainingAfter = selections.reduce((sum, s) => {
        const state = readState(
          path.join(reportDir, stateFileName(s.experiment)),
          s.experiment,
        );
        return (
          sum +
          s.cells.filter((cell) => !isSettled(recordOf(state, cell), cell))
            .length
        );
      }, 0);
      if (
        remainingAfter > 0 &&
        (options.maxBlocks !== undefined || options.maxBatches !== undefined)
      ) {
        // Fall through to write the merged campaign-state.json & summary with maxBatches=0 / maxBlocks=0 budget check.
        return runCampaign({
          ...options,
          workers: 1,
          cores: undefined,
          maxHours: 0,
        });
      }
    }
  }
  const launch =
    options.cores !== undefined
      ? (() => {
          const calibration = calibrateLogicalProcessors();
          return pinnedLaunch(
            baseLaunch,
            selectCalibratedCores(calibration, options.cores),
            calibration,
          );
        })()
      : baseLaunch;
  const logFile = path.join(reportDir, CAMPAIGN_LOG_FILE);
  const stateFile = path.join(reportDir, CAMPAIGN_STATE_FILE);

  const say = (line: string): void => {
    const stamped = `[${formatTime(now())}] ${line}`;
    appendFileSync(logFile, `${stamped}\n`);
    err(stamped);
  };
  const copy = (stream: "stdout" | "stderr", line: string): void => {
    appendFileSync(logFile, `[${formatTime(now())}] ${line}\n`);
    if (stream === "stdout") {
      out(line);
    } else {
      err(line);
    }
  };

  const selections = selectionsAskedFor(
    options.experiments,
    options.ledger,
    options.only,
    options.runs,
    options.warmups,
    options.confidence,
  );
  if (selections.length === 0) {
    throw new Error("no experiment was asked for");
  }
  if (selections.every((selection) => selection.cells.length === 0)) {
    throw nothingSelected(selections, options.ledger, options.only);
  }
  const definitions = selections.map((selection) =>
    withRuns(
      experimentOf(selection.experiment),
      options.runs,
      options.warmups,
      options.confidence,
    ),
  );
  const cellsOf = new Map(
    selections.map((selection) => [selection.experiment, selection.cells]),
  );
  const experimentNumbers = definitions.map((definition) => definition.number);
  const remeasureText = options.remeasure;
  const remeasureExperiments = new Set(
    remeasureText === undefined
      ? []
      : selections
          .filter(({ experiment, cells }) =>
            selectCells(
              withRuns(
                experimentOf(experiment),
                options.runs,
                options.warmups,
                options.confidence,
              ),
              {
                ledger: options.ledger,
                only: remeasureText,
              },
            ).some((cell) => cells.includes(cell)),
          )
          .map(({ experiment }) => experiment),
  );
  if (remeasureText !== undefined && remeasureExperiments.size === 0) {
    throw nothingToRemeasure(experimentNumbers, remeasureText, options.only);
  }

  let journal = readJournal(stateFile, reportDir);
  const runnerStateFile = (experiment: number): string =>
    path.join(reportDir, stateFileName(experiment));
  const entryOf = (experiment: number): ExperimentJournal =>
    journal.experiments.find((entry) => entry.experiment === experiment) ?? {
      experiment,
      title: experimentOf(experiment).title,
      settled: false,
      counts: {
        selected: 0,
        done: 0,
        probed: 0,
        failed: 0,
        tooLong: 0,
        remeasured: 0,
        remaining: 0,
      },
      chunks: [],
      timeMs: 0,
    };
  const withEntry = (entry: ExperimentJournal): CampaignJournal => {
    const others = journal.experiments.filter(
      (held) => held.experiment !== entry.experiment,
    );
    return {
      ...journal,
      experiments: [...others, entry].sort(
        (left, right) => left.experiment - right.experiment,
      ),
    };
  };
  // Where an experiment stands now, read off the state the runner keeps.
  const refresh = (experiment: number): void => {
    const held = entryOf(experiment);
    const counts = countsOf(
      withRuns(
        experimentOf(experiment),
        options.runs,
        options.warmups,
        options.confidence,
      ),
      readState(runnerStateFile(experiment), experiment),
      cellsOf.get(experiment) ?? [],
    );
    journal = withEntry({ ...held, counts, settled: counts.remaining === 0 });
  };

  const beganAt =
    options.beganAt ?? now() - Math.round(process.uptime() * 1000);
  const budgetMs =
    options.maxHours === undefined ? null : options.maxHours * 3_600_000;
  const experimentsAsked = definitions.every(
    (definition, at) => definition.number === EXPERIMENTS[at]?.number,
  )
    ? "all"
    : experimentNumbers.join(",");
  const asked = [
    `--experiment ${experimentsAsked}`,
    ...(options.ledger === undefined ? [] : [`--ledger ${options.ledger}`]),
    `--chunk-minutes ${String(chunkMinutes)}`,
    ...(options.only === undefined ? [] : [`--only ${options.only}`]),
    ...(options.warmups === undefined
      ? []
      : [`--warmups ${String(options.warmups)}`]),
    ...(options.runs === undefined ? [] : [`--runs ${String(options.runs)}`]),
    ...(options.confidence === undefined
      ? []
      : [`--confidence ${String(options.confidence)}`]),
    ...(options.workers === undefined
      ? []
      : [`--workers ${String(options.workers)}`]),
    ...(options.cores === undefined
      ? []
      : [`--cores ${String(options.cores)}`]),
    ...(options.maxBlocks === undefined
      ? []
      : [`--max-blocks ${String(options.maxBlocks)}`]),
    ...(options.maxBatches === undefined
      ? []
      : [`--max-batches ${String(options.maxBatches)}`]),
    `--report-dir ${reportDir}`,
  ].join(" ");
  const budget =
    options.maxHours === undefined
      ? "no budget of time"
      : `a budget of ${String(options.maxHours)} h`;
  say(`the invocation begins with: run ${asked}; ${budget}`);

  /** The cells that failed and were tried once more. */
  const triedAgain = new Set<string>();
  /**
   * The sweeps no chunk ended whose every cell the campaign selected:
   * they are suspended, and the chunk that follows resumes them after the
   * run that ended last. A sweep a cell of which the selection leaves out
   * waits instead, and is not named among them.
   */
  const suspendedSweepsOf = (
    experiment: number,
  ): readonly {
    readonly cells: readonly string[];
    readonly slotsDone: number;
    readonly slotsTotal: number;
  }[] => {
    const selected = new Set(
      (cellsOf.get(experiment) ?? []).map((cell) => cellName(cell)),
    );
    return interruptedSweeps(readState(runnerStateFile(experiment), experiment))
      .filter(({ sweep }) => sweep.cells.every((name) => selected.has(name)))
      .map(({ sweep }) => ({
        cells: sweep.cells,
        slotsDone: sweep.slotsDone,
        slotsTotal: sweep.slotsTotal,
      }));
  };
  const previous = journal.invocations.at(-1);
  const pending = previous?.pendingRemeasurement;
  // A budget stop is resumable: sending the same reset again would discard
  // the work the previous invocation left in the runner's journal.
  const remeasureAsked = new Set(
    pending !== undefined &&
    pending.text === options.remeasure &&
    pending.ledger === options.ledger &&
    pending.only === options.only &&
    previous?.experiments.length === experimentNumbers.length &&
    experimentNumbers.every((number, at) => previous.experiments[at] === number)
      ? pending.askedExperiments
      : [],
  );
  const remeasureFor = (experiment: number): string | undefined =>
    remeasureAsked.has(experiment) || !remeasureExperiments.has(experiment)
      ? undefined
      : remeasureText;
  const failedOf = (experiment: number): readonly FailedCell[] =>
    failedCellsOf(
      readState(runnerStateFile(experiment), experiment),
      cellsOf.get(experiment) ?? [],
    );
  const nextToRun = (): NextChunk | undefined => {
    for (const definition of definitions) {
      const entry = entryOf(definition.number);
      if (
        remeasureFor(definition.number) !== undefined ||
        (!entry.settled && entry.counts.remaining > entry.counts.failed)
      ) {
        return { definition, pass: 1 };
      }
    }
    for (const definition of definitions) {
      if (
        failedOf(definition.number).some((one) => !triedAgain.has(one.cell))
      ) {
        return { definition, pass: 2 };
      }
    }
    return undefined;
  };

  let halt: Halt | null = null;
  const watch = watchSignals(
    options.signals,
    options.signalGraceMs,
    (signal) => {
      say(
        `the campaign is stopped by ${signal}: the chunk that runs is stopped too`,
      );
    },
  );
  const chunksRan: ChunkOfExperiment[] = [];
  try {
    for (const definition of definitions) {
      refresh(definition.number);
    }
    const settledBeforeInvocation = definitions.reduce((sum, definition) => {
      const c = entryOf(definition.number).counts;
      return sum + c.done + c.tooLong;
    }, 0);
    const settledSoFar = (): number =>
      definitions.reduce((sum, definition) => {
        const c = entryOf(definition.number).counts;
        return sum + c.done + c.tooLong;
      }, 0) - settledBeforeInvocation;
    writeJournal(stateFile, journal);

    while (halt === null) {
      const signal = watch.received();
      if (signal !== null) {
        halt = {
          code: exitOfSignal(signal),
          reason: `the campaign was stopped by ${signal}`,
        };
        break;
      }
      const next = nextToRun();
      if (next === undefined) {
        const failed = definitions.flatMap((definition) =>
          failedOf(definition.number),
        );
        halt =
          failed.length === 0
            ? {
                code: EXIT.settled,
                reason: "every experiment asked for is settled",
              }
            : {
                code: EXIT.cellFailed,
                reason: `${failed.length === 1 ? "1 cell is" : `${String(failed.length)} cells are`} still failed after ${failed.length === 1 ? "it was" : "they were"} tried once more: ${named(failed)}`,
              };
        break;
      }
      if (
        options.maxBlocks !== undefined &&
        settledSoFar() >= options.maxBlocks
      ) {
        const remaining = definitions.reduce(
          (sum, definition) =>
            sum + entryOf(definition.number).counts.remaining,
          0,
        );
        halt = {
          code: EXIT.budgetSpent,
          reason: `${remaining} ${remaining === 1 ? "cell remains" : "cells remain"} and the block budget of ${String(options.maxBlocks)} is spent; run the command again and it takes up where it stopped`,
        };
        break;
      }
      if (
        options.maxBatches !== undefined &&
        chunksRan.length >= options.maxBatches
      ) {
        const remaining = definitions.reduce(
          (sum, definition) =>
            sum + entryOf(definition.number).counts.remaining,
          0,
        );
        halt = {
          code: EXIT.budgetSpent,
          reason: `${remaining} ${remaining === 1 ? "cell remains" : "cells remain"} and the batch budget of ${String(options.maxBatches)} is spent; run the command again and it takes up where it stopped`,
        };
        break;
      }
      if (budgetMs !== null && now() - beganAt >= budgetMs) {
        const remaining = definitions.reduce(
          (sum, definition) =>
            sum + entryOf(definition.number).counts.remaining,
          0,
        );
        const suspended = definitions.reduce(
          (sum, definition) =>
            sum + suspendedSweepsOf(definition.number).length,
          0,
        );
        const work =
          remaining === 0
            ? "a remeasurement remains"
            : `${remaining} ${remaining === 1 ? "cell remains" : "cells remain"}`;
        halt = {
          code: EXIT.budgetSpent,
          reason:
            `${work} and the budget of ${String(options.maxHours)} h is spent; run the command again and it takes up where it stopped` +
            (suspended === 0
              ? ""
              : `; ${suspended === 1 ? "a sweep is" : `${String(suspended)} sweeps are`} suspended, and the invocation that follows resumes ${suspended === 1 ? "it" : "them"} after the run that ended last`),
        };
        break;
      }

      const { definition, pass } = next;
      const experiment = definition.number;
      if (pass === 2) {
        for (const one of failedOf(experiment)) {
          triedAgain.add(one.cell);
        }
      }
      const chunk = entryOf(experiment).chunks.length + 1;
      const remeasure = remeasureFor(experiment);
      const remainingBlocks =
        options.maxBlocks === undefined
          ? undefined
          : Math.max(1, options.maxBlocks - settledSoFar());
      const args = chunkArguments({
        experiment,
        chunkMinutes,
        ledger: options.ledger,
        only: options.only,
        remeasure,
        maxLoad: options.maxLoad,
        warmups: options.warmups,
        runs: options.runs,
        confidence: options.confidence,
        maxBlocks: remainingBlocks,
        reportDir,
      });
      if (remeasure !== undefined) {
        remeasureAsked.add(experiment);
      }
      const command = [launch.command, ...launch.prefix, ...args].join(" ");
      const chunkStartedMs = now();
      say(
        `chunk ${String(chunk)} of experiment ${String(experiment)}${pass === 2 ? ", the failed cells tried once more" : ""}: ${command}`,
      );
      const before = stateText(runnerStateFile(experiment));
      const child = startChild({
        ...launch,
        args,
        cwd: options.packageRoot,
        now,
        onLine: copy,
      });
      watch.guard(child);
      let result: ProcessResult;
      try {
        result = await child.result;
      } finally {
        watch.release(child);
      }
      const durationMs = now() - chunkStartedMs;
      const after = stateText(runnerStateFile(experiment));
      const failed = failedOf(experiment);
      refresh(experiment);
      const held = entryOf(experiment);
      const record: ChunkRecord = {
        chunk,
        pass,
        startedAt: formatTime(chunkStartedMs),
        durationMs,
        exitCode: result.exitCode,
        signal: result.signal,
        command,
        counts: held.counts,
      };
      journal = withEntry({
        ...held,
        chunks: [...held.chunks, record],
        timeMs: held.timeMs + durationMs,
      });
      writeJournal(stateFile, journal);
      chunksRan.push({ experiment, record });
      say(
        `chunk ${String(chunk)} of experiment ${String(experiment)} ended with ${endOf(result)} in ${formatDuration(durationMs)}`,
      );

      halt = afterChunk({
        experiment,
        chunk,
        pass,
        result,
        durationMs,
        before,
        after,
        failed,
        suspended: suspendedSweepsOf(experiment),
        forwarded: watch.received(),
        chunkMinutes,
        say,
      });
      if (halt === null) {
        const received = watch.received();
        if (received !== null) {
          halt = {
            code: exitOfSignal(received),
            reason: `the campaign was stopped by ${received} after chunk ${String(chunk)} of experiment ${String(experiment)}`,
          };
        }
      }
    }
  } finally {
    watch.stop();
  }

  const stopped = `${halt.reason}.`;
  journal = {
    ...journal,
    reportDir,
    invocations: [
      ...journal.invocations,
      {
        startedAt: formatTime(beganAt),
        endedAt: formatTime(now()),
        experiments: experimentNumbers,
        code: halt.code,
        stopped,
        ...(halt.code === EXIT.budgetSpent && options.remeasure !== undefined
          ? {
              pendingRemeasurement: {
                text: options.remeasure,
                ledger: options.ledger,
                only: options.only,
                askedExperiments: [...remeasureAsked],
              },
            }
          : {}),
      },
    ],
  };
  writeJournal(stateFile, journal);
  say(`the invocation ends with the code ${String(halt.code)}: ${stopped}`);

  return {
    code: halt.code,
    stopped,
    table: formatCampaignTable(
      journal,
      experimentNumbers,
      chunksRan,
      now() - beganAt,
    ),
    journal,
    logFile,
    stateFile,
  };
}

/** What a chunk tells the campaign once it is over. */
interface ChunkOver {
  readonly experiment: number;
  readonly chunk: number;
  readonly pass: 1 | 2;
  readonly result: ProcessResult;
  readonly durationMs: number;
  /** The text of the state of the experiment before the chunk; null when there was none. */
  readonly before: string | null;
  /** The text of the state of the experiment once the chunk is over. */
  readonly after: string | null;
  /** The cells the state records failed once the chunk is over. */
  readonly failed: readonly FailedCell[];
  /** The sweeps that are suspended once the chunk is over. */
  readonly suspended: readonly {
    readonly cells: readonly string[];
    readonly slotsDone: number;
    readonly slotsTotal: number;
  }[];
  /** The signal that reached the command, when one did. */
  readonly forwarded: string | null;
  readonly chunkMinutes: number;
  readonly say: (line: string) => void;
}

/**
 * Why the campaign stops after a chunk, or null when it goes on. A chunk
 * that ended with the code 1 is one a cell failed in: the cells that
 * remain go on, and the cells that failed are tried once more at the end.
 */
function afterChunk(over: ChunkOver): Halt | null {
  const { experiment, chunk, result, durationMs } = over;
  const where = `chunk ${String(chunk)} of experiment ${String(experiment)}`;
  if (result.signal !== null) {
    // A sweep the chunk was in is resumed by the chunk that follows, after
    // the run that ended last; a cell whose probe it was in is probed again.
    const goesOn =
      over.suspended.length === 0
        ? "the cells it was measuring are measured again by the next invocation"
        : `the sweep of ${over.suspended.map((sweep) => sweep.cells.join(", ")).join("; ")} is resumed by the next invocation after the run that ended last`;
    if (over.forwarded === null) {
      return {
        code: EXIT.refused,
        reason: `${where} was ended by ${result.signal}, a signal the command did not send; ${goesOn}`,
      };
    }
    // The code is the one of the signal that reached the command, also
    // when the child had to be killed.
    const passedOn = ", which the command passed on";
    const endedBy =
      result.signal === over.forwarded
        ? `${result.signal}${passedOn}`
        : `${result.signal} after it did not end on ${over.forwarded}${passedOn}`;
    return {
      code: exitOfSignal(over.forwarded),
      reason: `${where} was ended by ${endedBy}, in ${formatDuration(durationMs)}; ${goesOn}`,
    };
  }
  if (result.exitCode === EXIT.sweepSuspended) {
    if (over.after === over.before) {
      // The runner says a sweep is suspended and wrote nothing: the chunk
      // that follows would end so.
      return {
        code: EXIT.refused,
        reason: `${where} ended with the code 5 and changed nothing: ${stoppedLineOf(result)}. The campaign stops, as the chunk would end so again`,
      };
    }
    // The chunk that follows takes the sweep up; the campaign goes on.
    over.say(`${where} suspended a sweep: ${stoppedLineOf(result)}`);
    return null;
  }
  if (result.exitCode === EXIT.cellFailed) {
    if (over.after === over.before) {
      // The runner says a cell failed and wrote nothing: the chunk that
      // follows would end so.
      return {
        code: EXIT.refused,
        reason: `${where} ended with the code 1 and changed nothing: ${stoppedLineOf(result)}. The campaign stops, as the chunk would end so again`,
      };
    }
    // The cells the state records failed are named; when it records
    // none, the words of the runner are given as they are.
    const count =
      over.failed.length === 0 ? "a cell" : countOf(over.failed.length);
    const which =
      over.failed.length === 0 ? stoppedLineOf(result) : named(over.failed);
    const them = over.failed.length === 1 ? "it" : "the failed cells";
    over.say(
      over.pass === 2
        ? `${count} still failed in ${where}, which tried ${them} once more: ${which}`
        : `${count} failed in ${where}: ${which}. The campaign goes on, and tries ${them} once more at the end`,
    );
    return null;
  }
  if (result.exitCode === EXIT.ledgerBlocked) {
    return { code: EXIT.ledgerBlocked, reason: stoppedLineOf(result) };
  }
  if (result.exitCode === EXIT.budgetSpent) {
    // The code 4 of the runner: a cell remains that a chunk of this
    // size can never hold. Every chunk to come would end the same way,
    // so the campaign stops and the chunk is made larger.
    return {
      code: EXIT.refused,
      reason: `${stoppedLineOf(result)} (a cell remains that no chunk of ${String(over.chunkMinutes)} min can hold: give a larger --chunk-minutes)`,
    };
  }
  if (result.exitCode === EXIT.settled) {
    // A chunk that changed nothing would end so again: a cell may need
    // more than the chunk for its runs, which are estimated from its
    // probe, and so is never begun.
    return over.after === over.before
      ? {
          code: EXIT.refused,
          reason: `${where} ended with the code 0 and changed nothing. The campaign stops, as the chunk would end so again: give a larger --chunk-minutes`,
        }
      : null;
  }
  if (result.exitCode === EXIT.refused) {
    return {
      code: EXIT.refused,
      reason: `the runner refused ${where}: ${result.stderr.at(-1) ?? "nothing was said"}`,
    };
  }
  return {
    code: EXIT.refused,
    reason: `the runner ended ${where} with the code ${String(result.exitCode)}, which is not one of its codes; the campaign stops`,
  };
}

/** `1 cell` or `N cells`. */
function countOf(cells: number): string {
  return cells === 1 ? "1 cell" : `${String(cells)} cells`;
}

/** A chunk of the invocation and the experiment it ran for. */
export interface ChunkOfExperiment {
  readonly experiment: number;
  readonly record: ChunkRecord;
}

/**
 * The table of the campaign: where each experiment asked for stands, then the
 * chunks of the invocation.
 */
export function formatCampaignTable(
  journal: CampaignJournal,
  asked: readonly number[],
  chunks: readonly ChunkOfExperiment[],
  invocationMs: number,
): string {
  const entries = asked.flatMap((experiment) => {
    const entry = journal.experiments.find(
      (held) => held.experiment === experiment,
    );
    return entry === undefined ? [] : [entry];
  });
  const sum = (of: (counts: ExperimentCounts) => number): number =>
    entries.reduce((total, entry) => total + of(entry.counts), 0);
  const settled = entries.filter((entry) => entry.settled).length;
  const summary =
    entries.length === 0
      ? "No experiment was asked for."
      : `${settled} of ${entries.length} ${entries.length === 1 ? "experiment" : "experiments"} settled; ${sum((counts) => counts.done)} of ${sum((counts) => counts.selected)} cells done, ${sum((counts) => counts.failed)} failed, ${sum((counts) => counts.remaining)} remaining; ${chunks.length} ${chunks.length === 1 ? "chunk" : "chunks"} in this invocation, ${formatDuration(invocationMs)}.`;
  const lines = [summary, ""];
  lines.push(
    formatTable(
      [
        "Experiment",
        "Title",
        "Cells",
        "Done",
        "Probed",
        "Failed",
        "Too long",
        "Remaining",
        "Settled",
        "Chunks",
        "Time",
      ],
      entries.map((entry) => [
        String(entry.experiment),
        entry.title,
        String(entry.counts.selected),
        String(entry.counts.done),
        String(entry.counts.probed),
        String(entry.counts.failed),
        String(entry.counts.tooLong),
        String(entry.counts.remaining),
        entry.settled ? "yes" : "no",
        String(entry.chunks.length),
        formatDuration(entry.timeMs),
      ]),
      { right: [2, 3, 4, 5, 6, 7, 9] },
    ),
  );
  // A cell on record as done with other than what its cell asks is
  // measured again, and is counted with what remains.
  for (const entry of entries) {
    const { remeasured } = entry.counts;
    if (remeasured > 0) {
      lines.push(
        `${countOf(remeasured)} of experiment ${String(entry.experiment)} ${remeasured === 1 ? "was" : "were"} measured with other than what ${remeasured === 1 ? "its cell asks" : "their cells ask"}, and ${remeasured === 1 ? "is" : "are"} measured again.`,
      );
    }
  }
  if (chunks.length > 0) {
    lines.push(
      "",
      formatTable(
        ["Experiment", "Chunk", "Started at", "Duration", "Ended with"],
        chunks.map((ran) => [
          String(ran.experiment),
          String(ran.record.chunk),
          ran.record.startedAt,
          formatDuration(ran.record.durationMs),
          endOf(ran.record),
        ]),
        { right: [0, 1] },
      ),
    );
  }
  return lines.join("\n");
}

// ---- Where the experiments stand ----------------------------------------------

/** Where one block stands, as `report` prints it. */
export interface BlockStanding {
  readonly cell: string;
  readonly band: string;
  readonly level: string;
  /**
   * `done` when the block was measured as its cell asks; `too-long`,
   * `probed` or `failed` as the state records it; `remeasured` when it is
   * on record as done with other than what its cell asks; `not-run` when
   * the state holds no record of it.
   */
  readonly status:
    | "done"
    | "remeasured"
    | "too-long"
    | "probed"
    | "failed"
    | "not-run";
  /** How long the probe of the block took, in milliseconds; null when it ran none. */
  readonly probeMs: number | null;
  /** How long the measured runs of the block took; null unless it is done. */
  readonly takenMs: number | null;
  /**
   * What is left to measure of the block is estimated at, in milliseconds:
   * its runs from its probe, less the share of them a suspended sweep
   * ended. Null when the block is done, too long, or when nothing is known
   * of what a run costs on its ledger.
   */
  readonly estimatedMs: number | null;
  /** The suspended sweep the block is in and how far it got; null in none. */
  readonly suspended: {
    readonly slotsDone: number;
    readonly slotsTotal: number;
  } | null;
}

/** Where the blocks of one ledger of an experiment stand. */
export interface LedgerStanding {
  readonly ledger: EvalLedger;
  readonly blocks: readonly BlockStanding[];
  readonly done: number;
  readonly tooLong: number;
  readonly failed: number;
  /** The blocks that remain: every one that is neither done nor too long. */
  readonly remaining: number;
  /**
   * What the blocks that remain are estimated at from their probes; null
   * when nothing is known yet of what a run costs on the ledger, or of one
   * of the blocks that remain.
   */
  readonly estimatedMs: number | null;
}

/** Where one experiment stands, ledger by ledger. */
export interface ExperimentStanding {
  readonly experiment: number;
  readonly title: string;
  readonly ledgers: readonly LedgerStanding[];
}

/**
 * Where the selected blocks of an experiment stand on each ledger, as the
 * state records them. Whether a block is done with for good is the
 * runner's reading (isSettled). The time of what remains is estimated from
 * the probes: a block costs its probe as many times as it has slots, its
 * warm-ups, its measured runs and its twin.
 */
export function standingOf(
  definition: ExperimentDefinition,
  state: ExperimentState,
  selected: readonly CampaignCellVariables[],
): readonly LedgerStanding[] {
  const open = interruptedSweeps(state);
  return EVAL_LEDGERS.filter((ledger) =>
    selected.some((cell) => ledgerOf(cell) === ledger),
  ).map((ledger) => {
    const blocks: BlockStanding[] = selected
      .filter((cell) => ledgerOf(cell) === ledger)
      .map((cell) => {
        const record = recordOf(state, cell);
        const suspended =
          open.find(({ sweep }) => sweep.cells.includes(cellName(cell))) ??
          null;
        const done = record?.status === "done" && isSettled(record, cell);
        const whole =
          done || record?.status === "too-long"
            ? null
            : estimateRunsMs(cell, state);
        const share =
          suspended === null
            ? 1
            : 1 - suspended.sweep.slotsDone / suspended.sweep.slotsTotal;
        return {
          cell: cellName(cell),
          band: cell.band,
          level: cell.migrationGranularity ?? "packed",
          status:
            record === undefined
              ? "not-run"
              : done
                ? "done"
                : record.status === "done"
                  ? "remeasured"
                  : record.status,
          probeMs:
            record === undefined || record.probeMs === 0
              ? null
              : record.probeMs,
          takenMs:
            record !== undefined && done
              ? record.durationMs - record.probeMs
              : null,
          estimatedMs: whole === null ? null : whole * share,
          suspended:
            suspended === null
              ? null
              : {
                  slotsDone: suspended.sweep.slotsDone,
                  slotsTotal: suspended.sweep.slotsTotal,
                },
        };
      });
    const remains = blocks.filter(
      (block) => block.status !== "done" && block.status !== "too-long",
    );
    const estimates = remains.map((block) => block.estimatedMs);
    return {
      ledger,
      blocks,
      done: blocks.filter((block) => block.status === "done").length,
      tooLong: blocks.filter((block) => block.status === "too-long").length,
      failed: blocks.filter((block) => block.status === "failed").length,
      remaining: remains.length,
      estimatedMs:
        remains.length === 0
          ? 0
          : estimates.every((ms): ms is number => ms !== null)
            ? estimates.reduce((sum, ms) => sum + (ms as number), 0)
            : null,
    };
  });
}

/** How long a run takes, as the report prints it: nothing, or a duration. */
function probeOf(ms: number | null): string {
  return ms === null ? "none" : formatDuration(ms);
}

/** What is left of a block, or what it took, as the report prints it. */
function runsOf(block: BlockStanding): string {
  if (block.status === "done") {
    return `took ${formatDuration(block.takenMs ?? 0)}`;
  }
  if (block.status === "too-long") {
    return "none: a run is past the limit";
  }
  if (block.estimatedMs === null) {
    return "unknown: nothing ran on the ledger yet";
  }
  // A block that ran no probe of its own is estimated by what a run costs
  // on its ledger, per work unit, which the probes of other blocks say.
  const estimate = `about ${formatDuration(block.estimatedMs)}${
    block.probeMs === null ? ", by the probes of other blocks" : ""
  }`;
  return block.suspended === null ? estimate : `${estimate} remain`;
}

/** The status of a block, as the report prints it. */
function statusOf(block: BlockStanding): string {
  switch (block.status) {
    case "remeasured":
      return "measured with other runs; to be measured again";
    case "probed":
      return block.suspended === null
        ? "probed; waiting for its sweep"
        : `probed; sweep suspended after ${String(block.suspended.slotsDone)} of ${String(block.suspended.slotsTotal)} runs`;
    case "not-run":
      return "not run";
    default:
      return block.status;
  }
}

/**
 * Where the experiments stand, as markdown: for each experiment a
 * heading, and for each ledger a table of its blocks and the line that
 * sums them up. A table is for a person to read and a document to hold.
 */
export function formatStanding(
  experiments: readonly ExperimentStanding[],
): string {
  const lines = ["# Where the experiments stand", ""];
  for (const { experiment, title, ledgers } of experiments) {
    lines.push(`## Experiment ${String(experiment)}: ${title}`, "");
    if (ledgers.length === 0) {
      lines.push("No block of the experiment is selected.", "");
      continue;
    }
    for (const { ledger, blocks, ...sums } of ledgers) {
      lines.push(`### ${ledger}`, "");
      lines.push(
        "| Block | Band | Level | Status | Probe | Runs |",
        "|---|---|---|---|---|---|",
      );
      for (const block of blocks) {
        lines.push(
          `| ${block.cell} | ${block.band} | ${block.level} | ${statusOf(block)} | ${probeOf(block.probeMs)} | ${runsOf(block)} |`,
        );
      }
      // Whether a block that remains has no probe of its own: what the
      // blocks that remain are estimated at stands then on the probes of
      // the ledger, not on theirs alone.
      const byOtherBlocks = blocks.some(
        (block) =>
          block.status !== "done" &&
          block.status !== "too-long" &&
          block.probeMs === null,
      );
      lines.push(
        "",
        `${String(sums.done)} of ${String(blocks.length)} blocks done, ${String(sums.tooLong)} too long, ${String(sums.failed)} failed; ${String(sums.remaining)} ${sums.remaining === 1 ? "remains" : "remain"}${
          sums.remaining === 0
            ? "."
            : sums.estimatedMs === null
              ? ", and nothing is known yet of what they cost."
              : `, estimated at ${formatDuration(sums.estimatedMs)} from ${byOtherBlocks ? "the probes of the ledger" : "their probes"}.`
        }`,
        "",
      );
    }
  }
  return lines.join("\n");
}

/** What the report of the standing is asked for: the experiments, the selection and where the reports are. */
export interface StandingOptions {
  /** The experiments to report on, by number; the four in order when undefined. */
  readonly experiments?: readonly number[];
  readonly reportDir: string;
  readonly ledger: EvalLedger | undefined;
  readonly only: string | undefined;
  /** Warm-up repetitions per cell; `CAMPAIGN.warmups` when undefined. */
  readonly warmups?: number;
  /** Measured repetitions per cell; `CAMPAIGN.runs` when undefined. */
  readonly runs?: number;
}

/**
 * Where the experiments stand, as markdown, read off the state files of
 * the directory of the reports; nothing is started and nothing is written.
 * An experiment none of whose cells the selection takes is reported with
 * no ledger. A state file that is not one the runner wrote is an error.
 */
export function reportStanding(options: StandingOptions): string {
  const reportDir = path.resolve(options.reportDir);
  const experiments = (
    options.experiments ?? EXPERIMENTS.map((entry) => entry.number)
  ).map((number) => {
    const definition = withRuns(
      experimentOf(number),
      options.runs,
      options.warmups,
    );
    const selected = selectCells(definition, {
      ledger: options.ledger,
      only: options.only,
    });
    const state = readState(
      path.join(reportDir, stateFileName(number)),
      number,
    );
    return {
      experiment: number,
      title: definition.title,
      ledgers: standingOf(definition, state, selected),
    };
  });
  return formatStanding(experiments);
}
