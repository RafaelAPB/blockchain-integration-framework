/*
 * The runner of an experiment of the campaign. It takes the cells of the
 * experiment as its grid lists them, cheapest first, and measures them
 * band by band until the next measurement would exceed the time an
 * invocation may take: a campaign is run in chunks, each an invocation of
 * the script, and each chunk leaves a state file behind
 * (experiment-N-state.json, in the directory of the reports) that the next
 * one picks up. The runner knows no cell in particular: the grids are data
 * (experiments.ts), and what a cell is scheduled by is its band, an
 * attribute of the cell.
 *
 * A cell runs in two steps. First one run of it on its own, the probe,
 * which tells how long a run of the cell takes and warms the process; a
 * probe past half an hour makes the cell too long, and the cell is
 * recorded so and skipped. Then its measured runs, in a sweep: the cells
 * of the band whose probe ran are handed to the reporter together, as many
 * as fit what remains of the chunk, and the reporter interleaves their
 * runs, the warm-ups of every cell first and the measured runs after
 * them, so that a drift of the machine does not align with a cell. A cell
 * is a sweep of its own when it is alone in what fits.
 *
 * A sweep does not have to fit a chunk. The budget of the chunk is looked
 * at before each of its slots: spent, the invocation takes none, the slot
 * that runs is allowed to end, and the invocation stops with the word
 * `suspended`. What each run measured is in no report until the sweep is
 * over, so it is kept elsewhere meanwhile: the reporter persists every run
 * in a journal beside the reports as it ends, and the invocation that
 * follows takes the sweep up after the run that ended last. A run that was
 * in flight when a process ended is in no journal, and is measured again.
 * A sweep is resumed only under the code and the options it began with,
 * which its journal records: under others the sweep starts again from its
 * first run, and the journal is set aside, never deleted.
 *
 * The sweep is in the state as well: when it began, how many of its runs
 * are over, and how it ended. The state is written after each run, which
 * the runner sees through the scenario it builds for it. A sweep that no
 * invocation ended and of which no journal is left is recorded
 * `interrupted`, and its cells are measured again from their first run.
 *
 * A cell can be asked to be measured again (`--remeasure`): what it left
 * in the directory is moved under superseded/, the state records it, and
 * the cell is one that never ran.
 *
 * What a cell costs is learned from the state: from the probe of the cell
 * itself, or from the cells that ran before it on its ledger, counted per
 * entry and per member, among those of its band when there are (a band
 * holds cells of a similar size). Nothing being known of a ledger, its
 * smallest pending cell is run to learn: the first probe of the smallest
 * cell.
 *
 * A cell that wrote its report leaves its manifest beside it and its line
 * in the registry of the directory when the reporter wrote neither, so
 * that every cell of the campaign is traceable whatever the reporter does.
 *
 * A cell is done when the state says it was measured as its cell asks:
 * with the warm-ups and the measured runs the campaign gives it. What a
 * cell asks changes with the campaign; a cell measured with other numbers
 * is measured again, and the figures that were not asked for are never
 * stood on. A cell that fails is recorded failed, and the invocation that
 * follows tries it again: an invocation takes each cell once.
 *
 * The decisions of the runner (which cell is probed, which cells are swept
 * together, whether they fit the budget) are pure functions of the cells
 * and of the state, so that they are tried without running a cell;
 * runChunk is the loop around them.
 */

import { createHash } from "crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "fs";
import path from "path";

import { codeFingerprint } from "../eval-campaign/codes";

import {
  CampaignCellVariables,
  EVAL_LEDGERS,
  EXPERIMENTS,
  ExperimentDefinition,
  campaignScenarioFactory,
  experimentOf,
  scopeEntriesOf,
  withRuns,
} from "./experiments";
import {
  appendSweepJournal,
  evalManifestFileName,
  filterByCellName,
  readSweepJournal,
  sizeOf,
  SweepJournalHead,
  SweepJournalRead,
  SweepSlot,
  sweepJournalFileName,
  SWEEP_JOURNAL_SCHEMA_VERSION,
  writeManifest,
} from "./eval-manifest";
import { appendRegistry } from "./eval-registry";
import { agreementMembersUnder } from "./eval-faults";
import { buildEvalRealScenario } from "../scenarios/eval-real-scenario";
import { BlockLedgerSession, startBlockLedgers } from "./eval-block-ledgers";
import {
  EvalCellOptions,
  EvalCellResult,
  EvalEnvVariables,
  EvalLedger,
  evalLedgerOf,
  evalOperationLogFileName,
  EvalScenarioFactory,
  defaultMaxLoad,
  evalReportFileName,
  runEvalCells,
  SweepSuspendedError,
} from "./eval-reporter";

/** The version of the shape of the state file. */
export const RUNNER_SCHEMA_VERSION = 2;

/** The chunk an invocation may take when none is given, in minutes. */
export const DEFAULT_CHUNK_MINUTES = 10;

/** No run may take longer than this, in milliseconds: a cell whose probe does is recorded as too long and skipped. */
export const MAX_RUN_MS = 30 * 60_000;

/**
 * How many runs the guarded twin of a cell is counted as when a cell is
 * estimated: it runs the migration once more and checks the invariants at
 * every transition, which costs about a run with its post-conditions.
 */
export const TWIN_RUNS = 1;

/** The name of a cell: the stem of the name of its report. */
export function cellName(variables: EvalEnvVariables): string {
  return evalReportFileName(variables).replace(/\.json$/, "");
}

/** The name of the state file of an experiment, in the directory of the reports. */
export function stateFileName(experiment: number): string {
  return `experiment-${experiment}-state.json`;
}

/** The options cells are run with: those of the reporter, with the builder of the scenarios of their runs, which the runner always names. */
export type CellRunOptions = EvalCellOptions & {
  readonly scenarioFactory: EvalScenarioFactory;
};

/**
 * Runs cells through the reporter in one call: the probe of one cell
 * alone (one run, no report, no guardrail), or the measured runs of the
 * cells with their warm-ups and their reports, interleaved by the reporter.
 * One result per cell, in the order of the cells.
 */
export type CellRunner = (
  cells: readonly CampaignCellVariables[],
  options: CellRunOptions,
) => Promise<readonly EvalCellResult[]>;

/**
 * The error of a cell of the node whose scenario the reporter built
 * without the factory it was given. The reporter builds each scenario
 * through the factory of the options; a reporter that has no such seam
 * builds the scenario of the simulated pair whatever the ledger of the
 * cell says, and a cell of the node would come out measured on the wrong
 * ledger, named after the right one.
 */
export class ScenarioFactoryIgnoredError extends Error {
  constructor(ledger: EvalLedger) {
    super(
      `the reporter built no scenario of the ${ledger} cell through the scenario factory it was given: it has no factory seam yet, and a ${ledger} cell would be measured on the simulated pair`,
    );
    this.name = "ScenarioFactoryIgnoredError";
  }
}

/** Whether the error says that a cell cannot run in this build, and that it is to wait rather than to fail. */
function awaitsWiring(error: unknown): error is Error {
  return error instanceof Error && error.name === "ScenarioFactoryIgnoredError";
}

/** The message of an error, or the error as text. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs cells through the reporter: the runEvalCells of the reporter, which the cell runner wraps. */
export type CellRun = (
  cells: readonly EvalEnvVariables[],
  options: EvalCellOptions,
) => Promise<readonly EvalCellResult[]>;

/**
 * The variables of the cells as the reporter takes them. The band is what
 * the runner schedules a cell by, and no variable of a cell: it stays out
 * of the report, of the manifest, of the registry and of the tables.
 */
export function reporterVariablesOf(
  variables: CampaignCellVariables,
): EvalEnvVariables {
  const { band: _band, ...ofTheReporter } = variables;
  return ofTheReporter;
}

/**
 * Runs cells through the reporter, handing it the builder of the
 * scenarios, and leaves the manifest and the line of the registry of each
 * cell that wrote its report when the reporter wrote neither.
 */
export function reporterCellRunnerOf(runCells: CellRun): CellRunner {
  return async (cells, options) => {
    const results = await runCells(cells.map(reporterVariablesOf), options);
    for (const result of results) {
      await traceCell(result);
    }
    return results;
  };
}

/** The cell runner of the campaign: the reporter of the package. */
export const reporterCellRunner: CellRunner =
  reporterCellRunnerOf(runEvalCells);

/**
 * Writes the manifest and the line of the registry of a cell that wrote its
 * report when the reporter wrote neither. The reporter writes a report, and
 * a report says what the figures are; the manifest beside it and the line
 * in the registry say of what code and in what order of runs they were
 * measured. A manifest that is already there says the reporter wrote both,
 * and nothing is written twice; the registry is only ever appended to.
 */
async function traceCell(result: EvalCellResult): Promise<void> {
  if (result.reportPath === null) {
    return;
  }
  const manifest = path.join(
    path.dirname(result.reportPath),
    evalManifestFileName(result.variables),
  );
  if (existsSync(manifest)) {
    return;
  }
  await writeManifest(result);
  appendRegistry(result);
}

// ---- The state ---------------------------------------------------------------

/** Where a cell stands: probed (its probe ran, its measured runs did not finish), done, too long, or failed. */
export type CellStatus = "probed" | "done" | "too-long" | "failed";

/** What the state records of one cell. */
export interface CellRecord {
  /** The name of the cell: the stem of the name of its report. */
  readonly cell: string;
  readonly ledger: EvalLedger;
  /** The variables the cell ran with, the number of measured runs it got included. */
  readonly variables: CampaignCellVariables;
  readonly status: CellStatus;
  /** When the runner took the cell, in ISO 8601 form: the start of its probe. */
  readonly startedAt: string;
  /** When the runner was done with it, in ISO 8601 form. */
  readonly finishedAt: string;
  /** How long the probe took, in milliseconds: one run of the cell, its scenario and its post-condition checks; 0 when the probe itself failed. */
  readonly probeMs: number;
  /** The measured runs the cell got; null when it did not reach them. */
  readonly runs: number | null;
  /**
   * How long the runner spent on the cell, in milliseconds: its probe, and
   * in a sweep the runs of the cell alone, which the runner times as it
   * builds the scenario of each.
   */
  readonly durationMs: number;
  /** What failed in the cell; null when nothing did. */
  readonly error: string | null;
  /**
   * True of a cell the runner found measured in the directory of the
   * reports already, whose record is read off the manifest beside its
   * report. Its times are those its runs logged, which are shorter than
   * the runs themselves, so the record says nothing of what a run costs.
   */
  readonly measuredBefore?: true;
}

/**
 * What the state records of one sweep: the cells the reporter measured in
 * one call, their runs interleaved. The state is written after each run,
 * so that a sweep an invocation was stopped over says how far it got.
 */
export interface SweepRecord {
  readonly band: string;
  readonly ledger: EvalLedger;
  /** The cells of the sweep, in the order of the line. */
  readonly cells: readonly string[];
  /** The measured runs of each cell of the sweep. */
  readonly runs: number;
  /** The warm-up runs of each cell of the sweep. */
  readonly warmups: number;
  /** The runs of the sweep: the warm-ups, the measured runs and the twin of every cell. */
  readonly slotsTotal: number;
  /** The runs over when the sweep ended, or when the invocation that ran it was stopped. */
  readonly slotsDone: number;
  /** When the sweep began, in ISO 8601 form. */
  readonly startedAt: string;
  /**
   * When the sweep ended, or when the invocation that followed one that was
   * stopped over it recorded it; null while the sweep runs and until the
   * invocation that was stopped over it is followed by another.
   */
  readonly finishedAt: string | null;
  /**
   * How the sweep ended: `done` when the reporter wrote the reports of its
   * cells; `failed` when it threw; `interrupted` when an invocation was
   * stopped over it and no journal of it is left, as the invocation that
   * follows records it; `superseded` when it was set aside before it ended,
   * because the code or the options are no longer those it began with or
   * because a cell of it was asked to be measured again. Null while the
   * sweep runs and while it is suspended.
   */
  readonly outcome: "done" | "failed" | "interrupted" | "superseded" | null;
}

/**
 * What the state records of a cell that was asked to be measured again:
 * what it left in the directory was moved under superseded/, and the cell
 * is one that never ran. Nothing is deleted: the record is kept here as it
 * stood, and the files are where `to` says.
 */
export interface SupersededRecord {
  /** The name of the cell: the stem of the name of its report. */
  readonly cell: string;
  readonly ledger: EvalLedger;
  /** When its files were moved, in ISO 8601 form. */
  readonly at: string;
  /** The directory they went to, relative to the directory of the reports. */
  readonly to: string;
  /** The files of the cell that were there and moved, by their names. */
  readonly files: readonly string[];
  /** The record the state held of the cell, as it stood; null when it held none. */
  readonly record: CellRecord | null;
  /** The places, among the sweeps of the state, of those that held the cell and had not ended: they were set aside with it. */
  readonly sweeps: readonly number[];
}

/** The state of an experiment: one record per cell the runner took, in the order it took them, one per sweep in the order they began, and one per cell asked to be measured again, in the order they were. */
export interface ExperimentState {
  readonly schemaVersion: typeof RUNNER_SCHEMA_VERSION;
  readonly experiment: number;
  readonly cells: readonly CellRecord[];
  readonly sweeps: readonly SweepRecord[];
  /** The cells asked to be measured again. Absent in a state written before any was. */
  readonly superseded?: readonly SupersededRecord[];
}

/** A state with no cell, no sweep and nothing superseded in it. */
export function emptyState(experiment: number): ExperimentState {
  return {
    schemaVersion: RUNNER_SCHEMA_VERSION,
    experiment,
    cells: [],
    sweeps: [],
    superseded: [],
  };
}

/**
 * The state of an experiment off its file: empty when the file is not
 * there yet. A file that is there and is not a state of the experiment is
 * an error, never read as empty: a campaign is not restarted by a file
 * that was damaged.
 */
export function readState(file: string, experiment: number): ExperimentState {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyState(experiment);
    }
    throw error;
  }
  const state = JSON.parse(text) as ExperimentState;
  if (
    state.schemaVersion !== RUNNER_SCHEMA_VERSION ||
    state.experiment !== experiment ||
    !Array.isArray(state.cells) ||
    !Array.isArray(state.sweeps)
  ) {
    throw new Error(
      `the state file ${file} is not a state of experiment ${experiment} that this runner reads (schema ${String(state.schemaVersion)}, experiment ${String(state.experiment)})`,
    );
  }
  return state;
}

/** The state with the record of a cell in place of the one it had, or added at its end. */
export function withRecord(
  state: ExperimentState,
  record: CellRecord,
): ExperimentState {
  const others = state.cells.filter((cell) => cell.cell !== record.cell);
  return { ...state, cells: [...others, record] };
}

/** The record the state holds of a cell, by its name. */
export function recordOf(
  state: ExperimentState,
  cell: EvalEnvVariables,
): CellRecord | undefined {
  return state.cells.find((record) => record.cell === cellName(cell));
}

/**
 * The state with a sweep in place of the one at that place, or added at
 * the end: the sweep an invocation runs is written after each of its runs.
 */
export function withSweep(
  state: ExperimentState,
  sweep: SweepRecord,
  at: number | null = null,
): { readonly state: ExperimentState; readonly at: number } {
  if (at === null) {
    return {
      state: { ...state, sweeps: [...state.sweeps, sweep] },
      at: state.sweeps.length,
    };
  }
  return {
    state: {
      ...state,
      sweeps: state.sweeps.map((held, index) => (index === at ? sweep : held)),
    },
    at,
  };
}

/**
 * Whether a record of the state says the cell was measured as its cell
 * asks: done, with the warm-ups and the measured runs the campaign gives
 * it. What a cell asks changes with the campaign (its run count, its
 * warm-ups); a cell measured with what its cell asks no longer is not
 * done, and the runner measures it again rather than standing on figures
 * that were not asked for.
 */
export function measuredAsAsked(
  record: CellRecord,
  variables: CampaignCellVariables,
): boolean {
  return (
    record.status === "done" &&
    record.runs === variables.runs &&
    record.variables.warmups === variables.warmups
  );
}

/**
 * Whether the state is done with a cell for good: its record says it was
 * too long, or that it was measured as its cell asks. A cell whose last
 * attempt failed is not done with: the invocation that follows tries it
 * again, because a cell that failed is a cell without figures, and the
 * causes of a failure pass (a node that was down, a tree that was being
 * edited).
 */
export function isSettled(
  record: CellRecord | undefined,
  variables: CampaignCellVariables,
): boolean {
  if (
    record === undefined ||
    record.status === "probed" ||
    record.status === "failed"
  ) {
    return false;
  }
  return record.status !== "done" || measuredAsAsked(record, variables);
}

/**
 * The sweeps no invocation ended: those the state holds as never ended,
 * which are the ones suspended or stopped over. The invocation that
 * follows either resumes them from their journal or closes them.
 */
export function interruptedSweeps(
  state: ExperimentState,
): readonly { readonly at: number; readonly sweep: SweepRecord }[] {
  return state.sweeps
    .map((sweep, at) => ({ at, sweep }))
    .filter(({ sweep }) => sweep.finishedAt === null);
}

/**
 * Writes the state to its file whole: to a temporary name first, renamed
 * over the name of the file once it is all there, so that a runner that is
 * stopped as it writes leaves the state of the step before.
 */
export function saveState(file: string, state: ExperimentState): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const partial = `${file}.partial`;
  writeFileSync(partial, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(partial, file);
}

/** The part of a manifest the runner reads off a cell measured before it saw it. */
interface ManifestOfAMeasuredCell {
  readonly runs?: readonly {
    readonly measured?: unknown;
    readonly startedAt?: unknown;
    readonly durationMs?: unknown;
  }[];
  readonly variables?: { readonly runs?: unknown; readonly warmups?: unknown };
}

/**
 * The record of a cell that was measured in the directory of the reports
 * already, as its cell asks: its report and the manifest beside it are
 * both there, and the manifest says the warm-ups and the number of
 * measured runs the campaign gives. The record is read off the manifest.
 * Null when a file is missing, when the manifest says nothing of runs, and
 * when the cell was measured with another number: the report is then that
 * of another asking, and the cell is measured again over it.
 *
 * The experiments share cells: the reference cell, 10 contracts of 100
 * holders at packed with the committee of the campaign, is a cell of the
 * experiment on the size of the state and one of the experiment on the
 * size of the committee. A cell measured once in a directory is not
 * measured again over its report: the runner records it as it stands, and
 * its line in the registry stays the one it has.
 */
export function measuredAlready(
  variables: CampaignCellVariables,
  reportDir: string,
): CellRecord | null {
  const manifestFile = path.join(reportDir, evalManifestFileName(variables));
  const reportFile = path.join(reportDir, evalReportFileName(variables));
  if (!existsSync(manifestFile) || !existsSync(reportFile)) {
    return null;
  }
  let manifest: ManifestOfAMeasuredCell;
  try {
    manifest = JSON.parse(
      readFileSync(manifestFile, "utf8"),
    ) as ManifestOfAMeasuredCell;
  } catch {
    return null;
  }
  const runs = manifest.runs;
  if (!Array.isArray(runs) || runs.length === 0) {
    return null;
  }
  const starts = runs.flatMap((run) => {
    const at = Date.parse(String(run.startedAt));
    return Number.isFinite(at) ? [at] : [];
  });
  if (starts.length === 0) {
    return null;
  }
  const ends = runs.flatMap((run) => {
    const at = Date.parse(String(run.startedAt));
    return Number.isFinite(at) && typeof run.durationMs === "number"
      ? [at + run.durationMs]
      : [];
  });
  const measured =
    typeof manifest.variables?.runs === "number"
      ? manifest.variables.runs
      : runs.filter((run) => run.measured === true).length;
  // Measured as its cell asks, and not with another number of runs or of
  // warm-ups.
  if (
    measured !== variables.runs ||
    manifest.variables?.warmups !== variables.warmups
  ) {
    return null;
  }
  const startedAt = Math.min(...starts);
  // A run whose length the manifest does not give ends where it started.
  const finishedAt =
    ends.length === 0 ? Math.max(...starts) : Math.max(...ends);
  return {
    cell: cellName(variables),
    ledger: variables.ledger,
    variables: { ...variables, runs: measured },
    status: "done",
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    probeMs: 0,
    runs: measured,
    durationMs: finishedAt - startedAt,
    error: null,
    measuredBefore: true,
  };
}

// ---- What a cell costs -------------------------------------------------------

/**
 * The work a run of a cell does, in the units its time is counted in: the
 * entries of its scope, read once by each member and written once, which
 * the size of the committee multiplies.
 */
export function workUnitsOf(variables: EvalEnvVariables): number {
  return scopeEntriesOf(variables) * (variables.committeeSize + 1);
}

/** The level of a cell as its variables make it: packed when they name none. */
function levelOf(variables: EvalEnvVariables): string {
  return variables.migrationGranularity ?? "packed";
}

/** What the state knows of the cost of a run of a cell, from a cell that ran: its band, its level, and its time per work unit. */
interface KnownSlot {
  readonly band: string;
  readonly level: string;
  readonly slotMs: number;
  readonly workUnits: number;
}

/**
 * The cost of a run of each cell the state holds on the ledger, per work
 * unit: a done cell gives the time of the cell spread over its runs (the
 * probe, the warm-ups, the measured runs and the twin), and a cell whose
 * probe alone ran gives its probe. A cell too long or failed says nothing
 * of what a run costs and is left out, and so is one measured before the
 * runner saw it.
 */
function knownSlotsOf(ledger: EvalLedger, state: ExperimentState): KnownSlot[] {
  return state.cells.flatMap((record): KnownSlot[] => {
    if (record.ledger !== ledger || record.measuredBefore === true) {
      return [];
    }
    const of = (slotMs: number): KnownSlot[] => [
      {
        band: record.variables.band,
        level: levelOf(record.variables),
        slotMs,
        workUnits: workUnitsOf(record.variables),
      },
    ];
    switch (record.status) {
      case "done":
        return of(
          record.durationMs /
            (1 + record.variables.warmups + (record.runs ?? 0) + TWIN_RUNS),
        );
      case "probed":
        return of(record.probeMs);
      default:
        return [];
    }
  });
}

/**
 * How long one run of the cell is estimated to take, in milliseconds: its
 * own probe when it ran; else the cost of a run of the cells that ran
 * before it on its ledger, per work unit, taken at its highest, so that
 * the estimate errs toward the long side. The cells of its band are asked
 * first (they are of a similar size), and among a group those of its level
 * when there are. Null when nothing ran on the ledger of the cell.
 */
export function estimateSlotMs(
  variables: CampaignCellVariables,
  state: ExperimentState,
): number | null {
  const own = state.cells.find(
    (record) =>
      record.status === "probed" && record.cell === cellName(variables),
  );
  if (own !== undefined) {
    return own.probeMs;
  }
  const known = knownSlotsOf(variables.ledger, state);
  if (known.length === 0) {
    return null;
  }
  const ofTheLevel = (slots: readonly KnownSlot[]): readonly KnownSlot[] => {
    const of = slots.filter((slot) => slot.level === levelOf(variables));
    return of.length > 0 ? of : slots;
  };
  const ofTheBand = known.filter((slot) => slot.band === variables.band);
  const pool = ofTheLevel(ofTheBand.length > 0 ? ofTheBand : known);
  const perUnit = Math.max(...pool.map((slot) => slot.slotMs / slot.workUnits));
  return perUnit * workUnitsOf(variables);
}

/**
 * How long the measured runs of a cell are estimated to take, in
 * milliseconds, its probe over: the warm-ups, the measured runs and the
 * twin. Null when nothing is known of its ledger.
 */
export function estimateRunsMs(
  variables: CampaignCellVariables,
  state: ExperimentState,
): number | null {
  const slotMs = estimateSlotMs(variables, state);
  if (slotMs === null) {
    return null;
  }
  return slotMs * (variables.warmups + variables.runs + TWIN_RUNS);
}

// ---- The plan of a chunk -----------------------------------------------------

/** A band with the cells of a line that are in it, in the order of the line. */
export interface CellBand {
  readonly band: string;
  readonly cells: readonly CampaignCellVariables[];
}

/**
 * The bands of a line of cells, in the order of the line: the cells of a
 * band are those of the line that carry it, wherever they stand in the
 * line. The runner takes the bands in this order, and the cells of a band
 * in the order of the line.
 */
export function bandsOf(
  cells: readonly CampaignCellVariables[],
): readonly CellBand[] {
  const bands = new Map<string, CampaignCellVariables[]>();
  for (const cell of cells) {
    const inTheBand = bands.get(cell.band);
    if (inTheBand === undefined) {
      bands.set(cell.band, [cell]);
    } else {
      inTheBand.push(cell);
    }
  }
  return [...bands].map(([band, ofTheBand]) => ({ band, cells: ofTheBand }));
}

/** What an invocation has spent of its budget when it decides of a cell. */
export interface ChunkBudget {
  /** The time the invocation may take, in milliseconds. */
  readonly budgetMs: number;
  /** The time it spent already, in milliseconds. */
  readonly spentMs: number;
  /** The sweeps the invocation started already: one that started none puts the first cell it cannot hold off for good, and says that the chunk is too small. */
  readonly sweeps: number;
  /** The probes without an estimate the invocation started already: the first is started whatever the budget says, and no second one at the end of an invocation. */
  readonly firstProbes: number;
}

/** A duration in minutes, as a sentence gives it. */
function minutes(ms: number): string {
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** What the runner decides of one cell: it is probed now, or it waits for a later invocation. */
export interface ProbePlan {
  readonly action: "run" | "defer";
  /** Why, in a sentence. */
  readonly reason: string;
  /** How long the probe is estimated to take, in milliseconds; null when nothing is known of the ledger of the cell. */
  readonly estimatedMs: number | null;
  /** True of a probe put off because it is estimated longer than the whole chunk: no invocation of that chunk would ever make it. */
  readonly beyondTheChunk: boolean;
}

/**
 * Whether an invocation probes a cell now. The probe is one run of the
 * cell: what the state knows of a run of the cell, or of a run of the
 * cells that ran before it on its ledger. A cell of a ledger nothing is
 * known about has no estimate: it is probed when the invocation started no
 * cell yet (the first probe of the smallest cell that remains on that
 * ledger) and waits otherwise.
 */
export function planProbe(
  variables: CampaignCellVariables,
  state: ExperimentState,
  budget: ChunkBudget,
): ProbePlan {
  const name = cellName(variables);
  const estimatedMs = estimateSlotMs(variables, state);
  if (estimatedMs === null) {
    return budget.firstProbes === 0
      ? {
          action: "run",
          reason: `nothing is known yet of the ${variables.ledger} ledger: the probe of ${name} tells`,
          estimatedMs,
          beyondTheChunk: false,
        }
      : {
          action: "defer",
          reason: `nothing is known yet of the ${variables.ledger} ledger, and a first probe is not started at the end of an invocation`,
          estimatedMs,
          beyondTheChunk: false,
        };
  }
  if (budget.spentMs + estimatedMs <= budget.budgetMs) {
    return {
      action: "run",
      reason: "the probe fits the budget",
      estimatedMs,
      beyondTheChunk: false,
    };
  }
  const remaining = Math.max(0, budget.budgetMs - budget.spentMs);
  // A probe longer than the whole chunk would be put off by every
  // invocation of that chunk, for ever: the reason says what to do.
  const beyondTheChunk = estimatedMs > budget.budgetMs;
  return {
    action: "defer",
    reason: beyondTheChunk
      ? `the probe of ${name} is estimated at ${minutes(estimatedMs)}, more than the whole chunk of ${minutes(budget.budgetMs)}: give the invocation a larger --chunk-minutes`
      : `the probe of ${name} is estimated at ${minutes(estimatedMs)}, and ${minutes(remaining)} of the budget remain`,
    estimatedMs,
    beyondTheChunk,
  };
}

/** What the runner decides of the cells of a band whose probe ran: which of them are swept together now, and why the sweep stops where it does. */
export interface SweepPlan {
  /** The cells of the sweep, in the order of the line; none when the budget of the chunk is spent or no cell of the band is probed. */
  readonly cells: readonly CampaignCellVariables[];
  /** How long the sweep is estimated to take, in milliseconds. */
  readonly estimatedMs: number;
  /** Why the sweep stops where it does, in a sentence. */
  readonly reason: string;
}

/**
 * The cells an invocation sweeps together, given what the state knows and
 * what the invocation has left of its budget: the probed cells of a band
 * are taken in the order of the line while the runs of the next fit what
 * remains, so that the cells of a band that fit the chunk are measured in
 * one interleaved sweep. The first of them is taken even when its runs do
 * not fit: a sweep does not have to fit a chunk, since it is suspended
 * when the budget is spent and resumed by the invocation that follows. No
 * sweep is started on a budget already spent, though, since it would take
 * no slot: none is. How long a block is for good is decided by its runs,
 * not by its block: a cell is too long when its probe, which is one run
 * of it, is past the limit of a run (MAX_RUN_MS), never because the block
 * is longer than the chunk.
 */
export function planSweep(
  ready: readonly CampaignCellVariables[],
  state: ExperimentState,
  budget: ChunkBudget,
): SweepPlan {
  const cells: CampaignCellVariables[] = [];
  let estimatedMs = 0;
  if (budget.spentMs >= budget.budgetMs && ready.length > 0) {
    // A sweep started now would take no slot before it was suspended.
    return {
      cells,
      estimatedMs,
      reason: `the budget of the chunk is spent, and the sweep of ${cellName(ready[0] as CampaignCellVariables)} is left to the invocation that follows`,
    };
  }
  for (const variables of ready) {
    const runsMs = estimateRunsMs(variables, state);
    if (runsMs === null) {
      // A cell without a probe ends the sweep: nothing says what it costs.
      return {
        cells,
        estimatedMs,
        reason: `${cellName(variables)} has no probe: the sweep stops before it`,
      };
    }
    if (
      cells.length > 0 &&
      budget.spentMs + estimatedMs + runsMs > budget.budgetMs
    ) {
      // What the sweep leaves of the budget for the cell it stops at.
      const remaining = Math.max(
        0,
        budget.budgetMs - budget.spentMs - estimatedMs,
      );
      return {
        cells,
        estimatedMs,
        reason: `the measured runs of ${cellName(variables)} are estimated at ${minutes(runsMs)}, and ${minutes(remaining)} of the budget remain`,
      };
    }
    cells.push(variables);
    estimatedMs += runsMs;
  }
  if (cells.length === 0) {
    return { cells, estimatedMs, reason: "no cell of the band is probed yet" };
  }
  // A sweep that does not fit what remains of the budget is taken all the
  // same: it is suspended when the budget is spent, and resumed after.
  const fits = budget.spentMs + estimatedMs <= budget.budgetMs;
  return {
    cells,
    estimatedMs,
    reason: fits
      ? "every probed cell of the band fits the budget"
      : `the sweep is estimated at ${minutes(estimatedMs)} for ${minutes(Math.max(0, budget.budgetMs - budget.spentMs))} of the budget: it is suspended when the budget is spent, and the invocation that follows resumes it`,
  };
}

// ---- The journal of a sweep --------------------------------------------------

/** What a sweep is resumed under: the code it began with and the options it was asked for. A sweep resumes only when both are those of the invocation. */
export interface SweepIdentity {
  /** The fingerprint of the code of the package (codeFingerprint). */
  readonly code: string;
  /** The digest of the options of the sweep (optionsDigestOf). */
  readonly options: string;
}

/** A value with its keys in order and its undefined members left out, wherever they are nested: what two readings of the same options stringify alike. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, held]) => held !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(
    entries.map(([key, held]) => [key, canonical(held)]),
  );
}

/**
 * The digest of what a sweep is asked for: the experiment, the cells, the
 * runs, the warm-ups, the seed, the ledger and the options of the
 * scenarios (the guardrail and the delay of a fault). A sweep is resumed
 * under the digest it began with; another digest, even on the same cells,
 * starts it again from its first run, since the runs that ended were asked
 * for by other words. The budget, the filter of the selection and the
 * threshold of the load are not part of it: they say when a slot runs and
 * what is said of it, never what a run measures.
 */
export function optionsDigestOf(
  experiment: number,
  cells: readonly CampaignCellVariables[],
  options: Pick<
    CellRunOptions,
    "runs" | "warmups" | "seed" | "guardrail" | "delayMs"
  >,
): string {
  const first = cells[0];
  const asked = {
    experiment,
    cells: cells.map(reporterVariablesOf),
    runs: options.runs,
    warmups: options.warmups ?? 0,
    seed: options.seed ?? first?.seed ?? 0,
    ledger: first?.ledger ?? "evm-fabric",
    guardrail: options.guardrail === false ? "off" : "on",
    delayMs: options.delayMs ?? null,
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(asked)))
    .digest("hex");
}

/** A sweep no invocation ended, at its place in the state. */
export interface OpenSweep {
  readonly at: number;
  readonly sweep: SweepRecord;
}

/**
 * The directory under which what was set aside is kept: superseded/<UTC
 * time stamp> in the directory of the reports, a directory of its own each
 * time, so that nothing set aside is ever written over.
 */
export const SUPERSEDED_DIRECTORY = "superseded";

/** A moment as the name of a directory takes it: the stamp of UTC with its colons and its dot as hyphens, as some systems refuse them in a name. */
function stampOf(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, "-");
}

/**
 * Makes the directory under which what is set aside at that moment is
 * kept, and gives its path. Two settings aside in the same millisecond do
 * not share one: the second is given the next number.
 */
function makeSupersededDirectory(reportDir: string, now: number): string {
  const root = path.join(reportDir, SUPERSEDED_DIRECTORY);
  const stamp = stampOf(now);
  let directory = path.join(root, stamp);
  for (let count = 2; existsSync(directory); count += 1) {
    directory = path.join(root, `${stamp}-${String(count)}`);
  }
  mkdirSync(directory, { recursive: true });
  return directory;
}

/**
 * Moves a file under the directory given, keeping its name, when the file
 * is there; gives the file it went to, or null when there was none.
 * Nothing is deleted: the file is where it can be found again.
 */
function moveAside(file: string, directory: string): string | null {
  if (!existsSync(file)) {
    return null;
  }
  const to = path.join(directory, path.basename(file));
  renameSync(file, to);
  return to;
}

/** What became of a sweep no invocation ended when the invocation looked at its journal. */
type OpenSweepFate =
  /** It is taken up after the run that ended last. */
  | {
      readonly kind: "resume";
      readonly open: OpenSweep;
      readonly journal: SweepJournalRead;
      readonly file: string;
    }
  /** It waits: not every cell of it is selected, and a sweep resumes whole or not at all. */
  | { readonly kind: "waits"; readonly open: OpenSweep }
  /** It is closed and its cells measured again from their first run. `why` says why, and `keptAside` names the journal that was set aside, when one was. */
  | {
      readonly kind: "closed";
      readonly open: OpenSweep;
      readonly why: string;
      readonly keptAside: string | null;
    };

/**
 * What the invocation does with a sweep no invocation ended. It resumes
 * when its journal is there, is whole, vouches for what the operation logs
 * hold, and records the code and the options of this invocation. It waits
 * when a cell of it is not selected. Otherwise it is closed: the sweep has
 * no journal to stand on (a runner that kept none, or a journal that
 * says other words), and its journal, when there is one, is set aside.
 */
function fateOf(open: OpenSweep, context: ChunkContext): OpenSweepFate {
  const { sweep, at } = open;
  const names = sweep.cells;
  const cells = context.cellsNamed(names);
  if (cells === null) {
    return {
      kind: "closed",
      open,
      why: "the grid no longer holds every cell of the sweep",
      keptAside: null,
    };
  }
  if (!cells.every((cell) => context.isSelected(cell))) {
    return { kind: "waits", open };
  }
  const file = path.join(
    context.reportDir,
    sweepJournalFileName(context.experiment, at),
  );
  let journal: SweepJournalRead | null;
  try {
    journal = readSweepJournal(file);
  } catch (error) {
    return {
      kind: "closed",
      open,
      why: `its journal cannot be read (${messageOf(error)})`,
      keptAside: context.keepAside(file),
    };
  }
  if (journal === null) {
    return {
      kind: "closed",
      open,
      why: "no journal of it is left",
      keptAside: null,
    };
  }
  const { head } = journal;
  const first = cells[0] as CampaignCellVariables;
  const identity = context.identity(cells, first.runs, first.warmups);
  // Other words than those the sweep began with start it again.
  if (head.code !== identity.code || head.options !== identity.options) {
    return {
      kind: "closed",
      open,
      why:
        head.code !== identity.code
          ? `the code changed since the sweep began (its journal was begun under ${head.code.slice(0, 12)}, and the tree is ${identity.code.slice(0, 12)})`
          : `the options changed since the sweep began`,
      keptAside: context.keepAside(file),
    };
  }
  // The journal vouches for the bytes of the operation logs: a log that
  // holds fewer is not the one the runs wrote their lines into.
  for (const cell of cells) {
    const name = cellName(cell);
    let vouched = 0;
    for (const slot of journal.slots) {
      if (slot.kind === "run" && names[slot.cell] === name) {
        vouched = slot.logBytes;
      }
    }
    const held = sizeOf(
      path.join(context.reportDir, evalOperationLogFileName(cell)),
    );
    if (vouched > 0 && (held ?? 0) < vouched) {
      return {
        kind: "closed",
        open,
        why: `its journal says the operation log of ${name} holds ${String(vouched)} bytes after the run that ended last, and the log holds ${String(held ?? 0)}`,
        keptAside: context.keepAside(file),
      };
    }
  }
  return { kind: "resume", open, journal, file };
}

// ---- Running a chunk ---------------------------------------------------------

/** The cells of an experiment an invocation selected: those of the ledger asked for, with a name that the filter takes. */
export function selectCells(
  definition: ExperimentDefinition,
  filter: { readonly ledger?: EvalLedger; readonly only?: string } = {},
): readonly CampaignCellVariables[] {
  const ofTheLedger = definition.cells.filter(
    (cell) => filter.ledger === undefined || cell.ledger === filter.ledger,
  );
  return filterByCellName(
    ofTheLedger,
    (cell) => cellName(cell),
    filter.only ?? "",
  );
}

/**
 * Refuses cells that would write the reports of one another: the name of
 * a report is built by the reporter from the variables of its cell, and
 * two cells that differ by what the reporter puts in no name would write
 * one report, the second over the first. The fault of a cell is in the
 * name of its report, as the reporter names it today; a cell of another
 * seed, or one that asks for another number of runs, is two cells of one
 * name. Nothing is run in that case.
 */
export function assertDistinctNames(
  cells: readonly CampaignCellVariables[],
): void {
  const byName = new Map<string, number>();
  for (const cell of cells) {
    const name = evalReportFileName(cell);
    byName.set(name, (byName.get(name) ?? 0) + 1);
  }
  const clashing = [...byName].filter(([, count]) => count > 1);
  const first = clashing[0]?.[0];
  if (first !== undefined) {
    throw new Error(
      `the name of a report does not tell the cells of the selection apart: ${clashing.length} report ${clashing.length === 1 ? "name is" : "names are"} that of several cells (for one, ${first}); select cells whose reports are named apart, or select one ledger with --ledger`,
    );
  }
}

/** What the runner needs to take a cell: where the reports go, the builder, how cells are run, the clock, and what to tell and to keep as it goes. */
interface ChunkContext {
  readonly experiment: number;
  readonly reportDir: string;
  readonly factory: EvalScenarioFactory;
  readonly cellRunner: CellRunner;
  readonly now: () => number;
  readonly log: (line: string) => void;
  /** The 1-minute load at or above which a measured run that began under it is noted; the sweeps hand it to the reporter. */
  readonly maxLoad: number;
  /** Records a cell in the state as soon as it is known: its probe before its measured runs, so that its cost is not lost to an interruption. */
  readonly record: (record: CellRecord) => void;
  /** The record the state holds of a cell. */
  readonly recordOf: (cell: CampaignCellVariables) => CellRecord | undefined;
  /**
   * Puts a sweep in the state and writes the state: when the sweep begins,
   * and after each of its runs.
   */
  readonly sweep: (sweep: SweepRecord, at: number | null) => number;
  /** Whether a slot may be taken now: the budget of the chunk is not spent. Asked before a slot begins. */
  readonly mayTakeSlot: () => boolean;
  /** The cells of the experiment that carry these names, in this order; null when the grid no longer holds one of them. */
  readonly cellsNamed: (
    names: readonly string[],
  ) => readonly CampaignCellVariables[] | null;
  /** Whether the invocation selected the cell. */
  readonly isSelected: (cell: CampaignCellVariables) => boolean;
  /**
   * What a sweep of these cells, asking for these runs and warm-ups, is
   * resumed under: the code of the tree and the digest of its options.
   */
  readonly identity: (
    cells: readonly CampaignCellVariables[],
    runs: number,
    warmups: number,
  ) => SweepIdentity;
  /**
   * Moves a file under superseded/, in the directory given or in one made
   * for the moment, and gives where it went; null when there was no file.
   */
  readonly keepAside: (file: string, directory?: string) => string | null;
  /** Optional pre-opened block ledger sessions keyed by cell stem (`cellName`). */
  readonly blockSessions?: ReadonlyMap<string, BlockLedgerSession>;
}

/** What became of a cell the runner took. */
type CellOutcome =
  | { readonly kind: "record" }
  | {
      readonly kind: "blocked";
      readonly ledger: EvalLedger;
      readonly reason: string;
    }
  /** A sweep that stopped before its end because the budget of the chunk is spent: it stays open, and the invocation that follows resumes it. */
  | {
      readonly kind: "suspended";
      readonly at: number;
      readonly sweep: SweepRecord;
    };

/** A duration in milliseconds as the runner gives it. */
export function formatDuration(ms: number): string {
  if (ms < 60_000) {
    return `${(ms / 1_000).toFixed(1)} s`;
  }
  if (ms < 3_600_000) {
    return `${(ms / 60_000).toFixed(1)} min`;
  }
  return `${(ms / 3_600_000).toFixed(2)} h`;
}

/**
 * Probes one cell: one run of it, which writes nothing. A ledger that
 * cannot run in this build stops the runner instead of failing the cell.
 */
async function probeCell(
  variables: CampaignCellVariables,
  context: ChunkContext,
): Promise<CellOutcome> {
  const name = cellName(variables);
  const earlier = context.recordOf(variables);
  if (earlier?.status === "failed") {
    context.log(
      `${name}: failed in an earlier invocation (${String(earlier.error)}); tried again`,
    );
  } else if (earlier?.status === "done") {
    // Measured with other than what its cell asks: taken again from its
    // probe, and the line says what it had.
    context.log(
      `${name}: measured with ${earlier.runs} measured runs after ${earlier.variables.warmups} warm-ups, and its cell asks for ${variables.runs} after ${variables.warmups}; measured again`,
    );
  }
  const startedMs = context.now();
  const startedAt = new Date(startedMs).toISOString();
  context.log(`${name}: probing (${variables.ledger}, ${variables.band})`);
  try {
    const probeStartedMs = context.now();
    await context.cellRunner([variables], {
      runs: 1,
      warmups: 0,
      seed: variables.seed,
      // The probe is a warm-up run of the runner: it writes nothing and
      // is checked by nothing but the post-conditions of its run.
      guardrail: false,
      writeReport: false,
      scenarioFactory: context.factory,
      ...(context.blockSessions !== undefined
        ? { blockSessions: context.blockSessions }
        : {}),
    });
    const probeMs = context.now() - probeStartedMs;
    if (probeMs > MAX_RUN_MS) {
      context.log(
        `${name}: too long, its probe took ${formatDuration(probeMs)}`,
      );
      context.record({
        cell: name,
        ledger: variables.ledger,
        variables,
        status: "too-long",
        startedAt,
        finishedAt: new Date(context.now()).toISOString(),
        probeMs,
        runs: null,
        durationMs: probeMs,
        error: null,
      });
      return { kind: "record" };
    }
    // Recorded before it is told: the cost of the probe is not lost to an
    // interruption that follows.
    context.record({
      cell: name,
      ledger: variables.ledger,
      variables,
      status: "probed",
      startedAt,
      finishedAt: new Date(context.now()).toISOString(),
      probeMs,
      runs: null,
      durationMs: probeMs,
      error: null,
    });
    context.log(
      `${name}: a run takes ${formatDuration(probeMs)}; ${variables.runs} measured runs`,
    );
    return { kind: "record" };
  } catch (error) {
    if (awaitsWiring(error)) {
      return {
        kind: "blocked",
        ledger: variables.ledger,
        reason: messageOf(error),
      };
    }
    context.log(`${name}: failed, ${messageOf(error)}`);
    context.record({
      cell: name,
      ledger: variables.ledger,
      variables,
      status: "failed",
      startedAt,
      finishedAt: new Date(context.now()).toISOString(),
      probeMs: 0,
      runs: null,
      durationMs: context.now() - startedMs,
      error: messageOf(error),
    });
    return { kind: "record" };
  }
}

/**
 * Sweeps cells: one call of the reporter over all of them, which
 * interleaves their runs and writes the report of each. The runner sees
 * each run through the scenario it builds for it, and writes the state
 * after each; the reporter persists each run in the journal of the sweep as
 * it ends. When the budget of the chunk is spent the reporter hands the
 * sweep back before its next slot, and the sweep stays open: the
 * invocation that follows takes it up from its journal (`resume`), after
 * the run that ended last. A sweep that throws with several cells is not
 * trusted to name the cell at fault: each cell is then measured alone, and
 * only the one that fails alone is recorded failed.
 */
async function sweepCells(
  cells: readonly CampaignCellVariables[],
  context: ChunkContext,
  resume: Extract<OpenSweepFate, { readonly kind: "resume" }> | null = null,
): Promise<CellOutcome> {
  const [first] = cells;
  if (first === undefined) {
    return { kind: "record" };
  }
  const names = cells.map(cellName);
  const runs = first.runs;
  const warmups = first.warmups;
  let sweep: SweepRecord;
  let at: number | null;
  let journalFile: string;
  let ended: readonly SweepSlot[];
  if (resume === null) {
    sweep = {
      band: first.band,
      ledger: first.ledger,
      cells: names,
      runs,
      warmups,
      slotsTotal: cells.length * (warmups + runs + TWIN_RUNS),
      slotsDone: 0,
      startedAt: new Date(context.now()).toISOString(),
      finishedAt: null,
      outcome: null,
    };
    // The state gives the sweep its place, which names its journal.
    at = context.sweep(sweep, null);
    journalFile = path.join(
      context.reportDir,
      sweepJournalFileName(context.experiment, at),
    );
    ended = [];
    // The journal opens with what the sweep must be resumed under.
    const head: SweepJournalHead = {
      kind: "sweep",
      schemaVersion: SWEEP_JOURNAL_SCHEMA_VERSION,
      experiment: context.experiment,
      sweep: at,
      band: first.band,
      ledger: first.ledger,
      cells: names,
      runs,
      warmups,
      seed: first.seed,
      ...context.identity(cells, runs, warmups),
      startedAt: sweep.startedAt,
    };
    appendSweepJournal(journalFile, head);
  } else {
    // The journal says how many slots ended, not the count the state
    // kept: a process that ended between the writing of the two left the
    // count of a run whose line it did not write.
    sweep = { ...resume.open.sweep, slotsDone: resume.journal.slots.length };
    at = resume.open.at;
    journalFile = resume.file;
    ended = resume.journal.slots;
  }
  const write = (): void => {
    at = context.sweep(sweep, at);
  };
  if (resume === null) {
    context.log(
      `${names.join(", ")}: a sweep of ${cells.length} ${cells.length === 1 ? "cell" : "cells"}, ${sweep.slotsTotal} runs interleaved`,
    );
  } else {
    context.log(
      `${names.join(", ")}: the sweep is resumed after ${String(ended.length)} of ${String(sweep.slotsTotal)} runs; ${String(sweep.slotsTotal - ended.length)} remain`,
    );
  }
  // What each run cost its own cell, from the moment its scenario is
  // built to the moment it is released: the time of a cell in a sweep its
  // cells share. A run that ended in an invocation before counts as much.
  const timeOf = new Map<string, number>(names.map((name) => [name, 0]));
  let built = ended.length;
  for (const slot of ended) {
    const name = names[slot.cell] ?? "";
    const ms = slot.kind === "run" ? slot.timing.durationMs : slot.durationMs;
    timeOf.set(name, (timeOf.get(name) ?? 0) + ms);
  }
  const factory: EvalScenarioFactory = async (variables) => {
    const startedMs = context.now();
    built += 1;
    const scenario = await context.factory(variables);
    return {
      ...scenario,
      dispose: async () => {
        try {
          await scenario.dispose?.();
        } finally {
          const name = cellName(variables);
          timeOf.set(name, (timeOf.get(name) ?? 0) + context.now() - startedMs);
          sweep = { ...sweep, slotsDone: sweep.slotsDone + 1 };
          write();
        }
      },
    };
  };
  const finish = (outcome: "done" | "failed"): void => {
    sweep = {
      ...sweep,
      outcome,
      finishedAt: new Date(context.now()).toISOString(),
    };
    write();
  };
  const recordFailed = (cell: CampaignCellVariables, error: string): void => {
    const probed = context.recordOf(cell);
    context.record({
      cell: cellName(cell),
      ledger: cell.ledger,
      variables: cell,
      status: "failed",
      startedAt: probed?.startedAt ?? sweep.startedAt,
      finishedAt: new Date(context.now()).toISOString(),
      probeMs: probed?.probeMs ?? 0,
      runs: null,
      durationMs: (probed?.durationMs ?? 0) + (timeOf.get(cellName(cell)) ?? 0),
      error,
    });
  };
  try {
    await context.cellRunner(cells, {
      runs,
      warmups,
      ...(first.confidenceLevel === undefined
        ? {}
        : { confidenceLevel: first.confidenceLevel }),
      seed: first.seed,
      reportDir: context.reportDir,
      scenarioFactory: factory,
      ...(context.blockSessions !== undefined
        ? { blockSessions: context.blockSessions }
        : {}),
      journal: {
        slots: ended,
        mayTake: () => context.mayTakeSlot(),
        persist: (slot) => appendSweepJournal(journalFile, slot),
      },
      maxLoad: context.maxLoad,
      log: context.log,
    });
  } catch (error) {
    if (error instanceof SweepSuspendedError) {
      // Nothing is written and the sweep stays open, as the state says it
      // is: the invocation that follows resumes it.
      return {
        kind: "suspended",
        at: at as number,
        sweep,
      };
    }
    finish("failed");
    if (awaitsWiring(error)) {
      return {
        kind: "blocked",
        ledger: first.ledger,
        reason: messageOf(error),
      };
    }
    if (cells.length > 1) {
      context.log(
        `the sweep failed, ${messageOf(error)}; each of its cells is measured alone, to find the one at fault`,
      );
      for (const cell of cells) {
        const alone = await sweepCells([cell], context);
        if (alone.kind === "blocked") {
          return alone;
        }
        if (alone.kind === "suspended") {
          return alone;
        }
      }
      return { kind: "record" };
    }
    context.log(`${names[0]}: failed, ${messageOf(error)}`);
    recordFailed(first, messageOf(error));
    return { kind: "record" };
  }
  if (context.blockSessions === undefined && built === 0) {
    // Custom scenario factory was ignored by the cell runner: record blocked.
    finish("failed");
    return {
      kind: "blocked",
      ledger: first.ledger,
      reason: new ScenarioFactoryIgnoredError(first.ledger).message,
    };
  }
  // The journal is closed once the reports are written.
  const finishedAt = new Date(context.now()).toISOString();
  appendSweepJournal(journalFile, { kind: "complete", endedAt: finishedAt });
  finish("done");
  for (const cell of cells) {
    const probed = context.recordOf(cell);
    const durationMs =
      (probed?.durationMs ?? 0) + (timeOf.get(cellName(cell)) ?? 0);
    context.record({
      cell: cellName(cell),
      ledger: cell.ledger,
      variables: cell,
      status: "done",
      startedAt: probed?.startedAt ?? sweep.startedAt,
      finishedAt,
      probeMs: probed?.probeMs ?? 0,
      runs,
      durationMs,
      error: null,
    });
    context.log(`${cellName(cell)}: done in ${formatDuration(durationMs)}`);
  }
  return { kind: "record" };
}

/**
 * Sets the cells a text selects aside to be measured again, as if they had
 * never run: their report, their manifest and the log of their runs are
 * moved under superseded/<UTC time stamp>/, with the journal of a sweep of
 * theirs that had not ended (that sweep will not resume), nothing is
 * deleted, and the state records what went where. A cell that left nothing
 * is recorded all the same. The registry is appended to, never rewritten:
 * its line for the cell stays, and the cell that is measured again adds
 * another.
 */
function supersede(
  cells: readonly CampaignCellVariables[],
  state: ExperimentState,
  context: ChunkContext,
): {
  readonly state: ExperimentState;
  readonly records: readonly SupersededRecord[];
} {
  const directory = makeSupersededDirectory(context.reportDir, context.now());
  const to = path.join(SUPERSEDED_DIRECTORY, path.basename(directory));
  const records: SupersededRecord[] = [];
  let next = state;
  for (const cell of cells) {
    const name = cellName(cell);
    const files = [
      `${name}.json`,
      `${name}.manifest.json`,
      `${name}.operations.jsonl`,
    ];
    const moved = files.flatMap((file) => {
      const gone = moveAside(path.join(context.reportDir, file), directory);
      return gone === null ? [] : [file];
    });
    // A sweep that holds the cell and had not ended would resume over a
    // cell that never ran: it is set aside with the files of the cell.
    const sweeps = next.sweeps.flatMap((sweep, at) =>
      sweep.finishedAt === null && sweep.cells.includes(name) ? [at] : [],
    );
    next = {
      ...next,
      sweeps: next.sweeps.map((sweep, at) =>
        sweeps.includes(at)
          ? {
              ...sweep,
              outcome: "superseded",
              finishedAt: new Date(context.now()).toISOString(),
            }
          : sweep,
      ),
    };
    for (const at of sweeps) {
      context.keepAside(
        path.join(
          context.reportDir,
          sweepJournalFileName(context.experiment, at),
        ),
        directory,
      );
    }
    const record = recordOf(next, cell) ?? null;
    records.push({
      cell: name,
      ledger: cell.ledger,
      at: new Date(context.now()).toISOString(),
      to,
      files: moved,
      record,
      sweeps,
    });
    // The cell is one that never ran: the state holds no record of it.
    next = { ...next, cells: next.cells.filter((held) => held.cell !== name) };
    context.log(
      `${name}: measured again as if it had never run; ${moved.length === 0 ? "it had left no file" : `${moved.join(", ")} ${moved.length === 1 ? "is" : "are"} kept under ${to}`}`,
    );
  }
  return {
    state: { ...next, superseded: [...(next.superseded ?? []), ...records] },
    records,
  };
}

/** Where the cells of the experiment stand when an invocation ends. */
export interface ChunkCounts {
  /** Every cell of the experiment, on both ledgers. */
  readonly total: number;
  /** The cells the invocation selected. */
  readonly selected: number;
  /** Over every cell of the experiment, as the state records them: measured as its cell asks. */
  readonly done: number;
  /** Too long for good: the probe of the cell ran past half an hour. */
  readonly tooLong: number;
  /** Failed in its last attempt; the invocation that follows tries the cell again. */
  readonly failed: number;
  /** The selected cells a later invocation would run: those neither done nor too long, a cell whose last attempt failed among them. */
  readonly pending: number;
}

/** Why an invocation stopped where it did. */
export type ChunkHalt =
  /** Every selected cell is done, too long, or was tried in this invocation; a cell that failed in it is tried again by the next one. */
  | "settled"
  /** Cells remain that fit the budget after those that ran; the next invocation takes them. */
  | "cells-remain"
  /** A cell remains whose probe is estimated longer than the whole chunk: no invocation of that chunk would ever make it. */
  | "chunk-too-small"
  /** A cell the invocation selected cannot run in this build; its cells wait. */
  | "blocked"
  /**
   * A sweep is suspended: the budget of the chunk was spent over it, the
   * runs that ended are in its journal, and the next invocation resumes it
   * after the run that ended last. The script exits with 5.
   */
  | "suspended";

/** What one invocation of the runner did. */
export interface ChunkReport {
  readonly experiment: number;
  readonly title: string;
  readonly reportDir: string;
  readonly stateFile: string;
  /**
   * The cells the invocation finished with, in order, as the state records
   * them: done, too long or failed. A cell the runner found measured in the
   * directory already is among them, done and marked `measuredBefore`.
   */
  readonly ran: readonly CellRecord[];
  /** Why the invocation stopped where it did, in a sentence. */
  readonly stopped: string;
  /** The same, as a word a script can branch on. */
  readonly halt: ChunkHalt;
  /** The ledger of the cells that cannot run in this build, when that is what stopped the invocation. */
  readonly blocked: {
    readonly ledger: EvalLedger;
    readonly reason: string;
  } | null;
  /**
   * The sweeps that are suspended when the invocation ends, with how far
   * each got. One that waits has a cell the selection leaves out: it is
   * resumed by an invocation that selects every cell of it together, and
   * by none other; every other is resumed by the invocation that follows.
   */
  readonly suspended: readonly {
    readonly cells: readonly string[];
    readonly slotsDone: number;
    readonly slotsTotal: number;
    readonly waits: boolean;
  }[];
  /** The cells this invocation set aside to be measured again (--remeasure), and where their files went. */
  readonly superseded: readonly SupersededRecord[];
  readonly counts: ChunkCounts;
  /** The chunk the invocation was given, in minutes. */
  readonly chunkMinutes: number;
  readonly elapsedMs: number;
}

/** Where the cells of the experiment stand, over all of them and over those selected. */
export function countCells(
  definition: ExperimentDefinition,
  state: ExperimentState,
  selected: readonly CampaignCellVariables[],
): ChunkCounts {
  const recordOfCell = (cell: CampaignCellVariables): CellRecord | undefined =>
    recordOf(state, cell);
  // A cell the state holds no record of, one whose probe alone ran, one
  // that failed in its last attempt, and one done with other than what its
  // cell asks, are all cells an invocation would run.
  const isPending = (cell: CampaignCellVariables): boolean =>
    !isSettled(recordOfCell(cell), cell);
  const doneAsAsked = (cell: CampaignCellVariables): boolean =>
    recordOfCell(cell)?.status === "done" && !isPending(cell);
  const withStatus = (status: CellStatus): number =>
    definition.cells.filter((cell) => recordOfCell(cell)?.status === status)
      .length;
  return {
    total: definition.cells.length,
    selected: selected.length,
    // A cell whose record says done with other than what its cell asks has
    // the status and is not done: it is left out of the count.
    done: definition.cells.filter(doneAsAsked).length,
    tooLong: withStatus("too-long"),
    failed: withStatus("failed"),
    pending: selected.filter(isPending).length,
  };
}

export interface RunChunkOptions {
  /**
   * The experiment to run: its number among the experiments of the
   * campaign, or a definition of its own (the tests give one whose cells
   * are theirs).
   */
  readonly experiment: number | ExperimentDefinition;
  /** The directory the reports are written to; it is made when it is not there. */
  readonly reportDir: string;
  /** What an invocation may take, in minutes; ten when omitted. A sweep that does not fit is suspended and resumed. */
  readonly chunkMinutes?: number;
  /** A text the name of a cell must contain; every selected cell when omitted. */
  readonly only?: string;
  /** The ledger of the cells to run; both when omitted. */
  readonly ledger?: EvalLedger;
  /**
   * A text the name of a cell must contain for the cell to be measured
   * again, as if it had never run: what it left in the directory is moved
   * under superseded/ before anything is planned. Every selected cell of
   * the ledger asked for is set aside, whether or not `only` selects it.
   */
  readonly remeasure?: string;
  /**
   * The 1-minute load at or above which a measured run that began under it
   * is noted; the number of logical processors of the machine when omitted.
   */
  readonly maxLoad?: number;
  /** Warm-up repetitions per cell, overriding `CAMPAIGN.warmups` when given (`>= 0`). */
  readonly warmups?: number;
  /**
   * Measured repetitions per cell, overriding `CAMPAIGN.runs` when given
   * (positive integer >= 1).
   */
  readonly runs?: number;
  /** Target confidence level in (0, 1), overriding `CAMPAIGN.confidence` (0.95) when given. */
  readonly confidence?: number;
  /** Optional cap on blocks (cells) settled in this invocation (`>= 1`). */
  readonly maxBlocks?: number;
  /** Optional cap on sweep batches executed in this invocation (`>= 1`). */
  readonly maxBatches?: number;
  /** The builder of the scenarios; the builder of the campaign when omitted. */
  readonly scenarioFactory?: EvalScenarioFactory;
  /** How cells are run; through the reporter when omitted. */
  readonly cellRunner?: CellRunner;
  /** The clock, in milliseconds since the epoch; Date.now when omitted. */
  readonly now?: () => number;
  /**
   * The fingerprint of the code of the package; read off the tree of the
   * package (codeFingerprint) when omitted. What a suspended sweep is
   * resumed under.
   */
  readonly codeFingerprint?: () => string;
  /** Receives a line per step of the runner as it goes. */
  readonly log?: (line: string) => void;
}

/**
 * Runs one invocation of an experiment, band by band: the cells of the
 * band of the first cell that remains are probed, those whose probe ran
 * are swept together while they fit the chunk, and the state is written
 * after every step and after every run of a sweep. A sweep that no
 * invocation ended is taken up first, from its journal, when the code and
 * the options are those it began with. A cell that fails is recorded
 * failed and the next is run; a cell that cannot run in this build stops
 * the invocation and waits, because failing every cell for a missing seam
 * would end the campaign for a reason that is not in the cells.
 */
export async function runChunk(options: RunChunkOptions): Promise<ChunkReport> {
  if (
    options.warmups !== undefined &&
    (!Number.isInteger(options.warmups) || options.warmups < 0)
  ) {
    throw new Error(
      `runChunk: warmups is a whole number >= 0, got ${String(options.warmups)}`,
    );
  }
  if (
    options.runs !== undefined &&
    (!Number.isInteger(options.runs) || options.runs < 1)
  ) {
    throw new Error(
      `runChunk: runs is a whole number >= 1, got ${String(options.runs)}`,
    );
  }
  if (
    options.confidence !== undefined &&
    (!Number.isFinite(options.confidence) ||
      options.confidence <= 0 ||
      options.confidence >= 1)
  ) {
    throw new Error(
      `runChunk: confidence lies in (0, 1), got ${String(options.confidence)}`,
    );
  }
  if (
    options.maxBlocks !== undefined &&
    (!Number.isInteger(options.maxBlocks) || options.maxBlocks < 1)
  ) {
    throw new Error(
      `runChunk: maxBlocks is a whole number >= 1, got ${String(options.maxBlocks)}`,
    );
  }
  if (
    options.maxBatches !== undefined &&
    (!Number.isInteger(options.maxBatches) || options.maxBatches < 1)
  ) {
    throw new Error(
      `runChunk: maxBatches is a whole number >= 1, got ${String(options.maxBatches)}`,
    );
  }
  const baseDefinition =
    typeof options.experiment === "number"
      ? experimentOf(options.experiment)
      : options.experiment;
  const definition = withRuns(
    baseDefinition,
    options.runs,
    options.warmups,
    options.confidence,
  );
  const chunkMinutes = options.chunkMinutes ?? DEFAULT_CHUNK_MINUTES;
  if (!Number.isFinite(chunkMinutes) || chunkMinutes <= 0) {
    throw new Error(
      `runChunk: the chunk is a number of minutes > 0, got ${String(chunkMinutes)}`,
    );
  }
  const selected = selectCells(definition, {
    ledger: options.ledger,
    only: options.only,
  });
  if (selected.length === 0) {
    throw new Error(
      `runChunk: no cell of experiment ${definition.number} is selected`,
    );
  }
  assertDistinctNames(selected);

  const reportDir = path.resolve(options.reportDir);
  const stateFile = path.join(reportDir, stateFileName(definition.number));
  let state = readState(stateFile, definition.number);
  const ran: CellRecord[] = [];
  const superseded: SupersededRecord[] = [];
  const save = (next: ExperimentState): void => {
    state = next;
    saveState(stateFile, state);
  };
  // The fingerprint of the code is read off the tree once, and only when a
  // sweep is begun or looked at: an invocation of probes alone never asks.
  const fingerprintOf = options.codeFingerprint ?? codeFingerprint;
  let fingerprint: string | null = null;
  const code = (): string => {
    fingerprint ??= fingerprintOf();
    return fingerprint;
  };
  const byName = new Map(
    definition.cells.map((cell) => [cellName(cell), cell] as const),
  );
  const managedRealLedgers =
    options.cellRunner === undefined && options.scenarioFactory === undefined;
  const activeBlockSessions = new Map<string, BlockLedgerSession>();
  const managedFactory: EvalScenarioFactory = (variables) => {
    const session = activeBlockSessions.get(cellName(variables));
    const agreementMembers = agreementMembersUnder(
      variables.committeeSize,
      variables.fault,
    );
    return buildEvalRealScenario(variables, {
      pair: evalLedgerOf(variables),
      ...(session === undefined ? {} : { session }),
      ...(agreementMembers === undefined ? {} : { agreementMembers }),
    });
  };

  const context: ChunkContext = {
    experiment: definition.number,
    reportDir,
    factory: managedRealLedgers
      ? managedFactory
      : options.scenarioFactory ?? campaignScenarioFactory,
    cellRunner: options.cellRunner ?? reporterCellRunner,
    now: options.now ?? Date.now,
    log: options.log ?? (() => undefined),
    maxLoad: options.maxLoad ?? defaultMaxLoad(),
    ...(managedRealLedgers ? { blockSessions: activeBlockSessions } : {}),
    record: (record) => {
      save(withRecord(state, record));
      // A cell the runner is finished with is one the invocation ran; its
      // record of the probe is replaced by the one of its end.
      if (record.status !== "probed") {
        ran.push(record);
      }
    },
    recordOf: (cell) => recordOf(state, cell),
    sweep: (sweep, at) => {
      const placed = withSweep(state, sweep, at);
      save(placed.state);
      return placed.at;
    },
    mayTakeSlot: () => context.now() - startedMs < budgetMs,
    cellsNamed: (names) => {
      const cells = names.map((name) => byName.get(name));
      return cells.every((cell) => cell !== undefined)
        ? (cells as readonly CampaignCellVariables[])
        : null;
    },
    isSelected: (cell) =>
      selected.some((held) => cellName(held) === cellName(cell)),
    identity: (cells, runs, warmups) => ({
      code: code(),
      options: optionsDigestOf(definition.number, cells, { runs, warmups }),
    }),
    keepAside: (file, directory) =>
      moveAside(
        file,
        directory ?? makeSupersededDirectory(reportDir, context.now()),
      ),
  };

  const startedMs = context.now();
  const budgetMs = chunkMinutes * 60_000;
  let stopped: string | null = null;
  let halt: ChunkHalt = "settled";
  let blocked: ChunkReport["blocked"] = null;
  // The sweeps the invocation ran: one that ran none puts the first cell
  // whose probe it cannot hold off for good.
  let sweeps = 0;
  // The probes without an estimate this invocation started: the first one
  // whatever the budget says, and no second one at the end.
  let firstProbes = 0;
  // What this invocation took already: a cell is probed once and swept
  // once by it, whatever came of that.
  const probedHere = new Set<string>();
  const sweptHere = new Set<string>();
  // The cells whose probe failed in this invocation: a cell that failed is
  // tried once by an invocation, and again by the next.
  const failedHere = new Set<string>();

  // What was asked to be measured again is set aside before anything is
  // planned, so that its cells are ones that never ran.
  if (options.remeasure !== undefined && options.remeasure !== "") {
    const again = selectCells(definition, {
      ledger: options.ledger,
      only: options.remeasure,
    }).filter((cell) => selected.includes(cell));
    if (again.length === 0) {
      throw new Error(
        `runChunk: no selected cell of experiment ${definition.number} is named with ${options.remeasure}`,
      );
    }
    const aside = supersede(again, state, context);
    save(aside.state);
    superseded.push(...aside.records);
  }

  // The sweeps no invocation ended are taken up from their journal when the
  // code and the options are those they began with; otherwise they are
  // closed as they are, their cells are measured again from their first
  // run, and a journal that cannot be stood on is set aside.
  const toResume: Extract<OpenSweepFate, { readonly kind: "resume" }>[] = [];
  const waiting = new Set<string>();
  for (const open of interruptedSweeps(state)) {
    const fate = fateOf(open, context);
    const names = open.sweep.cells.join(", ");
    if (fate.kind === "resume") {
      toResume.push(fate);
      continue;
    }
    if (fate.kind === "waits") {
      // Not every cell of the sweep is selected: it waits, and its cells
      // that are selected wait with it, since a sweep resumes whole or not
      // at all.
      for (const name of open.sweep.cells) {
        const cell = byName.get(name);
        if (cell !== undefined && context.isSelected(cell)) {
          waiting.add(name);
        }
      }
      context.log(
        `${names}: the sweep is suspended and waits: a sweep is resumed with every cell of it selected together`,
      );
      continue;
    }
    context.log(
      `${names}: stopped after ${String(open.sweep.slotsDone)} of ${String(open.sweep.slotsTotal)} runs of their sweep, and ${fate.why}; measured again from the first run${fate.keptAside === null ? "" : `, and the journal of the sweep is kept as ${fate.keptAside}`}`,
    );
    context.sweep(
      {
        ...open.sweep,
        outcome: fate.keptAside === null ? "interrupted" : "superseded",
        finishedAt: new Date(context.now()).toISOString(),
      },
      open.at,
    );
  }

  const budget = (): ChunkBudget => ({
    budgetMs,
    spentMs: context.now() - startedMs,
    sweeps,
    firstProbes,
  });

  // The cells the invocation would still take: those the state is not done
  // with for good, that it did not take already, and that wait for no sweep.
  const stillPending = (): CampaignCellVariables[] =>
    selected.filter((cell) => {
      const record = recordOf(state, cell);
      return (
        !isSettled(record, cell) &&
        !sweptHere.has(cellName(cell)) &&
        !failedHere.has(cellName(cell)) &&
        !waiting.has(cellName(cell))
      );
    });

  const stopForSuspended = (
    outcome: Extract<CellOutcome, { readonly kind: "suspended" }>,
  ): void => {
    const { sweep } = outcome;
    stopped = `the budget of the chunk is spent over the sweep of ${sweep.cells.join(", ")}: ${String(sweep.slotsDone)} of ${String(sweep.slotsTotal)} runs ended, and the next invocation resumes it`;
    halt = "suspended";
  };

  const settledHere = (): number =>
    ran.filter(
      (r) =>
        r.measuredBefore !== true &&
        (r.status === "done" || r.status === "too-long"),
    ).length;

  // First the sweeps that were suspended: they are taken up where they
  // stopped, as the cells of the line they are the first to be measured.
  for (const resume of toResume) {
    if (stopped !== null) {
      break;
    }
    if (options.maxBatches !== undefined && sweeps >= options.maxBatches) {
      break;
    }
    const cells = context.cellsNamed(resume.open.sweep.cells) ?? [];
    sweeps += 1;
    for (const cell of cells) {
      sweptHere.add(cellName(cell));
    }
    const outcome = await sweepCells(cells, context, resume);
    if (outcome.kind === "blocked") {
      blocked = { ledger: outcome.ledger, reason: outcome.reason };
      stopped = `the ${outcome.ledger} ledger cannot run in this build, and its cells wait`;
      halt = "blocked";
    } else if (outcome.kind === "suspended") {
      stopForSuspended(outcome);
    }
  }

  while (stopped === null) {
    // The cells that were measured in this directory already are recorded
    // as they stand, before anything is planned: they cost no probe and no
    // budget, wherever they stand in the band.
    for (const cell of stillPending()) {
      const before = measuredAlready(cell, reportDir);
      if (before === null) {
        continue;
      }
      context.log(
        `${before.cell}: measured in this directory already; its report and its manifest are kept`,
      );
      context.record(before);
    }
    const pending = stillPending();
    if (pending.length === 0) {
      if (waiting.size > 0) {
        const names = [...waiting].join(", ");
        stopped = `${waiting.size} ${waiting.size === 1 ? "cell remains" : "cells remain"} in a sweep that is suspended (${names}); select every cell of that sweep together for it to resume`;
        halt = "suspended";
        break;
      }
      stopped =
        "every selected cell is done, too long, or was tried in this invocation";
      halt = "settled";
      break;
    }
    if (options.maxBlocks !== undefined && settledHere() >= options.maxBlocks) {
      stopped = `${pending.length} ${pending.length === 1 ? "cell remains" : "cells remain"}; the block budget of ${String(options.maxBlocks)} is spent`;
      halt = "cells-remain";
      break;
    }
    if (options.maxBatches !== undefined && sweeps >= options.maxBatches) {
      stopped = `${pending.length} ${pending.length === 1 ? "cell remains" : "cells remain"}; the batch budget of ${String(options.maxBatches)} is spent`;
      halt = "cells-remain";
      break;
    }
    const remainingBlockBudget =
      options.maxBlocks === undefined
        ? undefined
        : Math.max(1, options.maxBlocks - settledHere());
    const head = pending[0] as CampaignCellVariables;
    const fullBand = managedRealLedgers
      ? [head]
      : pending.filter(
          (cell) => cell.band === head.band && cell.ledger === head.ledger,
        );
    const band =
      remainingBlockBudget === undefined
        ? fullBand
        : fullBand.slice(0, remainingBlockBudget);

    let openedForBlock: BlockLedgerSession | undefined;
    try {
      let probesDeferred: ProbePlan | null = null;
      for (const cell of band) {
        const name = cellName(cell);
        const status = recordOf(state, cell)?.status;
        if (
          status === "probed" ||
          status === "too-long" ||
          probedHere.has(name)
        ) {
          continue;
        }
        const plan = planProbe(cell, state, budget());
        if (plan.action === "defer") {
          probesDeferred = plan;
          break;
        }
        if (managedRealLedgers && openedForBlock === undefined) {
          try {
            openedForBlock = await startBlockLedgers({
              pair: cell.ledger,
              blockName: name,
              committeeSize: cell.committeeSize,
              estimatedEntries: scopeEntriesOf(cell),
            });
            activeBlockSessions.set(name, openedForBlock);
          } catch (error) {
            if (awaitsWiring(error)) {
              blocked = { ledger: cell.ledger, reason: messageOf(error) };
              stopped = `the ${cell.ledger} ledger cannot run in this build, and its cells wait`;
              halt = "blocked";
              break;
            }
            throw error;
          }
        }
        firstProbes += plan.estimatedMs === null ? 1 : 0;
        probedHere.add(name);
        const outcome = await probeCell(cell, context);
        if (outcome.kind === "blocked") {
          blocked = { ledger: outcome.ledger, reason: outcome.reason };
          stopped = `the ${outcome.ledger} ledger cannot run in this build, and its cells wait`;
          halt = "blocked";
        } else if (recordOf(state, cell)?.status === "failed") {
          failedHere.add(name);
        }
      }
      if (stopped !== null) {
        break;
      }
      const ready = band.filter((cell) => {
        const record = recordOf(state, cell);
        return (
          record !== undefined &&
          record.status === "probed" &&
          !sweptHere.has(cellName(cell))
        );
      });
      const sweep = planSweep(ready, state, budget());
      if (sweep.cells.length === 0) {
        const remaining = stillPending().length;
        if (remaining === 0) {
          stopped =
            "every selected cell is done, too long, or was tried in this invocation";
          halt = "settled";
          break;
        }
        const deferred = probesDeferred ?? sweep;
        stopped = `${remaining} ${remaining === 1 ? "cell remains" : "cells remain"}; ${deferred.reason}`;
        halt =
          sweeps === 0 && probesDeferred?.beyondTheChunk === true
            ? "chunk-too-small"
            : "cells-remain";
        break;
      }
      sweeps += 1;
      for (const cell of sweep.cells) {
        sweptHere.add(cellName(cell));
      }
      if (managedRealLedgers && openedForBlock === undefined) {
        const firstCell = sweep.cells[0] as CampaignCellVariables;
        const firstName = cellName(firstCell);
        openedForBlock = await startBlockLedgers({
          pair: firstCell.ledger,
          blockName: firstName,
          committeeSize: firstCell.committeeSize,
          estimatedEntries: scopeEntriesOf(firstCell),
        });
        activeBlockSessions.set(firstName, openedForBlock);
      }
      const outcome = await sweepCells(sweep.cells, context);
      if (outcome.kind === "blocked") {
        blocked = { ledger: outcome.ledger, reason: outcome.reason };
        stopped = `the ${outcome.ledger} ledger cannot run in this build, and its cells wait`;
        halt = "blocked";
      } else if (outcome.kind === "suspended") {
        stopForSuspended(outcome);
      }
    } finally {
      activeBlockSessions.clear();
      if (openedForBlock !== undefined) {
        await openedForBlock.close().catch(() => undefined);
      }
    }
  }

  return {
    experiment: definition.number,
    title: definition.title,
    reportDir,
    stateFile,
    ran,
    stopped: stopped ?? "nothing to run",
    halt,
    blocked,
    suspended: state.sweeps
      .filter((sweep) => sweep.finishedAt === null)
      .map((sweep) => ({
        cells: sweep.cells,
        slotsDone: sweep.slotsDone,
        slotsTotal: sweep.slotsTotal,
        waits: !sweep.cells.every((name) =>
          selected.some((cell) => cellName(cell) === name),
        ),
      })),
    superseded,
    counts: countCells(definition, state, selected),
    chunkMinutes,
    elapsedMs: context.now() - startedMs,
  };
}

/**
 * The exit code of the script for an invocation: 0 when no cell failed and no cell is blocked, 1 when a cell failed in it, 3 when a cell it selected cannot run in this build, 4 when a cell remains whose probe the chunk is too small to ever hold, 5 when a sweep is suspended and the next invocation resumes it.
 */
export function exitCodeOf(report: ChunkReport): number {
  if (report.ran.some((cell) => cell.status === "failed")) {
    return 1;
  }
  if (report.blocked !== null) {
    return 3;
  }
  if (report.halt === "chunk-too-small") {
    return 4;
  }
  return report.halt === "suspended" ? 5 : 0;
}

/** The cells the invocation ran, and where the experiment stands, as a table followed by its summary. */
export function formatChunkTable(report: ChunkReport): string {
  const lines: string[] = [
    `Experiment ${report.experiment}, ${report.title}: ${report.counts.done} of ${report.counts.total} cells done, ${report.counts.tooLong} too long, ${report.counts.failed} failed; ${report.counts.pending} of the ${report.counts.selected} selected cells remain.`,
    "",
    "| Cell | Band | Ledger | Level | Status | Measured runs | Probe | Duration |",
    "|---|---|---|---|---|---|---|---|",
  ];
  if (report.ran.length === 0) {
    lines.push("| none | | | | | | | |");
  }
  for (const cell of report.ran) {
    const status =
      cell.measuredBefore === true ? "done, measured before" : cell.status;
    const probe =
      cell.measuredBefore === true ? "none" : formatDuration(cell.probeMs);
    lines.push(
      `| ${cell.cell} | ${cell.variables.band} | ${cell.ledger} | ${levelOf(cell.variables)} | ${status} | ${cell.runs ?? "none"} | ${probe} | ${formatDuration(cell.durationMs)} |`,
    );
  }
  for (const cell of report.ran) {
    if (cell.error !== null) {
      lines.push("");
      lines.push(`${cell.cell} failed: ${cell.error}`);
    }
  }
  for (const sweep of report.suspended) {
    lines.push("");
    lines.push(
      `Suspended: the sweep of ${sweep.cells.join(", ")} ended ${String(sweep.slotsDone)} of ${String(sweep.slotsTotal)} runs; they are kept, and ${sweep.waits ? "an invocation that selects every cell of it together resumes it" : "the next invocation resumes it"}.`,
    );
  }
  for (const cell of report.superseded) {
    lines.push("");
    lines.push(
      `Superseded: ${cell.cell} is measured again as if it had never run; ${cell.files.length === 0 ? "it had left no file" : `its ${cell.files.join(", ")} ${cell.files.length === 1 ? "is" : "are"} under ${cell.to}`}.`,
    );
  }
  lines.push("");
  lines.push(`Stopped: ${report.stopped}.`);
  if (report.blocked !== null) {
    lines.push(
      `The ${report.blocked.ledger} ledger: ${report.blocked.reason}.`,
    );
  }
  lines.push(
    `The invocation took ${formatDuration(report.elapsedMs)} of its chunk of ${report.chunkMinutes} min. The state is in ${report.stateFile}.`,
  );
  return `${lines.join("\n")}\n`;
}

// ---- The arguments of the script ---------------------------------------------

/** What the script of the runner was asked for. */
export interface RunnerArguments {
  readonly experiment: number;
  readonly reportDir: string;
  readonly chunkMinutes: number;
  readonly only: string;
  readonly ledger: EvalLedger | undefined;
  /** A text the name of a cell must contain for the cell to be measured again; empty when none was asked for. */
  readonly remeasure: string;
  /** The 1-minute load at or above which a measured run is noted; undefined for the number of logical processors of the machine. */
  readonly maxLoad: number | undefined;
  /** Warm-up repetitions per cell; undefined for `CAMPAIGN.warmups`. */
  readonly warmups?: number;
  /** Measured repetitions per cell; undefined for `CAMPAIGN.runs`. */
  readonly runs: number | undefined;
  /** Target confidence level in (0, 1); undefined for `CAMPAIGN.confidence` (0.95). */
  readonly confidence?: number;
  /** Optional cap on blocks (cells) settled in this invocation (`>= 1`). */
  readonly maxBlocks: number | undefined;
  /** Optional cap on sweep batches executed in this invocation (`>= 1`). */
  readonly maxBatches: number | undefined;
}

/** The numbers of the experiments as a sentence lists them: `1, 2, 3 or 4`. */
function listed(numbers: readonly number[]): string {
  if (numbers.length <= 1) {
    return numbers.map(String).join("");
  }
  return `${numbers.slice(0, -1).join(", ")} or ${String(numbers.at(-1))}`;
}

/** How the script is called, as it says so when it is called otherwise: the experiments and the ledgers are those the campaign holds. */
export const RUNNER_USAGE = `usage: run-experiment.ts --experiment <${EXPERIMENTS.map(
  (entry) => entry.number,
).join(
  "|",
)}> [--report-dir <dir>] [--chunk-minutes <n>] [--only <text>] [--ledger <${EVAL_LEDGERS.join(
  "|",
)}>] [--remeasure <text>] [--max-load <n>] [--warmups <n>] [--runs <n>] [--confidence <level>] [--max-blocks <n>] [--max-batches <n>]`;

/** The arguments the script takes besides the flags, in the order they are read: a flag and the value that follows it. */
const RUNNER_FLAGS = [
  "--experiment",
  "--report-dir",
  "--chunk-minutes",
  "--only",
  "--ledger",
  "--remeasure",
  "--max-load",
  "--warmups",
  "--runs",
  "--confidence",
  "--max-blocks",
  "--max-batches",
] as const;

/** Reads the arguments of the script; a missing or unknown argument is an error that shows how the script is called. */
export function parseRunnerArguments(
  argv: readonly string[],
  defaults: { readonly reportDir: string },
): RunnerArguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] as string;
    const value = argv[index + 1];
    if (!RUNNER_FLAGS.includes(flag as (typeof RUNNER_FLAGS)[number])) {
      throw new Error(`${RUNNER_USAGE}\n\nunknown argument ${flag}`);
    }
    if (value === undefined) {
      throw new Error(`${RUNNER_USAGE}\n\n${flag} needs a value`);
    }
    values.set(flag, value);
  }
  const experiment = values.get("--experiment");
  if (experiment === undefined) {
    throw new Error(`${RUNNER_USAGE}\n\n--experiment is required`);
  }
  const experimentNumber = Number(experiment);
  if (!EXPERIMENTS.some((entry) => entry.number === experimentNumber)) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--experiment is ${listed(EXPERIMENTS.map((entry) => entry.number))}, got ${experiment}`,
    );
  }
  const chunk = values.get("--chunk-minutes") ?? String(DEFAULT_CHUNK_MINUTES);
  const chunkMinutes = Number(chunk);
  if (!Number.isFinite(chunkMinutes) || chunkMinutes <= 0) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--chunk-minutes is a number of minutes > 0, got ${chunk}`,
    );
  }
  const ledger = values.get("--ledger");
  if (ledger !== undefined && !EVAL_LEDGERS.includes(ledger as EvalLedger)) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--ledger is ${EVAL_LEDGERS.slice(0, -1).join(", ")} or ${String(EVAL_LEDGERS.at(-1))}, got ${ledger}`,
    );
  }
  const load = values.get("--max-load");
  // A number of zero or more, written with digits alone: the load of a
  // machine is not negative, and a bare reading of a number takes more
  // than this does.
  const maxLoad = Number(load ?? "0");
  if (!/^\d+(\.\d+)?$/.test(load ?? "0") || maxLoad < 0) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--max-load is a number >= 0, written with digits as 12 or 0.5, got ${load ?? ""}`,
    );
  }
  const warmupsArg = values.get("--warmups");
  const warmups = warmupsArg === undefined ? undefined : Number(warmupsArg);
  if (
    warmupsArg !== undefined &&
    (!/^(0|[1-9]\d*)$/.test(warmupsArg) || warmups! < 0)
  ) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--warmups is a whole number >= 0, got ${warmupsArg}`,
    );
  }
  const runsArg = values.get("--runs");
  const runs = runsArg === undefined ? undefined : Number(runsArg);
  if (runsArg !== undefined && (!/^[1-9]\d*$/.test(runsArg) || runs! < 1)) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--runs is a whole number >= 1, got ${runsArg}`,
    );
  }
  const confidenceArg = values.get("--confidence");
  const confidence =
    confidenceArg === undefined ? undefined : Number(confidenceArg);
  if (
    confidenceArg !== undefined &&
    (!/^0\.\d+$/.test(confidenceArg) || confidence! <= 0 || confidence! >= 1)
  ) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--confidence lies in (0, 1), got ${confidenceArg}`,
    );
  }
  const maxBlocksArg = values.get("--max-blocks");
  const maxBlocks =
    maxBlocksArg === undefined ? undefined : Number(maxBlocksArg);
  if (
    maxBlocksArg !== undefined &&
    (!/^[1-9]\d*$/.test(maxBlocksArg) || maxBlocks! < 1)
  ) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--max-blocks is a whole number >= 1, got ${maxBlocksArg}`,
    );
  }
  const maxBatchesArg = values.get("--max-batches");
  const maxBatches =
    maxBatchesArg === undefined ? undefined : Number(maxBatchesArg);
  if (
    maxBatchesArg !== undefined &&
    (!/^[1-9]\d*$/.test(maxBatchesArg) || maxBatches! < 1)
  ) {
    throw new Error(
      `${RUNNER_USAGE}\n\n--max-batches is a whole number >= 1, got ${maxBatchesArg}`,
    );
  }
  return {
    experiment: experimentNumber,
    reportDir: values.get("--report-dir") ?? defaults.reportDir,
    chunkMinutes,
    only: values.get("--only") ?? "",
    ledger: ledger === undefined ? undefined : (ledger as EvalLedger),
    remeasure: values.get("--remeasure") ?? "",
    maxLoad: load === undefined ? undefined : maxLoad,
    ...(warmups === undefined ? {} : { warmups }),
    runs,
    ...(confidence === undefined ? {} : { confidence }),
    maxBlocks,
    maxBatches,
  };
}
