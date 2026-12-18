/*
 * The sweep that resumes: the journal of a sweep, the fingerprint of the
 * code, the reporter taking a sweep up after the run that ended last, the
 * runner suspending a sweep when the budget of its chunk is spent and
 * resuming it under the same code and the same options, a block asked to be
 * measured again, the load of the machine in the manifest, and the report
 * of where the experiments stand. A sweep resumed in three invocations is
 * held against the same sweep run in one: the same files, field by field.
 * Every cell that runs here is a small one; everything is written under a
 * temporary directory, which is removed again.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import os from "os";
import { tmpdir } from "os";
import path from "path";

import * as argumentsOf from "./eval-campaign/args";
import { formatStanding, standingOf } from "./eval-campaign/campaign";
import { codeFingerprint } from "./eval-campaign/codes";
import { evalCommand } from "./eval-campaign/main";
import {
  appendSweepJournal,
  evalManifestFileName,
  loadNotesOf,
  readSweepJournal,
  RunLoad,
  sweepJournalFileName,
  SweepJournalRead,
  SweepSlot,
} from "./utils/eval-manifest";
import { readRegistry } from "./utils/eval-registry";
import {
  CellRunner,
  cellName,
  ExperimentState,
  ChunkReport,
  emptyState,
  exitCodeOf,
  formatChunkTable,
  formatDuration,
  interruptedSweeps,
  optionsDigestOf,
  parseRunnerArguments,
  readState,
  RunChunkOptions,
  runChunk,
  saveState,
  stateFileName,
  SUPERSEDED_DIRECTORY,
  SweepRecord,
  withRecord,
  withSweep,
} from "./utils/eval-runner";
import { buildEvalScenario } from "./scenarios/eval-scenario";
import {
  CampaignCellVariables,
  cellsOfGrid,
  ExperimentDefinition,
  GridCell,
} from "./utils/experiments";
import {
  defaultMaxLoad,
  EvalCellResult,
  EvalEnvVariables,
  EvalScenarioFactory,
  evalReportFileName,
  GUARDRAIL_SKIPPED_BY_CALLER,
  runEvalCells,
  simulatedScenarioFactory,
  SweepSuspendedError,
} from "./utils/eval-reporter";
import { medianOf } from "./utils/eval-statistics";

/** The temporary directories of a test, removed after it. */
let scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch) {
    rmSync(directory, { recursive: true, force: true });
  }
  scratch = [];
});

/** A directory of the test, under the temporary directory of the system. */
function scratchDirectory(label: string): string {
  const directory = mkdtempSync(
    path.join(tmpdir(), `ares-eval-resume-${label}-`),
  );
  scratch.push(directory);
  return directory;
}

/** A cell of the tests: what a grid states of a cell, on one ledger. */
function aCell(
  spec: GridCell,
  ledger: "evm-evm" | "evm-fabric" = "evm-evm",
): CampaignCellVariables {
  const [cell] = cellsOfGrid([{ ...spec, ledgers: [ledger] }]);
  if (cell === undefined) {
    throw new Error("a grid of one line gives one cell on one ledger");
  }
  return cell;
}

/** The variables of a cell as the reporter takes them: without the band. */
function reporterVariablesOf(
  variables: CampaignCellVariables,
): EvalEnvVariables {
  const { band: _band, ...ofTheReporter } = variables;
  return ofTheReporter;
}

/** A clock of the tests: it stands still until a step is told how long it took. */
interface FakeClock {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
}

/** A clock that starts at a fixed instant. */
function clockOf(): FakeClock {
  let at = Date.parse("2026-12-06T10:00:00.000Z");
  return {
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

/** A result of a cell as a reporter gives it when it wrote no report. */
function bareResult(
  variables: EvalEnvVariables,
  options: { readonly runs: number; readonly warmups?: number },
): EvalCellResult {
  return {
    variables,
    warmups: options.warmups ?? 0,
    runs: [],
    order: [],
    measuredRuns: options.runs,
    statistics: {},
    median: {
      totalMs: 0,
      keysPerSecond: 0,
      stageMs: 0,
      commitMs: 0,
      judgeVerificationMs: 0,
    },
    guardrail: GUARDRAIL_SKIPPED_BY_CALLER,
    reportPath: null,
    operationLog: null,
    notes: [],
  };
}

/** A load for what the fake persists: a machine at rest. */
const LOAD: RunLoad = {
  atStart: [1, 1, 1],
  atEnd: [1, 1, 1],
  freeBytes: 1,
};

/** What the fake cell runner was asked: its cells, and whether it was the probe. */
interface FakeCall {
  readonly cells: readonly string[];
  readonly probe: boolean;
}

/** How the fake cell runner behaves: what one run of a cell costs, and what throws. */
interface FakeBehaviour {
  /** What the probe of a cell costs: its one run. */
  readonly slotMs: (variables: CampaignCellVariables) => number;
  /** What a slot of a sweep costs; what the probe costs when left out. */
  readonly runMs?: (variables: CampaignCellVariables) => number;
  readonly fail?: (
    cells: readonly CampaignCellVariables[],
    probe: boolean,
  ) => Error | undefined;
}

/**
 * A cell runner that runs nothing and keeps what the reporter keeps: it
 * builds a scenario through the factory for every slot it takes, a run at
 * a time for each cell, the warm-ups first and the twin of every cell
 * last; it takes no slot the journal holds, asks the journal before it
 * takes one, and persists each as it ends. A slot it may not take hands
 * the sweep back, as the reporter does.
 */
function fakeRunnerOf(
  clock: FakeClock,
  behaviour: FakeBehaviour,
): {
  readonly runner: CellRunner;
  readonly calls: FakeCall[];
  /** The slots built, by cell and kind: `a-cell/run` or `a-cell/twin`. */
  readonly built: string[];
} {
  const calls: FakeCall[] = [];
  const built: string[] = [];
  const runner: CellRunner = async (cells, options) => {
    const probe = options.writeReport === false;
    calls.push({ cells: cells.map(cellName), probe });
    const error = behaviour.fail?.(cells, probe);
    if (error !== undefined) {
      throw error;
    }
    const journal = options.journal;
    const ended = new Set(journal?.slots.map((slot) => slot.slot) ?? []);
    const rounds = probe ? options.runs : (options.warmups ?? 0) + options.runs;
    const twins = !probe && options.guardrail !== false ? cells.length : 0;
    const total = rounds * cells.length + twins;
    const take = async (
      slot: number,
      index: number,
      variables: CampaignCellVariables,
      twin: boolean,
    ): Promise<void> => {
      if (ended.has(slot)) {
        return;
      }
      if (journal !== undefined && !journal.mayTake(slot)) {
        throw new SweepSuspendedError(slot, total);
      }
      const scenario = await options.scenarioFactory(variables);
      const ms = (
        probe ? behaviour.slotMs : behaviour.runMs ?? behaviour.slotMs
      )(variables);
      const startedAt = new Date(clock.now()).toISOString();
      built.push(`${cellName(variables)}/${twin ? "twin" : "run"}`);
      clock.advance(ms);
      await scenario.dispose?.();
      if (twin) {
        journal?.persist({
          kind: "twin",
          slot,
          cell: index,
          startedAt,
          durationMs: ms,
          result: { status: "committed", checkedTransitions: 1 },
        });
      } else {
        journal?.persist({
          kind: "run",
          slot,
          cell: index,
          timing: {
            name: `${cellName(variables)}/slot-${String(slot)}`,
            warmup: false,
            startedAt,
            durationMs: ms,
            status: "committed",
            load: LOAD,
          },
          logBytes: 0,
          run: {} as EvalCellResult["runs"][number],
        });
      }
    };
    for (let round = 0; round < rounds; round += 1) {
      for (const [index, variables] of cells.entries()) {
        await take(round * cells.length + index, index, variables, false);
      }
    }
    // The twins come after every run, and only to a sweep that checks them.
    for (let index = 0; index < twins; index += 1) {
      await take(
        rounds * cells.length + index,
        index,
        cells[index] as CampaignCellVariables,
        true,
      );
    }
    return cells.map((variables) => bareResult(variables, options));
  };
  return { runner, calls, built };
}

/** The grid of the experiment of the committees of the tests: four committees at the reference cell. */
const COMMITTEE_GRID: readonly GridCell[] = [1, 3, 4, 7].map(
  (committeeSize) => ({
    contracts: 10,
    holdersPerContract: 100,
    committeeSize,
  }),
);

/** An experiment of the tests with four committees in one band, three measured runs after one warm-up: a cell is five slots in a sweep. */
const COMMITTEES: ExperimentDefinition = {
  ...{ number: 9, title: "Cost by committee size", grid: COMMITTEE_GRID },
  cells: cellsOfGrid(COMMITTEE_GRID).map((cell) => ({
    ...cell,
    runs: 3,
    warmups: 1,
  })),
};

/** The cell of COMMITTEES of that committee size, on the simulated pair. */
function committeeCell(size: number): CampaignCellVariables {
  return COMMITTEES.cells.find(
    (cell) => cell.ledger === "evm-evm" && cell.committeeSize === size,
  ) as CampaignCellVariables;
}

const ONE = cellName(committeeCell(1));
const THREE = cellName(committeeCell(3));
const FOUR = cellName(committeeCell(4));
const SEVEN = cellName(committeeCell(7));

/** One run of a cell takes half a second a member and half a second for the target it is written to: the estimates of the runner are then exact. */
const aRunOf = (cell: CampaignCellVariables): number =>
  500 * (cell.committeeSize + 1);

/** An invocation of the tests over the cells of COMMITTEES on EVM–EVM, through the runner and the clock given. */
function invocationOf(
  reportDir: string,
  clock: FakeClock,
  runner: CellRunner,
  lines: string[],
  overrides: Partial<RunChunkOptions> = {},
): Promise<ChunkReport> {
  return runChunk({
    experiment: COMMITTEES,
    reportDir,
    ledger: "evm-evm",
    cellRunner: runner,
    scenarioFactory: simulatedScenarioFactory,
    now: clock.now,
    log: (line) => lines.push(line),
    // The fingerprint of the tree of the package is not asked of a test:
    // the tests give their own.
    codeFingerprint: () => "c".repeat(64),
    ...overrides,
  });
}

/** The lines of a file of JSON lines, each parsed. */
function jsonLinesOf(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** A record of a cell whose probe ran and whose measured runs did not. */
function probedRecord(
  cell: CampaignCellVariables,
  probeMs: number,
): CellRecordLike {
  return {
    cell: cellName(cell),
    ledger: cell.ledger,
    variables: cell,
    status: "probed",
    startedAt: "2026-12-06T09:00:00.000Z",
    finishedAt: "2026-12-06T09:01:00.000Z",
    probeMs,
    runs: null,
    durationMs: probeMs,
    error: null,
  };
}

/** A record of a cell that ran whole: the probe, the warm-ups, the measured runs and the twin, each one run long. */
function doneRecord(
  cell: CampaignCellVariables,
  slotMs: number,
): CellRecordLike {
  return {
    cell: cellName(cell),
    ledger: cell.ledger,
    variables: cell,
    status: "done",
    startedAt: "2026-12-06T09:00:00.000Z",
    finishedAt: "2026-12-06T09:10:00.000Z",
    probeMs: slotMs,
    runs: cell.runs,
    durationMs: slotMs * (1 + cell.warmups + cell.runs + 1),
    error: null,
  };
}

type CellRecordLike = Awaited<ReturnType<typeof readState>>["cells"][number];

// ---- The journal of a sweep ---------------------------------------------------

describe("The journal of a sweep", () => {
  test("is read off its file: the head, the slots that ended and whether it is closed; a last line the process did not finish is passed over, and a line that is not JSON anywhere else refuses the journal", () => {
    const directory = scratchDirectory("journal");
    const file = path.join(directory, sweepJournalFileName(9, 0));
    expect(sweepJournalFileName(9, 0)).toBe(
      "experiment-9-sweep-0.journal.jsonl",
    );
    expect(readSweepJournal(file)).toBeNull();
    const head = {
      kind: "sweep" as const,
      schemaVersion: 1 as const,
      experiment: 9,
      sweep: 0,
      band: "1,000 entries",
      ledger: "evm-evm" as const,
      cells: [ONE],
      runs: 3,
      warmups: 1,
      seed: 1,
      code: "a".repeat(64),
      options: "b".repeat(64),
      startedAt: "2026-12-06T10:00:00.000Z",
    };
    const run = {
      kind: "run" as const,
      slot: 0,
      cell: 0,
      timing: {
        name: `${ONE}/warmup-0`,
        warmup: true,
        startedAt: "2026-12-06T10:00:01.000Z",
        durationMs: 1_000,
        status: "committed" as const,
        load: LOAD,
      },
      logBytes: 400,
      run: { runIndex: 0 } as never,
    };
    const twin = {
      kind: "twin" as const,
      slot: 4,
      cell: 0,
      startedAt: "2026-12-06T10:00:05.000Z",
      durationMs: 1_000,
      result: { status: "committed" as const, checkedTransitions: 12 },
    };
    appendSweepJournal(file, head);
    appendSweepJournal(file, run);
    const open: SweepJournalRead = { head, slots: [run], complete: false };
    expect(readSweepJournal(file)).toEqual(open);
    // A line that is not JSON anywhere else refuses the journal: what it
    // told of cannot be known.
    appendFileSync(file, "not json\n");
    expect(() => readSweepJournal(file)).toThrow(
      /holds a line that is not JSON: not json$/,
    );
    // A write the process did not finish is passed over: the run it began
    // to tell of is measured again.
    writeFileSync(file, `${JSON.stringify(head)}\n${JSON.stringify(run)}\n`);
    appendFileSync(file, '{"kind":"run","slot":1,"cell":0,"ti');
    expect(readSweepJournal(file)).toEqual(open);
    // The line written next does not stick to it: the tail is cut off
    // first, and the journal goes on from a line of its own.
    appendSweepJournal(file, twin);
    expect(readFileSync(file, "utf8")).toBe(
      `${JSON.stringify(head)}\n${JSON.stringify(run)}\n${JSON.stringify(twin)}\n`,
    );
    expect(readSweepJournal(file)).toEqual({
      head,
      slots: [run, twin],
      complete: false,
    });
    appendSweepJournal(file, {
      kind: "complete",
      endedAt: "2026-12-06T10:00:06.000Z",
    });
    expect(readSweepJournal(file)).toEqual({
      head,
      slots: [run, twin],
      complete: true,
    } satisfies SweepJournalRead);
    // A first line that is not the head of a sweep, another schema, and a
    // line that is JSON and not a line of a journal.
    writeFileSync(file, `${JSON.stringify(run)}\n`);
    expect(() => readSweepJournal(file)).toThrow(
      /does not open with the head of a sweep$/,
    );
    writeFileSync(file, `${JSON.stringify({ ...head, schemaVersion: 2 })}\n`);
    expect(() => readSweepJournal(file)).toThrow(/is of schema 2/);
    writeFileSync(file, `${JSON.stringify(head)}\nnull\n`);
    expect(() => readSweepJournal(file)).toThrow(
      /holds a line that is not of a journal: null$/,
    );
  });
});

// ---- The fingerprint of the code ----------------------------------------------

describe("The fingerprint of the code", () => {
  test("a change in the BUNGEE model invalidates the Ares sweep even if Ares itself is unchanged", () => {
    const packages = path.join(
      scratchDirectory("view-fingerprint"),
      "packages",
    );
    const root = path.join(packages, "cactus-plugin-ares-migration");
    const file = path.join(
      packages,
      "cactus-plugin-bungee-hermes",
      "dist/lib/main/typescript/view-creation/state.js",
    );
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "first implementation");
    const before = codeFingerprint(root);
    writeFileSync(file, "second implementation");
    expect(codeFingerprint(root)).not.toBe(before);
  });
  test("covers every file under src and scripts, and the recipe of the contracts: a file changed, added or removed gives another; a cache of Python and a build give the same", () => {
    const root = scratchDirectory("fingerprint");
    const put = (relative: string, text: string): void => {
      const file = path.join(root, relative);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    put("src/a/one.ts", "export const one = 1;\n");
    put("src/two.ts", "export const two = 2;\n");
    put("scripts/eval/run.ts", "run\n");
    put("foundry.toml", 'solc = "0.8.20"\n');
    const before = codeFingerprint(root);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    // A build, a cache of Python and a file a tool built from a source
    // change nothing.
    put("dist/foundry/out.json", "{}");
    put("scripts/eval/__pycache__/plots.pyc", "cache");
    put("scripts/eval/plots.pyc", "built from a source");
    expect(codeFingerprint(root)).toBe(before);
    // An edit, an addition, a removal and a change to the recipe.
    put("src/two.ts", "export const two = 3;\n");
    expect(codeFingerprint(root)).not.toBe(before);
    put("src/two.ts", "export const two = 2;\n");
    put("src/three.ts", "export const three = 3;\n");
    expect(codeFingerprint(root)).not.toBe(before);
    rmSync(path.join(root, "src/three.ts"));
    put("scripts/eval/run.ts", "run again\n");
    expect(codeFingerprint(root)).not.toBe(before);
    put("scripts/eval/run.ts", "run\n");
    put("foundry.toml", 'solc = "0.8.21"\n');
    expect(codeFingerprint(root)).not.toBe(before);
    put("foundry.toml", 'solc = "0.8.20"\n');
    expect(codeFingerprint(root)).toBe(before);
    // The order of the files is the order of their paths, not that of the file system.
    const other = scratchDirectory("fingerprint-again");
    put("src/a/one.ts", "export const one = 1;\n");
    expect(codeFingerprint(other)).not.toBe(before);
    expect(codeFingerprint(path.join(root, "nowhere"))).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  test("the fingerprint of the package is read off its own tree, and the digest of the options changes with the words they were asked for", () => {
    const cell = aCell({ contracts: 1, holdersPerContract: 10 });
    const other = aCell({ contracts: 10, holdersPerContract: 10 });
    const asked = { runs: 3, warmups: 1 };
    const digest = optionsDigestOf(1, [cell, other], asked);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(optionsDigestOf(1, [cell, other], asked)).toBe(digest);
    expect(codeFingerprint()).toMatch(/^[0-9a-f]{64}$/);
    // The experiment, the cells, the runs, the warm-ups, the seed, the
    // ledger and the options of the scenarios are part of it.
    expect(optionsDigestOf(2, [cell, other], asked)).not.toBe(digest);
    expect(optionsDigestOf(1, [cell], asked)).not.toBe(digest);
    expect(optionsDigestOf(1, [other, cell], asked)).not.toBe(digest);
    expect(optionsDigestOf(1, [cell, other], { ...asked, runs: 20 })).not.toBe(
      digest,
    );
    expect(
      optionsDigestOf(1, [cell, other], { ...asked, warmups: 2 }),
    ).not.toBe(digest);
    expect(optionsDigestOf(1, [cell, other], { ...asked, seed: 2 })).not.toBe(
      digest,
    );
    expect(
      optionsDigestOf(1, [cell, other], { ...asked, delayMs: 5_000 }),
    ).not.toBe(digest);
    expect(
      optionsDigestOf(1, [cell, other], { ...asked, guardrail: false }),
    ).not.toBe(digest);
    const onTheNode = aCell(
      { contracts: 1, holdersPerContract: 10 },
      "evm-fabric",
    );
    expect(optionsDigestOf(1, [onTheNode, other], asked)).not.toBe(digest);
    // The band is what the runner schedules a cell by, and no option of a
    // run: it is in no digest.
    expect(
      optionsDigestOf(1, [{ ...cell, band: "another band" }, other], asked),
    ).toBe(digest);
  });
});

// ---- The reporter takes a sweep up --------------------------------------------

/**
 * What two measurements of one cell never share, resumed or not: the
 * moments and the durations, the load of the machine and the notes that
 * speak of it, and the signatures, which are new at every signing, with
 * the sizes that follow from them. To these go the keys that end in `Ms`
 * (a time) and in `PerSecond` (a rate, which a time makes), wherever they
 * are: the statistics and the medians of the figures of time vanish with
 * their keys, and the counts beside them stay to be compared.
 */
const NEVER_SHARED = new Set([
  "generatedAt",
  "startedAt",
  "finishedAt",
  "load",
  "timestamp",
  "time",
  "notes",
  "medianLoad1m",
  "signature",
  // Independent sweeps use fresh migration IDs and bound keys.
  "cfgDigest",
  // JSON encodes signature bytes as decimal numbers of varying lengths.
  "authenticatedLogBytes",
  "evidenceJsonBytes",
  "viewJsonBytes",
]);

/** A value without what two measurements of one cell never share, at every depth. */
function withoutTime(value: unknown): unknown {
  const isTime = (key: string): boolean =>
    NEVER_SHARED.has(key) || key.endsWith("Ms") || key.endsWith("PerSecond");
  const walk = (held: unknown): unknown => {
    if (Array.isArray(held)) {
      return held.map(walk);
    }
    if (held === null || typeof held !== "object") {
      return held;
    }
    return Object.fromEntries(
      Object.entries(held as Record<string, unknown>)
        .filter(([key]) => !isTime(key))
        .map(([key, inner]) => [key, walk(inner)]),
    );
  };
  return walk(value);
}

describe("A sweep the reporter takes up", () => {
  test("a sweep run in one invocation and the same sweep resumed in three leave the same files, equal field by field: the report, the manifest and the log of the runs of each cell, with no slot run twice", async () => {
    const whole = scratchDirectory("whole");
    const resumed = scratchDirectory("resumed");
    const cells = [
      aCell({ contracts: 1, holdersPerContract: 4 }),
      aCell({ contracts: 1, holdersPerContract: 6 }),
    ].map(reporterVariablesOf);
    const options = { runs: 2, warmups: 1 };
    // What each sweep built: a scenario a slot, four a cell (its warm-up,
    // its two measured runs and its twin).
    const buildsIn = (): {
      readonly built: string[];
      readonly factory: EvalScenarioFactory;
    } => {
      const built: string[] = [];
      return {
        built,
        factory: async (variables) => {
          built.push(evalReportFileName(variables));
          return buildEvalScenario(variables);
        },
      };
    };
    const one = buildsIn();
    await runEvalCells(cells, {
      ...options,
      reportDir: whole,
      scenarioFactory: one.factory,
    });

    // The sweep resumed: a journal in memory that lets three slots be taken,
    // then two, then the rest.
    const slots: SweepSlot[] = [];
    let endedBefore = 0;
    let allowed = 0;
    const call = (): Promise<EvalCellResult[]> =>
      runEvalCells(cells, {
        ...options,
        reportDir: resumed,
        scenarioFactory: many.factory,
        journal: {
          slots: [...slots],
          mayTake: () => slots.length - endedBefore < allowed,
          persist: (slot) => {
            slots.push(slot);
          },
        },
      });
    const many = buildsIn();
    const suspendedAt = async (take: number): Promise<number> => {
      endedBefore = slots.length;
      allowed = take;
      try {
        await call();
      } catch (error) {
        expect(error).toBeInstanceOf(SweepSuspendedError);
        return (error as SweepSuspendedError).atSlot;
      }
      throw new Error("the sweep was not suspended");
    };
    expect(await suspendedAt(3)).toBe(3);
    // Nothing is written while the sweep is suspended: the logs of the
    // cells alone are there.
    expect(readdirSync(resumed).sort()).toEqual(
      cells.map((cell) => `${cellName(cell)}.operations.jsonl`).sort(),
    );
    // A run that was in flight when a process ended left lines in the log
    // of the first cell: they are cut away when the sweep resumes.
    appendFileSync(
      path.join(
        resumed,
        `${cellName(cells[0] as CampaignCellVariables)}.operations.jsonl`,
      ),
      `${'{"run":"in flight","timestamp":1,"kind":"phase-started"}\n'.repeat(1_500)}`,
    );
    expect(await suspendedAt(2)).toBe(5);
    endedBefore = slots.length;
    allowed = 100;
    await call();
    // Eight slots: the six runs of the two cells and their two twins, each once.
    expect(slots.map((slot) => slot.slot)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(one.built).toEqual(many.built);

    // The same files, and the same content field by field.
    expect(readdirSync(resumed).sort()).toEqual(readdirSync(whole).sort());
    for (const cell of cells) {
      const name = cellName(cell);
      const report = (directory: string): unknown =>
        withoutTime(
          JSON.parse(
            readFileSync(path.join(directory, `${name}.json`), "utf8"),
          ),
        );
      expect(report(resumed)).toEqual(report(whole));
      const manifest = (directory: string): unknown =>
        withoutTime(
          JSON.parse(
            readFileSync(
              path.join(directory, evalManifestFileName(cell)),
              "utf8",
            ),
          ),
        );
      expect(manifest(resumed)).toEqual(manifest(whole));
      const log = (directory: string): unknown[] =>
        readFileSync(path.join(directory, `${name}.operations.jsonl`), "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => withoutTime(JSON.parse(line)));
      expect(log(resumed)).toEqual(log(whole));
    }
    expect(
      readRegistry(resumed).map((entry) => [entry.cell, entry.measuredRuns]),
    ).toEqual(
      readRegistry(whole).map((entry) => [entry.cell, entry.measuredRuns]),
    );
  });

  test("a sweep whose every run ended before writes, when it is taken up, what a sweep that never stopped writes for the same runs: each file field for field, and nothing built again", async () => {
    const reportDir = scratchDirectory("replay");
    const cells = [
      aCell({ contracts: 1, holdersPerContract: 4 }),
      aCell({ contracts: 1, holdersPerContract: 6 }),
    ].map(reporterVariablesOf);
    const slots: SweepSlot[] = [];
    let built = 0;
    const factory: EvalScenarioFactory = async (variables) => {
      built += 1;
      return buildEvalScenario(variables);
    };
    // The sweep whole, keeping a journal as it goes: what eight invocations
    // that each ended slots of it would have left.
    await runEvalCells(cells, {
      runs: 2,
      warmups: 1,
      reportDir,
      scenarioFactory: factory,
      journal: {
        slots: [],
        mayTake: () => true,
        persist: (slot) => {
          slots.push(slot);
        },
      },
    });
    expect(built).toBe(8);
    const before = new Map(
      readdirSync(reportDir).map(
        (file) =>
          [file, readFileSync(path.join(reportDir, file), "utf8")] as const,
      ),
    );
    // Taken up with nothing left to run: the reports are written off the
    // journal, and no scenario is built.
    const replayed = await runEvalCells(cells, {
      runs: 2,
      warmups: 1,
      reportDir,
      scenarioFactory: factory,
      journal: {
        slots,
        mayTake: () => {
          throw new Error("no slot was left to ask for");
        },
        persist: () => {
          throw new Error("no slot was left to persist");
        },
      },
    });
    expect(built).toBe(8);
    expect(replayed.map((cell) => cell.measuredRuns)).toEqual([2, 2]);
    expect([...readdirSync(reportDir)].sort()).toEqual(
      [...before.keys()].sort(),
    );
    for (const [file, text] of before) {
      const now = readFileSync(path.join(reportDir, file), "utf8");
      if (file === "registry.jsonl") {
        // The registry grows by the line of each cell; the lines before stay.
        expect(now.startsWith(text)).toBe(true);
      } else if (file.endsWith(".jsonl")) {
        // The log of the runs is what the runs wrote, and is not written again.
        expect(now).toBe(text);
      } else {
        const same = JSON.parse(text) as Record<string, unknown>;
        const again = JSON.parse(now) as Record<string, unknown>;
        // The moment the report was generated is the one field that differs.
        expect({
          ...again,
          meta: { ...(again.meta as object), generatedAt: "" },
        }).toEqual({
          ...same,
          meta: { ...(same.meta as object), generatedAt: "" },
        });
      }
    }
  });

  test("the twin keeps its place and is not run again: a sweep suspended before the twin of a cell runs it alone in the invocation that follows", async () => {
    const directory = scratchDirectory("twin");
    const cells = [aCell({ contracts: 1, holdersPerContract: 4 })].map(
      reporterVariablesOf,
    );
    const slots: SweepSlot[] = [];
    const built: string[] = [];
    const factory = async (variables: EvalEnvVariables) => {
      built.push(evalReportFileName(variables));
      return buildEvalScenario(variables);
    };
    let endedBefore = 0;
    let allowed = 0;
    const call = (): Promise<EvalCellResult[]> =>
      runEvalCells(cells, {
        runs: 2,
        warmups: 1,
        reportDir: directory,
        scenarioFactory: factory,
        journal: {
          slots: [...slots],
          mayTake: () => slots.length - endedBefore < allowed,
          persist: (slot) => {
            slots.push(slot);
          },
        },
      });
    // The three runs of the cell, and not its twin.
    endedBefore = 0;
    allowed = 3;
    await expect(call()).rejects.toMatchObject({ atSlot: 3, slotsTotal: 4 });
    expect(built).toHaveLength(3);
    expect(readdirSync(directory).sort()).toEqual([
      `${cellName(cells[0] as CampaignCellVariables)}.operations.jsonl`,
    ]);
    endedBefore = 3;
    allowed = 100;
    const result = await call();
    // The twin alone was built, and the report says a twin checked the cell.
    expect(built).toHaveLength(4);
    expect(result[0]?.guardrail).toMatchObject({ status: "committed" });
    expect(readdirSync(directory).sort()).toEqual([
      `${cellName(cells[0] as CampaignCellVariables)}.json`,
      `${evalManifestFileName(cells[0] as CampaignCellVariables)}`,
      `${cellName(cells[0] as CampaignCellVariables)}.operations.jsonl`,
      "registry.jsonl",
    ]);
  });
});

// ---- The runner suspends a sweep and resumes it -------------------------------

/** The files set aside under superseded/, at every depth. */
function keptAsideOf(reportDir: string): string[] {
  const root = path.join(reportDir, SUPERSEDED_DIRECTORY);
  const walk = (at: string): string[] =>
    readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(at, entry.name);
      return entry.isDirectory() ? walk(file) : [file];
    });
  return existsSync(root) ? walk(root).sort() : [];
}

/**
 * Runs that take half again what the probe of their cell took: what the
 * probes say of a sweep is then short of what it takes, and a sweep that
 * fits a budget on paper is suspended over it in fact.
 */
const runsSlowerThanProbes: FakeBehaviour = {
  slotMs: aRunOf,
  runMs: (cell) => 1.5 * aRunOf(cell),
};

/**
 * An invocation of the tests that leaves the sweep of the cells selected
 * suspended: the chunk holds their probes and a few of their slots.
 */
async function suspendIn(
  label: string,
  chunkMinutes: number,
  behaviour: FakeBehaviour = { slotMs: aRunOf },
  only?: string,
): Promise<{
  readonly reportDir: string;
  readonly clock: FakeClock;
  readonly journalFile: string;
}> {
  const reportDir = scratchDirectory(label);
  const clock = clockOf();
  const lines: string[] = [];
  const report = await invocationOf(
    reportDir,
    clock,
    fakeRunnerOf(clock, behaviour).runner,
    lines,
    { chunkMinutes, ...(only === undefined ? {} : { only }) },
  );
  expect(report.halt).toBe("suspended");
  const [open] = interruptedSweeps(
    readState(path.join(reportDir, stateFileName(9)), 9),
  );
  return {
    reportDir,
    clock,
    journalFile: path.join(reportDir, sweepJournalFileName(9, open?.at ?? -1)),
  };
}

describe("A sweep the runner suspends and resumes", () => {
  test("the budget of the chunk spent over a sweep stops it before its next slot: the invocation ends suspended with the code 5, and the next one resumes it after the run that ended last, with no slot run twice", async () => {
    const reportDir = scratchDirectory("resumed");
    const clock = clockOf();
    const stateFile = path.join(reportDir, stateFileName(9));
    // A run of the cell of seven members takes four seconds; the chunk
    // holds its probe of four seconds and two of its five slots.
    const first = fakeRunnerOf(clock, { slotMs: aRunOf });
    const lines: string[] = [];
    const stopped = await invocationOf(reportDir, clock, first.runner, lines, {
      only: SEVEN,
      chunkMinutes: 0.2,
    });
    expect(lines).toEqual([
      `${SEVEN}: probing (evm-evm, 1,000 entries)`,
      `${SEVEN}: a run takes 4.0 s; 3 measured runs`,
      `${SEVEN}: a sweep of 1 cell, 5 runs interleaved`,
    ]);
    expect([stopped.halt, exitCodeOf(stopped), stopped.elapsedMs]).toEqual([
      "suspended",
      5,
      12_000,
    ]);
    expect(stopped.stopped).toBe(
      `the budget of the chunk is spent over the sweep of ${SEVEN}: 2 of 5 runs ended, and the next invocation resumes it`,
    );
    expect(stopped.ran).toEqual([]);
    expect(stopped.suspended).toEqual([
      { cells: [SEVEN], slotsDone: 2, slotsTotal: 5, waits: false },
    ]);
    expect(formatChunkTable(stopped)).toContain(
      `Suspended: the sweep of ${SEVEN} ended 2 of 5 runs; they are kept, and the next invocation resumes it.`,
    );
    // The state keeps the sweep open, and its journal holds the two runs.
    expect(readState(stateFile, 9).sweeps).toMatchObject([
      {
        cells: [SEVEN],
        slotsDone: 2,
        slotsTotal: 5,
        outcome: null,
        finishedAt: null,
      },
    ]);
    const journalFile = path.join(reportDir, sweepJournalFileName(9, 0));
    const journal = readSweepJournal(journalFile);
    expect(journal?.head).toMatchObject({
      kind: "sweep",
      experiment: 9,
      sweep: 0,
      cells: [SEVEN],
      runs: 3,
      warmups: 1,
      code: "c".repeat(64),
      options: optionsDigestOf(9, [committeeCell(7)], { runs: 3, warmups: 1 }),
    });
    expect(journal?.slots.map((slot) => slot.slot)).toEqual([0, 1]);
    expect(journal?.complete).toBe(false);
    expect(readdirSync(reportDir).sort()).toEqual([
      "experiment-9-state.json",
      "experiment-9-sweep-0.journal.jsonl",
    ]);

    // A process that ended between the writing of the state and that of
    // the journal leaves the state counting a run the journal does not
    // hold: the journal says what ended, and the count follows it.
    const ahead = readState(stateFile, 9);
    saveState(
      stateFile,
      withSweep(ahead, { ...(ahead.sweeps[0] as SweepRecord), slotsDone: 3 }, 0)
        .state,
    );

    // The invocation that follows resumes the sweep: the three slots that
    // remain, the twin among them, and no probe.
    const second = fakeRunnerOf(clock, { slotMs: aRunOf });
    lines.length = 0;
    const resumed = await invocationOf(reportDir, clock, second.runner, lines, {
      only: SEVEN,
      chunkMinutes: 0.2,
    });
    expect(lines).toEqual([
      `${SEVEN}: the sweep is resumed after 2 of 5 runs; 3 remain`,
      `${SEVEN}: done in 24.0 s`,
    ]);
    expect([resumed.halt, exitCodeOf(resumed), resumed.elapsedMs]).toEqual([
      "settled",
      0,
      12_000,
    ]);
    expect(second.built).toEqual([
      `${SEVEN}/run`,
      `${SEVEN}/run`,
      `${SEVEN}/twin`,
    ]);
    expect(second.calls).toEqual([{ cells: [SEVEN], probe: false }]);
    // What a cell costs counts every slot, those of the invocation before
    // included.
    expect(resumed.ran[0]).toMatchObject({
      cell: SEVEN,
      status: "done",
      probeMs: 4_000,
      runs: 3,
      durationMs: 24_000,
      startedAt: "2026-12-06T10:00:00.000Z",
    });
    // The sweep counts its five slots at the end, and no more.
    expect(readState(stateFile, 9).sweeps).toMatchObject([
      {
        cells: [SEVEN],
        slotsDone: 5,
        outcome: "done",
        startedAt: "2026-12-06T10:00:04.000Z",
      },
    ]);
    expect(readSweepJournal(journalFile)).toMatchObject({
      slots: [{ slot: 0 }, { slot: 1 }, { slot: 2 }, { slot: 3 }, { slot: 4 }],
      complete: true,
    });
    // A third invocation has nothing to take up.
    expect(resumed.suspended).toEqual([]);
  });

  test("the twin keeps its place: a sweep stopped before the twin of its cell leaves that twin alone to the invocation that follows", async () => {
    // The probe takes four seconds and the four runs sixteen: the chunk
    // holds them and not the twin.
    const reportDir = scratchDirectory("twin-alone");
    const clock = clockOf();
    const first = fakeRunnerOf(clock, { slotMs: aRunOf });
    const stopped = await invocationOf(reportDir, clock, first.runner, [], {
      only: SEVEN,
      chunkMinutes: 0.3,
    });
    expect([stopped.halt, stopped.suspended]).toEqual([
      "suspended",
      [{ cells: [SEVEN], slotsDone: 4, slotsTotal: 5, waits: false }],
    ]);
    const second = fakeRunnerOf(clock, { slotMs: aRunOf });
    const lines: string[] = [];
    const resumed = await invocationOf(reportDir, clock, second.runner, lines, {
      only: SEVEN,
    });
    expect(second.built).toEqual([`${SEVEN}/twin`]);
    expect(lines).toEqual([
      `${SEVEN}: the sweep is resumed after 4 of 5 runs; 1 remain`,
      `${SEVEN}: done in 24.0 s`,
    ]);
    expect([resumed.halt, exitCodeOf(resumed)]).toEqual(["settled", 0]);
  });

  test("a sweep is resumed only under the code it began with: under another the sweep starts again from its first run, the journal that was kept is set aside under superseded/, and the log says so", async () => {
    const { reportDir, clock, journalFile } = await suspendIn(
      "other-code",
      0.2,
      { slotMs: aRunOf },
      SEVEN,
    );
    expect(existsSync(journalFile)).toBe(true);

    // The tree changed: another fingerprint.
    const again = fakeRunnerOf(clock, { slotMs: aRunOf });
    const lines: string[] = [];
    const report = await invocationOf(reportDir, clock, again.runner, lines, {
      only: SEVEN,
      chunkMinutes: 0.2,
      codeFingerprint: () => "d".repeat(64),
    });
    const kept = keptAsideOf(reportDir);
    expect(kept).toEqual([
      path.join(
        reportDir,
        SUPERSEDED_DIRECTORY,
        path.basename(path.dirname(kept[0] ?? "")),
        "experiment-9-sweep-0.journal.jsonl",
      ),
    ]);
    expect(lines[0]).toBe(
      `${SEVEN}: stopped after 2 of 5 runs of their sweep, and the code changed since the sweep began (its journal was begun under cccccccccccc, and the tree is dddddddddddd); measured again from the first run, and the journal of the sweep is kept as ${kept[0]}`,
    );
    // The old journal is under superseded/, with what it held.
    expect(existsSync(journalFile)).toBe(false);
    expect(readSweepJournal(kept[0] as string)?.slots).toHaveLength(2);
    // The first slots of the sweep ran again, and the sweep is a new one.
    expect(again.built).toEqual([
      `${SEVEN}/run`,
      `${SEVEN}/run`,
      `${SEVEN}/run`,
    ]);
    expect(
      readState(path.join(reportDir, stateFileName(9)), 9).sweeps,
    ).toMatchObject([
      { cells: [SEVEN], slotsDone: 2, outcome: "superseded" },
      { cells: [SEVEN], slotsDone: 3, outcome: null },
    ]);
    expect(report.suspended).toEqual([
      { cells: [SEVEN], slotsDone: 3, slotsTotal: 5, waits: false },
    ]);
    // The new journal is at its own name, under the new code.
    expect(
      readSweepJournal(path.join(reportDir, sweepJournalFileName(9, 1)))?.head,
    ).toMatchObject({
      sweep: 1,
      code: "d".repeat(64),
    });
  });

  test("a sweep is resumed only under the options it began with: a journal that says other options is set aside, and so is one that is damaged or that an operation log does not answer to", async () => {
    // Other options: the head of the journal says another digest.
    const other = await suspendIn(
      "other-options",
      0.2,
      { slotMs: aRunOf },
      SEVEN,
    );
    const text = readFileSync(other.journalFile, "utf8");
    const digest = String(
      (JSON.parse(text.split("\n")[0] as string) as { options: string })
        .options,
    );
    writeFileSync(other.journalFile, text.replace(digest, "0".repeat(64)));
    const lines: string[] = [];
    await invocationOf(
      other.reportDir,
      other.clock,
      fakeRunnerOf(other.clock, { slotMs: aRunOf }).runner,
      lines,
      {
        only: SEVEN,
        chunkMinutes: 0.2,
      },
    );
    expect(lines[0]).toMatch(
      new RegExp(
        `^${SEVEN}: stopped after 2 of 5 runs of their sweep, and the options changed since the sweep began; measured again from the first run, and the journal of the sweep is kept as .*/superseded/[^/]+/experiment-9-sweep-0\\.journal\\.jsonl$`,
      ),
    );
    expect(existsSync(other.journalFile)).toBe(false);

    // Damaged: a line that is not JSON before the last.
    const damaged = await suspendIn("damaged", 0.2, { slotMs: aRunOf }, SEVEN);
    const held = readFileSync(damaged.journalFile, "utf8").split("\n");
    writeFileSync(
      damaged.journalFile,
      [held[0], "garbage", ...held.slice(1)].join("\n"),
    );
    lines.length = 0;
    await invocationOf(
      damaged.reportDir,
      damaged.clock,
      fakeRunnerOf(damaged.clock, { slotMs: aRunOf }).runner,
      lines,
      {
        only: SEVEN,
        chunkMinutes: 0.2,
      },
    );
    expect(lines[0]).toMatch(
      /and its journal cannot be read \(the journal .* holds a line that is not JSON: garbage\); measured again from the first run, and the journal of the sweep is kept as /,
    );

    // An operation log that holds less than the journal vouches for after
    // the run that ended last.
    const short = await suspendIn("short-log", 0.2, { slotMs: aRunOf }, SEVEN);
    const entries = jsonLinesOf(short.journalFile);
    writeFileSync(
      short.journalFile,
      entries
        .map((entry, at) =>
          JSON.stringify(
            at === entries.length - 1 ? { ...entry, logBytes: 500 } : entry,
          ),
        )
        .join("\n")
        .concat("\n"),
    );
    lines.length = 0;
    await invocationOf(
      short.reportDir,
      short.clock,
      fakeRunnerOf(short.clock, { slotMs: aRunOf }).runner,
      lines,
      {
        only: SEVEN,
        chunkMinutes: 0.2,
      },
    );
    expect(lines[0]).toMatch(
      new RegExp(
        `and its journal says the operation log of ${SEVEN} holds 500 bytes after the run that ended last, and the log holds 0; measured again from the first run, and the journal of the sweep is kept as `,
      ),
    );

    // No journal at all: the sweep is recorded interrupted, as a sweep
    // stopped over by a runner that kept none always was.
    const none = await suspendIn("no-journal", 0.2, { slotMs: aRunOf }, SEVEN);
    renameSync(none.journalFile, `${none.journalFile}.elsewhere`);
    lines.length = 0;
    await invocationOf(
      none.reportDir,
      none.clock,
      fakeRunnerOf(none.clock, { slotMs: aRunOf }).runner,
      lines,
      {
        only: SEVEN,
        chunkMinutes: 0.2,
      },
    );
    expect(lines[0]).toBe(
      `${SEVEN}: stopped after 2 of 5 runs of their sweep, and no journal of it is left; measured again from the first run`,
    );
    expect(
      readState(path.join(none.reportDir, stateFileName(9)), 9).sweeps,
    ).toMatchObject([
      { slotsDone: 2, outcome: "interrupted" },
      { slotsDone: 3, outcome: null },
    ]);
  });

  test("a sweep is resumed whole or not at all: when a cell of it is not selected the sweep waits, its selected cells wait with it, and the invocation ends suspended; selected together, the sweep resumes", async () => {
    // The probes take 9.5 s and say 15 s for the sweep of the two smallest
    // cells, which fits the chunk of 28.2 s; the runs take 22.5 s, and the
    // chunk holds nine of the ten slots, and not the twin of the second cell.
    const { reportDir, clock } = await suspendIn(
      "waits",
      0.47,
      runsSlowerThanProbes,
    );
    expect(
      readState(path.join(reportDir, stateFileName(9)), 9).sweeps,
    ).toMatchObject([{ cells: [ONE, THREE], slotsDone: 9, slotsTotal: 10 }]);

    // One cell of the sweep alone is selected: nothing runs.
    const waiting = fakeRunnerOf(clock, runsSlowerThanProbes);
    const lines: string[] = [];
    const report = await invocationOf(reportDir, clock, waiting.runner, lines, {
      chunkMinutes: 0.47,
      only: ONE,
    });
    expect(waiting.calls).toEqual([]);
    expect(lines).toEqual([
      `${ONE}, ${THREE}: the sweep is suspended and waits: a sweep is resumed with every cell of it selected together`,
    ]);
    expect([report.halt, exitCodeOf(report), report.counts.pending]).toEqual([
      "suspended",
      5,
      1,
    ]);
    expect(report.stopped).toBe(
      `1 cell remains in a sweep that is suspended (${ONE}); select every cell of that sweep together for it to resume`,
    );
    // The sweep waits, and the table of the invocation says what resumes
    // it: not the invocation that follows, one that selects it whole.
    expect(report.suspended).toEqual([
      { cells: [ONE, THREE], slotsDone: 9, slotsTotal: 10, waits: true },
    ]);
    expect(formatChunkTable(report)).toContain(
      `Suspended: the sweep of ${ONE}, ${THREE} ended 9 of 10 runs; they are kept, and an invocation that selects every cell of it together resumes it.`,
    );

    // Every cell selected: the twin that remains runs alone for the two
    // cells of the sweep, which is done; the invocation goes on with the
    // two cells that remain.
    const resumedBy = fakeRunnerOf(clock, runsSlowerThanProbes);
    lines.length = 0;
    const resumed = await invocationOf(
      reportDir,
      clock,
      resumedBy.runner,
      lines,
      { chunkMinutes: 2 },
    );
    expect(
      resumedBy.built.filter(
        (slot) => !slot.startsWith(`${FOUR}/`) && !slot.startsWith(`${SEVEN}/`),
      ),
    ).toEqual([`${THREE}/twin`]);
    expect(lines[0]).toBe(
      `${ONE}, ${THREE}: the sweep is resumed after 9 of 10 runs; 1 remain`,
    );
    expect([resumed.halt, exitCodeOf(resumed)]).toEqual(["settled", 0]);
    expect(resumed.ran.map((cell) => [cell.cell, cell.status])).toEqual([
      [ONE, "done"],
      [THREE, "done"],
      [FOUR, "done"],
      [SEVEN, "done"],
    ]);
  });

  test("the arguments of the script read --remeasure and --max-load, and refuse a load that is not a number of zero or more", () => {
    expect(
      parseRunnerArguments(
        ["--experiment", "1", "--remeasure", "digest", "--max-load", "2.5"],
        { reportDir: "d" },
      ),
    ).toEqual({
      experiment: 1,
      reportDir: "d",
      chunkMinutes: 10,
      only: "",
      ledger: undefined,
      remeasure: "digest",
      maxLoad: 2.5,
      runs: undefined,
    });
    expect(
      parseRunnerArguments(["--experiment", "1", "--max-load", "0"], {
        reportDir: "d",
      }),
    ).toMatchObject({ maxLoad: 0, remeasure: "" });
    for (const value of ["-1", "1e1", "high", ".5"]) {
      expect(() =>
        parseRunnerArguments(["--experiment", "1", "--max-load", value], {
          reportDir: "d",
        }),
      ).toThrow(
        `--max-load is a number >= 0, written with digits as 12 or 0.5, got ${value}`,
      );
    }
    expect(() =>
      parseRunnerArguments(["--experiment", "1", "--remeasure"], {
        reportDir: "d",
      }),
    ).toThrow(/--remeasure needs a value$/);
  });
});

// ---- A block measured again ---------------------------------------------------

describe("A block asked to be measured again", () => {
  test("its report, its manifest and the log of its runs are moved under superseded/, the state records where they went, and the block is probed and swept again as if it had never run", async () => {
    const reportDir = scratchDirectory("remeasure");
    const clock = clockOf();
    const files = [
      `${ONE}.json`,
      `${ONE}.manifest.json`,
      `${ONE}.operations.jsonl`,
    ];
    for (const file of files) {
      writeFileSync(path.join(reportDir, file), `${file}\n`);
    }
    // The registry is appended to and never rewritten: its line stays.
    writeFileSync(
      path.join(reportDir, "registry.jsonl"),
      `{"cell":"${ONE}"}\n`,
    );
    const before = doneRecord(committeeCell(1), 1_000);
    saveState(
      path.join(reportDir, stateFileName(9)),
      withRecord(emptyState(9), before),
    );

    const { runner, calls } = fakeRunnerOf(clock, { slotMs: aRunOf });
    const lines: string[] = [];
    const report = await invocationOf(reportDir, clock, runner, lines, {
      only: ONE,
      remeasure: ONE,
    });
    // The files are under superseded/<UTC time stamp>/, and nowhere else.
    const [stamp] = readdirSync(path.join(reportDir, SUPERSEDED_DIRECTORY));
    expect(stampedFilesIn(reportDir, stamp ?? "")).toEqual([...files].sort());
    for (const file of files) {
      expect(
        readFileSync(
          path.join(reportDir, SUPERSEDED_DIRECTORY, stamp ?? "", file),
          "utf8",
        ),
      ).toBe(`${file}\n`);
    }
    expect(readdirSync(reportDir).sort()).toEqual([
      "experiment-9-state.json",
      "experiment-9-sweep-0.journal.jsonl",
      "registry.jsonl",
      SUPERSEDED_DIRECTORY,
    ]);
    expect(report.superseded).toEqual([
      {
        cell: ONE,
        ledger: "evm-evm",
        at: "2026-12-06T10:00:00.000Z",
        to: `${SUPERSEDED_DIRECTORY}/${stamp ?? ""}`,
        files,
        record: before,
        sweeps: [],
      },
    ]);
    // The block was asked for everything again: its probe, then its sweep.
    expect(calls.map((call) => call.probe)).toEqual([true, false]);
    expect(report.ran.map((cell) => [cell.cell, cell.status])).toEqual([
      [ONE, "done"],
    ]);
    const state = readState(path.join(reportDir, stateFileName(9)), 9);
    expect(state.cells).toMatchObject([
      { cell: ONE, status: "done", probeMs: 1_000 },
    ]);
    expect(state.superseded).toEqual(report.superseded);
    expect(lines[0]).toBe(
      `${ONE}: measured again as if it had never run; ${files.join(", ")} are kept under ${SUPERSEDED_DIRECTORY}/${stamp ?? ""}`,
    );
    expect(formatChunkTable(report)).toContain(
      `Superseded: ${ONE} is measured again as if it had never run; its ${files.join(", ")} are under ${SUPERSEDED_DIRECTORY}/${stamp ?? ""}.`,
    );
    expect(readFileSync(path.join(reportDir, "registry.jsonl"), "utf8")).toBe(
      `{"cell":"${ONE}"}\n`,
    );

    // A text no cell of the experiment is named with is refused.
    await expect(
      invocationOf(reportDir, clock, runner, [], {
        only: ONE,
        remeasure: "no-cell-is-named-so",
      }),
    ).rejects.toThrow(
      /no selected cell of experiment 9 is named with no-cell-is-named-so/,
    );
  });

  test("a block in a sweep that is suspended takes the sweep with it: the sweep is set aside, with its journal, and the other cells of the sweep are measured again from their first run", async () => {
    // The chunk of 25.2 s holds the probes and eight of the ten slots of
    // the sweep of the two smallest cells.
    const { reportDir, clock, journalFile } = await suspendIn(
      "remeasure-suspended",
      0.42,
      runsSlowerThanProbes,
    );
    expect(existsSync(journalFile)).toBe(true);
    const { runner } = fakeRunnerOf(clock, runsSlowerThanProbes);
    const lines: string[] = [];
    const report = await invocationOf(reportDir, clock, runner, lines, {
      chunkMinutes: 0.42,
      remeasure: ONE,
    });
    const [stamp] = readdirSync(path.join(reportDir, SUPERSEDED_DIRECTORY));
    // The block had left no file; the journal of its sweep is what went.
    expect(stampedFilesIn(reportDir, stamp ?? "")).toEqual([
      path.basename(journalFile),
    ]);
    expect(existsSync(journalFile)).toBe(false);
    expect(report.superseded).toEqual([
      expect.objectContaining({ cell: ONE, sweeps: [0], files: [] }),
    ]);
    const state = readState(path.join(reportDir, stateFileName(9)), 9);
    expect(state.sweeps[0]).toMatchObject({
      cells: [ONE, THREE],
      outcome: "superseded",
    });
    expect(state.sweeps[0]?.finishedAt).not.toBeNull();
    expect(lines[0]).toBe(
      `${ONE}: measured again as if it had never run; it had left no file`,
    );
    // Nothing was resumed: the cells of the sweep were planned anew.
    expect(lines.join("\n")).not.toContain("the sweep is resumed after");
    expect(state.cells.find((cell) => cell.cell === ONE)?.status).not.toBe(
      "probed",
    );
  });
});

/** The files directly under a directory of the report, by name. */
function stampedFilesIn(reportDir: string, stamp: string): string[] {
  return readdirSync(path.join(reportDir, SUPERSEDED_DIRECTORY, stamp)).sort();
}

// ---- The load of the machine ---------------------------------------------------

describe("The load of the machine in what a cell leaves behind", () => {
  const smallCell = (): EvalEnvVariables =>
    reporterVariablesOf(aCell({ contracts: 1, holdersPerContract: 4 }));

  test("every run carries the load averages at the start of its slot and at the end of its run, and the free memory at the start; a measured run that began under the threshold is said in the log and noted in the report and in the manifest, and no run is skipped for it", async () => {
    const reportDir = scratchDirectory("load");
    const cell = smallCell();
    const name = cellName(cell);
    const said: string[] = [];
    // A threshold of zero: every measured run began under it.
    const result = await runEvalCells([cell], {
      runs: 2,
      warmups: 1,
      reportDir,
      maxLoad: 0,
      scenarioFactory: buildEvalScenario,
      log: (line) => said.push(line),
    });
    // The warm-up, the two measured runs and the twin all ran.
    expect(result[0]?.runs).toHaveLength(2);
    expect(result[0]?.measuredRuns).toBe(2);
    for (const run of result[0]?.runs ?? []) {
      expect(run.load?.atStart).toHaveLength(3);
      expect(run.load?.atEnd).toHaveLength(3);
      for (const average of [
        ...(run.load?.atStart ?? []),
        ...(run.load?.atEnd ?? []),
      ]) {
        expect(average).toBeGreaterThanOrEqual(0);
      }
      expect(run.load?.freeBytes).toBeGreaterThan(0);
    }
    // Said once for each measured run, and never for a warm-up run.
    expect(said).toHaveLength(2);
    for (const line of said) {
      expect(line).toMatch(
        new RegExp(
          `^${name}: run-\\d began under a 1-minute load of [\\d.]+, at or above the threshold of 0; `,
        ),
      );
    }
    const notes = loadNotesOf(result[0]?.runs ?? [], 0);
    expect(notes).toHaveLength(2);
    expect(result[0]?.notes.filter((note) => note.startsWith("load:"))).toEqual(
      notes,
    );
    const manifest = JSON.parse(
      readFileSync(path.join(reportDir, evalManifestFileName(cell)), "utf8"),
    ) as {
      runs: { measured: boolean; load?: RunLoad }[];
      notes: string[];
      medianLoad1m: number | null;
    };
    // The warm-up run carries its load too; the median is over the measured runs.
    expect(manifest.runs.map((run) => run.load !== undefined)).toEqual([
      true,
      true,
      true,
    ]);
    expect(manifest.notes).toEqual(notes);
    expect(manifest.medianLoad1m).toBe(
      medianOf((result[0]?.runs ?? []).map((run) => run.load?.atStart[0] ?? 0)),
    );
    const report = JSON.parse(
      readFileSync(path.join(reportDir, `${name}.json`), "utf8"),
    ) as {
      runs: { load?: RunLoad }[];
      notes: string[];
    };
    expect(report.runs.every((run) => run.load !== undefined)).toBe(true);
    expect(report.notes).toEqual(result[0]?.notes);
  });

  test("under a threshold no load reaches nothing is said and nothing noted; the threshold is the number of logical processors of the machine when the caller names none", async () => {
    const reportDir = scratchDirectory("quiet");
    const cell = smallCell();
    const said: string[] = [];
    const result = await runEvalCells([cell], {
      runs: 2,
      warmups: 1,
      reportDir,
      maxLoad: 1_000_000,
      scenarioFactory: buildEvalScenario,
      log: (line) => said.push(line),
    });
    expect(result[0]?.runs).toHaveLength(2);
    expect(said).toEqual([]);
    expect(result[0]?.notes.filter((note) => note.startsWith("load:"))).toEqual(
      [],
    );
    const manifest = JSON.parse(
      readFileSync(path.join(reportDir, evalManifestFileName(cell)), "utf8"),
    ) as { notes: string[]; medianLoad1m: number | null };
    expect(manifest.notes).toEqual([]);
    expect(manifest.medianLoad1m).not.toBeNull();
    expect(defaultMaxLoad()).toBe(os.cpus().length);
  });
});

// ---- The report of where the experiments stand ---------------------------------

describe("The report of where the experiments stand", () => {
  test("says, per experiment and per ledger, which blocks are done, which remain and what they are estimated at from their probes: a block in a suspended sweep for the share of its slots that remain", () => {
    const reportDir = scratchDirectory("standing");
    const one = committeeCell(1);
    const three = committeeCell(3);
    const four = committeeCell(4);
    const suspended: SweepRecord = {
      band: "1,000 entries",
      ledger: "evm-evm",
      cells: [THREE, FOUR],
      runs: 3,
      warmups: 1,
      slotsTotal: 10,
      slotsDone: 3,
      startedAt: "2026-12-06T10:00:00.000Z",
      finishedAt: null,
      outcome: null,
    };
    const state: ExperimentState = {
      ...emptyState(9),
      cells: [
        doneRecord(one, 1_000),
        probedRecord(three, 2_000),
        probedRecord(four, 2_500),
      ],
      sweeps: [suspended],
    };
    saveState(path.join(reportDir, stateFileName(9)), state);

    const standing = standingOf(COMMITTEES, state, COMMITTEES.cells);
    expect(standing).toHaveLength(2);
    const simulated = standing[0] as (typeof standing)[number];
    // A block costs its probe as many times as it has slots: five here.
    // The cell of seven members is told by the dearest run of its ledger.
    expect(
      simulated.blocks.map((block) => [
        block.cell,
        block.status,
        block.probeMs,
        block.takenMs,
        block.estimatedMs,
      ]),
    ).toEqual([
      [ONE, "done", 1_000, 5_000, null],
      [THREE, "probed", 2_000, null, 10_000 * (1 - 3 / 10)],
      [FOUR, "probed", 2_500, null, 12_500 * (1 - 3 / 10)],
      [SEVEN, "not-run", null, null, 20_000],
    ]);
    expect(simulated).toMatchObject({
      ledger: "evm-evm",
      done: 1,
      tooLong: 0,
      failed: 0,
      remaining: 3,
    });
    expect(simulated.estimatedMs).toBe(7_000 + 8_750 + 20_000);
    // Nothing ran on EVM–Fabric: nothing is known of what its blocks cost.
    const node = standing[1] as (typeof standing)[number];
    expect(node).toMatchObject({
      ledger: "evm-fabric",
      done: 0,
      remaining: 4,
      estimatedMs: null,
    });

    const markdown = formatStanding([
      { experiment: 9, title: COMMITTEES.title, ledgers: standing },
    ]);
    expect(markdown).toContain("## Experiment 9: Cost by committee size");
    expect(markdown).toContain(
      "| Block | Band | Level | Status | Probe | Runs |",
    );
    expect(markdown).toContain(
      `| ${ONE} | 1,000 entries | packed | done | 1.0 s | took 5.0 s |`,
    );
    expect(markdown).toContain(
      `| ${THREE} | 1,000 entries | packed | probed; sweep suspended after 3 of 10 runs | 2.0 s | about 7.0 s remain |`,
    );
    // The block that ran no probe is estimated by the probes of the
    // others, and the line that sums them up says where it stands.
    expect(markdown).toContain(
      `| ${SEVEN} | 1,000 entries | packed | not run | none | about 20.0 s, by the probes of other blocks |`,
    );
    expect(markdown).toContain(
      `1 of 4 blocks done, 0 too long, 0 failed; 3 remain, estimated at ${formatDuration(35_750)} from the probes of the ledger.`,
    );
    // Every block that remains was probed: the line speaks of their probes.
    const probed = formatStanding([
      {
        experiment: 9,
        title: COMMITTEES.title,
        ledgers: [
          {
            ...simulated,
            blocks: simulated.blocks.slice(0, 3),
            remaining: 2,
            estimatedMs: 15_750,
          },
        ],
      },
    ]);
    expect(probed).toContain(
      `1 of 3 blocks done, 0 too long, 0 failed; 2 remain, estimated at ${formatDuration(15_750)} from their probes.`,
    );
    expect(markdown).toContain(
      "0 of 4 blocks done, 0 too long, 0 failed; 4 remain, and nothing is known yet of what they cost.",
    );
  });

  test("the command prints it for the experiments asked for and ends with 0, and a selection that takes no block of an experiment is shown with no ledger", async () => {
    const reportDir = scratchDirectory("standing-command");
    const out: string[] = [];
    const err: string[] = [];
    const code = await evalCommand(
      [
        "report",
        "--report-dir",
        reportDir,
        "--experiment",
        "2",
        "--ledger",
        "evm-evm",
        "--only",
        "H100-K0-C10-N1-",
      ],
      { out: (line) => out.push(line), err: (line) => err.push(line) },
      { packageRoot: "/nowhere", pathValue: "", now: Date.now },
    );
    expect([code, err]).toEqual([0, []]);
    expect(out[0]).toBe("# Where the experiments stand");
    // The experiment of the committees on the simulated pair: one block
    // selected, never run.
    expect(out.join("\n")).toContain("## Experiment 2:");
    expect(out.join("\n")).toContain(
      "| not run | none | unknown: nothing ran on the ledger yet |",
    );
    expect(out.join("\n")).toContain(
      "0 of 1 blocks done, 0 too long, 0 failed; 1 remains, and nothing is known yet of what they cost.",
    );
    expect(out.at(-1)).toBe(`The states were read under ${reportDir}.`);

    // A state file that is not one the runner wrote is an error.
    writeFileSync(path.join(reportDir, stateFileName(2)), "{}");
    const refused = await evalCommand(
      ["report", "--report-dir", reportDir, "--experiment", "2"],
      { out: () => undefined, err: () => undefined },
      { packageRoot: "/nowhere", pathValue: "", now: Date.now },
    );
    expect(refused).toBe(2);
  });

  test("the command reads the new options: --remeasure and --max-load for run and all, and report with the selection", () => {
    expect(argumentsOf.parseArguments(["report"])).toEqual({
      help: false,
      command: "report",
      reportDir: undefined,
      experiment: undefined,
      ledger: undefined,
      only: undefined,
      runs: undefined,
    });
    expect(
      argumentsOf.parseArguments([
        "run",
        "--remeasure",
        "digest",
        "--max-load",
        "4",
      ]),
    ).toMatchObject({ remeasure: "digest", maxLoad: 4 });
    expect(
      argumentsOf.parseArguments([
        "all",
        "--remeasure",
        "digest",
        "--max-load",
        "0.5",
      ]),
    ).toMatchObject({ remeasure: "digest", maxLoad: 0.5 });
    for (const word of ["--remeasure", "--max-load", "report"]) {
      expect(argumentsOf.USAGE).toContain(word);
    }
    expect(argumentsOf.COMMANDS).toContain("report");
  });
});
