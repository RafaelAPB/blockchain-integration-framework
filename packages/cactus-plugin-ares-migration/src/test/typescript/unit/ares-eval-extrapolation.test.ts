/*
 * The extrapolation of the cost of a migration beyond the sizes of the
 * state that were measured: the script of the package
 * (scripts/eval/extrapolate.py) over a runs.csv made for the test, against
 * an arithmetic of the test's own. The latencies of the table are linear in
 * the entries plus a noise that is fixed, so that every run of the test
 * writes the same table. What the script writes (the fixed cost and the
 * cost per entry of each phase, their intervals, the prediction intervals
 * of a new observation at the measured sizes and beyond them, and the cost
 * per entry of each half of the sizes) must equal what the test computes
 * here again: the quantile of Student's t included, which the test finds by
 * another way than the module does. Everything is written under a temporary
 * directory, which is removed again; nothing reaches the network, and
 * nothing is left in the package.
 */

import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";

import {
  EvalAsset,
  EvalDirection,
} from "../../../main/typescript/ledgers/eval-scenario";
import {
  CSV_DIRECTORY_NAME,
  CsvTable,
  RUNS_TABLE,
  runsColumns,
} from "../utils/eval-csv";
import { PACKAGE_ROOT } from "../utils/eval-environment";
import { evalCellName } from "../utils/eval-manifest";
import { EvalEnvVariables, EvalLedger } from "../utils/eval-reporter";
import { medianOf } from "../utils/eval-statistics";
import { ExperimentLevel, scopeEntriesOf } from "../utils/experiments";

// ---- The script of the package ----------------------------------------------

/** The table the script writes, beside runs.csv. */
const EXTRAPOLATION_TABLE = "extrapolation.csv";

/** How the script is called, as it says so when it refuses an argument. */
const USAGE = "usage: extrapolate.py --report-dir <dir> [--beyond 2,5,10]";

/** The multiples of the largest measured size the script predicts at when `--beyond` is left out. */
const DEFAULT_BEYOND: readonly number[] = [2, 5, 10];

/**
 * The Python of the environment: the interpreter that the script
 * `eval:plots` of the package names, relative to the package (README, "The
 * environment of Python", says how it is made). The extrapolation runs with
 * the Python of the figures. A machine without it skips these tests, and
 * none of them fails there.
 */
const PYTHON = pythonOfTheEnvironment();

function pythonOfTheEnvironment(): string {
  const manifest = JSON.parse(
    readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  const interpreter =
    (/^\S+/.exec(manifest.scripts["eval:plots"] ?? "") ?? [])[0] ?? "";
  return interpreter === "" ? "" : path.resolve(PACKAGE_ROOT, interpreter);
}

interface ScriptRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the script of the extrapolation from the directory of the package, with the arguments given. */
function extrapolate(arguments_: readonly string[]): ScriptRun {
  const run = spawnSync(
    PYTHON,
    ["scripts/eval/extrapolate.py", ...arguments_],
    {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      // The PATH alone to the Python: nothing of the shell reaches it.
      env: { PATH: process.env.PATH ?? "" },
      timeout: 50_000,
    },
  );
  return {
    status: run.status ?? -1,
    stdout: run.stdout,
    stderr: run.stderr,
  };
}

/** Where the script writes its table in a directory of reports. */
function extrapolationTable(reportDir: string): string {
  return path.join(reportDir, CSV_DIRECTORY_NAME, EXTRAPOLATION_TABLE);
}

/** The files the cache of bytecode of scripts/eval holds for the module of the fit. The cache itself may not be there. */
function bytecodeOfTheModule(): string[] {
  const cache = path.join(PACKAGE_ROOT, "scripts", "eval", "__pycache__");
  return existsSync(cache)
    ? readdirSync(cache).filter((name) => name.startsWith("fit."))
    : [];
}

const describeWithTheEnvironment = existsSync(PYTHON)
  ? describe
  : describe.skip;

// ---- The temporary directories ----------------------------------------------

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
    path.join(tmpdir(), `ares-eval-extrapolation-${label}-`),
  );
  scratch.push(directory);
  return directory;
}

// ---- CSV as RFC 4180 --------------------------------------------------------

/** Parses a CSV file as RFC 4180: fields are split on the commas outside quotes, a quote is doubled inside a quoted field, a row ends at a line feed. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (quoted) {
      if (character === '"' && text.charAt(index + 1) === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** A CSV table of a test: its header, and its rows each by the name of its column. */
function readTable(file: string): {
  readonly header: string[];
  readonly rows: Record<string, string>[];
} {
  const [header, ...rest] = parseCsv(readFileSync(file, "utf8"));
  const columns = header ?? [];
  return {
    header: columns,
    rows: rest.map((values) =>
      Object.fromEntries(
        columns.map((name, index) => [name, values[index] ?? ""]),
      ),
    ),
  };
}

// ---- What the table must hold -----------------------------------------------

/** The header of extrapolation.csv. */
const HEADER = [
  "ledger",
  "asset",
  "level",
  "direction",
  "committeeSize",
  "quorumSize",
  "phase",
  "entries",
  "beyond",
  "multiple",
  "measuredMedianMs",
  "predictedMs",
  "interval",
  "predictionLowMs",
  "predictionHighMs",
  "fixedCostMs",
  "costPerEntryMs",
  "fixedCostLowMs",
  "fixedCostHighMs",
  "costPerEntryLowMs",
  "costPerEntryHighMs",
  "degreesOfFreedom",
  "residualStandardErrorMs",
  "rSquared",
  "cells",
  "runs",
  "smallerHalfEntries",
  "costPerEntrySmallerHalfMs",
  "costPerEntrySmallerHalfLowMs",
  "costPerEntrySmallerHalfHighMs",
  "largerHalfEntries",
  "costPerEntryLargerHalfMs",
  "costPerEntryLargerHalfLowMs",
  "costPerEntryLargerHalfHighMs",
  "note",
] as const;

/** The note every row carries, on the checkpoints a line carries. */
const NOTE =
  "A linear fit carries the checkpoints: each is one hash of the checkpoint before it and of the batch it closes, so their cost grows no faster than the entries.";

// ---- The table of the test --------------------------------------------------

/** The phases whose latency runs.csv holds, in the order of the table: the columns the script fits, each a line of its own. */
const PHASES = [
  "agreeMs",
  "extractMs",
  "consolidateMs",
  "endorseCStarMs",
  "endorseDStarMs",
  "stageMs",
  "approveMs",
  "approvalRoundMs",
  "commitMs",
  "migrationOtherMs",
  "totalMs",
] as const;

type Phase = (typeof PHASES)[number];

/** The phase whose latency is exactly its line, a power of two over eight per entry and no noise: its fit is exact and its R squared is 1. */
const EXACT_PHASE = "commitMs";

/** What a phase costs before its group adds to it: a fixed cost in milliseconds, and a cost per entry in milliseconds that the group multiplies. */
const PHASE_COSTS: readonly {
  readonly phase: Phase;
  readonly fixed: number;
  readonly perEntry: number;
}[] = PHASES.map((phase, index) => ({
  phase,
  fixed: phase === EXACT_PHASE ? 2 : 1 + 0.7 * index,
  perEntry: phase === EXACT_PHASE ? 0.125 : 0.0004 * (index + 1) ** 2,
}));

/** A group of the table: the six columns a line is fitted together by, and the line its latencies follow. */
interface Group {
  readonly ledger: EvalLedger;
  readonly asset: EvalAsset;
  readonly level: ExperimentLevel;
  readonly direction: EvalDirection;
  readonly committeeSize: number;
  readonly quorumSize: number;
  /** What the group adds to the fixed cost of a phase. */
  readonly fixed: number;
  /** What the group multiplies the cost per entry of a phase by. */
  readonly slope: number;
}

/** The shape of the state of a cell: the contracts of the token and its holders per contract, or the records and the contracts of the oracle. */
interface Shape {
  readonly keys?: number;
  readonly contracts: number;
  readonly holdersPerContract?: number;
}

/** A group of the table, with the shapes of its cells and its number of measured runs. */
interface GroupOfCells {
  readonly group: Group;
  readonly shapes: readonly Shape[];
  readonly runs: number;
}

/** The shapes of the state of the first experiment, by the entries they hold: one, ten, one hundred in two shapes and one thousand in three. */
const SHAPES_OF_THE_STATE: readonly Shape[] = [
  { contracts: 1, holdersPerContract: 1 },
  { contracts: 1, holdersPerContract: 10 },
  { contracts: 1, holdersPerContract: 100 },
  { contracts: 10, holdersPerContract: 10 },
  { contracts: 1, holdersPerContract: 1_000 },
  { contracts: 10, holdersPerContract: 100 },
  { contracts: 100, holdersPerContract: 10 },
];

/** Three shapes, of 11, 101 and 70 entries; the last leaves its holders out, and counts the ten of the default. */
const THREE_SHAPES: readonly Shape[] = [
  { contracts: 1, holdersPerContract: 11 },
  { contracts: 1, holdersPerContract: 101 },
  { contracts: 7 },
];

/** The group of the first experiment on a ledger, on the line given. */
function experimentGroup(
  ledger: EvalLedger,
  fixed: number,
  slope: number,
): Group {
  return {
    ledger,
    asset: "token",
    level: "packed",
    direction: "besu-to-fabric",
    committeeSize: 4,
    quorumSize: 3,
    fixed,
    slope,
  };
}

/**
 * The groups of the table. The first two are the seven shapes of the state
 * of the first experiment, on each ledger and on another line: four sizes
 * and seven cells, whose smaller half holds two. The next four cover the
 * cases of the diagnostic of linearity (four cells, five cells, three
 * sizes) and every column of the group but the ledger and the asset. The
 * oracle follows, with its records and a nonce per contract. The last two
 * have fewer than three sizes, and get no fit.
 */
const TABLE: readonly GroupOfCells[] = [
  {
    group: experimentGroup("simulated", 3, 1),
    shapes: SHAPES_OF_THE_STATE,
    runs: 5,
  },
  {
    group: experimentGroup("node", 8, 2.5),
    shapes: SHAPES_OF_THE_STATE,
    runs: 3,
  },
  {
    // Four sizes of one cell each: the halves of the sizes leave no
    // residual degree of freedom, and their slopes have no interval.
    group: { ...experimentGroup("simulated", 1.5, 0.7), level: "digest" },
    shapes: [10, 20, 40, 80].map((holders) => ({
      contracts: 1,
      holdersPerContract: holders,
    })),
    runs: 3,
  },
  {
    // Five sizes of one cell each, the other way round: the halves leave
    // one residual degree of freedom.
    group: {
      ...experimentGroup("simulated", 5, 1.2),
      level: "packed-digest",
      direction: "fabric-to-besu",
    },
    shapes: [10, 50, 250, 1_250, 6_250].map((holders) => ({
      contracts: 1,
      holdersPerContract: holders,
    })),
    runs: 3,
  },
  {
    // Three sizes on a committee of seven with a quorum of five: fewer
    // than four sizes, so no cost per entry by half.
    group: {
      ...experimentGroup("simulated", 2, 0.8),
      committeeSize: 7,
      quorumSize: 5,
    },
    shapes: THREE_SHAPES,
    runs: 3,
  },
  {
    // The same committee and the same sizes under another quorum.
    group: {
      ...experimentGroup("simulated", 6, 1.7),
      committeeSize: 7,
      quorumSize: 6,
    },
    shapes: THREE_SHAPES,
    runs: 3,
  },
  {
    // The oracle: its records and one nonce per contract, four cells over
    // three sizes.
    group: {
      ...experimentGroup("simulated", 4, 0.9),
      asset: "oracle",
    },
    shapes: [
      { keys: 10, contracts: 1 },
      { keys: 99, contracts: 1 },
      { keys: 1_000, contracts: 1 },
      { keys: 500, contracts: 501 },
    ],
    runs: 3,
  },
  {
    // Two sizes: no fit.
    group: {
      ...experimentGroup("simulated", 0, 1),
      committeeSize: 1,
      quorumSize: 1,
    },
    shapes: [
      { contracts: 1, holdersPerContract: 10 },
      { contracts: 1, holdersPerContract: 100 },
    ],
    runs: 3,
  },
  {
    // Three cells over two sizes: a size counts once however many cells
    // hold it. No fit.
    group: {
      ...experimentGroup("simulated", 0, 1),
      committeeSize: 3,
      quorumSize: 2,
    },
    shapes: [
      { contracts: 1, holdersPerContract: 10 },
      { contracts: 10, holdersPerContract: 10 },
      { contracts: 1, holdersPerContract: 100 },
    ],
    runs: 3,
  },
];

/** The latency no honest run has: the traps carry it, and a fit that took one of them in would show it. */
const ABSURD = 1_000_000;

/** A row of runs.csv that the fit must leave out. */
interface Trap {
  /** The group of the table whose key the row is under. */
  readonly of: number;
  readonly shape: Shape;
  readonly run: string;
  readonly status: "committed" | "aborted";
  /** What the variables of the cell say beyond those of an honest cell. */
  readonly overrides: Partial<EvalEnvVariables>;
}

/** The first group of the table, the one the traps are laid under. */
const FIRST = TABLE[0] as GroupOfCells;

/**
 * The traps, all under the key of the first group. The first three are
 * cells of sizes no honest cell has, so that a fit that took one in would
 * change; the last two are a warm-up and a run that aborted, under the
 * name of the first honest cell.
 */
const TRAPS: readonly Trap[] = [
  {
    of: 0,
    shape: { contracts: 1, holdersPerContract: 500 },
    run: "run-0",
    status: "committed",
    overrides: { fault: { id: "fabricated-value", faultyMembers: 1 } },
  },
  {
    of: 0,
    shape: { contracts: 1, holdersPerContract: 200 },
    run: "run-0",
    status: "committed",
    overrides: { conflicts: 1 },
  },
  {
    of: 0,
    shape: { contracts: 1, holdersPerContract: 300 },
    run: "run-0",
    status: "aborted",
    overrides: { abortAt: "agree" },
  },
  {
    of: 0,
    shape: SHAPES_OF_THE_STATE[0] as Shape,
    run: "warmup-0",
    status: "committed",
    overrides: {},
  },
  {
    of: 0,
    shape: SHAPES_OF_THE_STATE[0] as Shape,
    run: `run-${FIRST.runs}`,
    status: "aborted",
    overrides: {},
  },
];

/** The variables of a cell of the table, as the campaign states a cell. */
function variablesOf(
  group: Group,
  shape: Shape,
  runs: number,
): EvalEnvVariables {
  return {
    direction: group.direction,
    asset: group.asset,
    keys: shape.keys ?? 0,
    contracts: shape.contracts,
    ...(shape.holdersPerContract === undefined
      ? {}
      : { holdersPerContract: shape.holdersPerContract }),
    committeeSize: group.committeeSize,
    quorumSize: group.quorumSize,
    ...(group.level === "packed" ? {} : { migrationGranularity: group.level }),
    runs,
    warmups: 0,
    seed: 1,
    conflicts: 0,
    abortAt: undefined,
    ledger: group.ledger,
  };
}

/** The key of a group: its six columns. */
function keyOf(group: Group): string {
  return [
    group.ledger,
    group.asset,
    group.level,
    group.direction,
    group.committeeSize,
    group.quorumSize,
  ].join("|");
}

/** The group as stdout names it. */
function labelOf(group: Group): string {
  return `${group.ledger} ${group.asset} ${group.level} ${group.direction} N${group.committeeSize} Q${group.quorumSize}`;
}

/**
 * A noise that is fixed: strictly between -1 and 1, a function of the three
 * whole numbers alone (their bits mixed by multiplications and shifts), so
 * that every run of the test writes the same table.
 */
function noise(first: number, second: number, third: number): number {
  let mixed =
    Math.imul(first + 0x9e3779b9, 0x85ebca6b) ^
    Math.imul(second + 0xc2b2ae35, 0x27d4eb2f) ^
    Math.imul(third + 0x165667b1, 0x9e3779b1);
  mixed ^= mixed >>> 16;
  mixed = Math.imul(mixed, 0x7feb352d);
  mixed ^= mixed >>> 15;
  mixed = Math.imul(mixed, 0x846ca68b);
  mixed ^= mixed >>> 16;
  return ((mixed >>> 0) / 0x100000000) * 2 - 1;
}

/** The latency of a phase of a run of an honest cell: the line of its group, and a noise of two percent of it and a little more, which leaves the fit residuals to estimate its error from. */
function latencyOf(
  group: Group,
  entries: number,
  phaseIndex: number,
  cellIndex: number,
  runIndex: number,
): number {
  const cost = PHASE_COSTS[phaseIndex] as (typeof PHASE_COSTS)[number];
  if (cost.phase === EXACT_PHASE) {
    return cost.fixed + cost.perEntry * entries;
  }
  const line = group.fixed + cost.fixed + group.slope * cost.perEntry * entries;
  return line + noise(cellIndex, runIndex, phaseIndex) * (0.02 * line + 0.005);
}

/** An honest cell as the fit reads it: its entries, and the latency of each of its runs, by phase. */
interface HonestCell {
  readonly entries: number;
  readonly latencies: readonly (readonly number[])[];
}

/** A group as the fit reads it. */
interface FittedGroup {
  readonly group: Group;
  readonly cells: readonly HonestCell[];
}

/** What the table of the test holds, for the test to compute what the script must write. */
interface Truth {
  readonly groups: ReadonlyMap<string, FittedGroup>;
  /** The keys of the groups that have fewer than three sizes. */
  readonly refused: readonly string[];
}

/** Writes a row of runs.csv as eval-csv.ts writes one. */
function writeRun(
  table: CsvTable,
  columns: readonly string[],
  variables: EvalEnvVariables,
  run: string,
  status: "committed" | "aborted",
  latencies: readonly number[],
): void {
  const cell = evalCellName(variables);
  const row: Record<string, unknown> = {
    cell,
    run: `${cell}/${run}`,
    runIndex: run.startsWith("run-") ? Number(run.slice(4)) : "",
    status,
    direction: variables.direction,
    asset: variables.asset ?? "oracle",
    keys: variables.keys,
    contracts: variables.contracts,
    holdersPerContract: variables.holdersPerContract ?? "",
    committeeSize: variables.committeeSize,
    quorumSize: variables.quorumSize,
    migrationGranularity: variables.migrationGranularity ?? "packed",
    runs: variables.runs,
    warmups: variables.warmups,
    seed: variables.seed,
    conflicts: variables.conflicts,
    abortAt: variables.abortAt ?? "",
    fault: variables.fault?.id ?? "",
    faultyMembers: variables.fault?.faultyMembers ?? "",
    waitSeconds: variables.fault?.waitSeconds ?? "",
    ledger: variables.ledger ?? "simulated",
    ...Object.fromEntries(
      PHASES.map((phase, at) => [phase, latencies[at] ?? ""]),
    ),
    keyCount: scopeEntriesOf(variables),
  };
  table.writeRow(columns.map((column) => row[column] ?? ""));
}

/** Writes the runs.csv of the test: every group of the table with its cells and its runs, then the traps. Returns what it wrote. */
function syntheticRuns(csvDirectory: string): Truth {
  mkdirSync(csvDirectory, { recursive: true });
  const columns = runsColumns();
  const runs = new CsvTable(path.join(csvDirectory, RUNS_TABLE), columns);
  const groups = new Map<string, FittedGroup>();
  let cellIndex = 0;
  for (const { group, shapes, runs: measured } of TABLE) {
    const cells: HonestCell[] = [];
    for (const shape of shapes) {
      const variables = variablesOf(group, shape, measured);
      const entries = scopeEntriesOf(variables);
      // The latency of each phase, then of each run.
      const latencies = PHASES.map((_, phaseIndex) =>
        Array.from({ length: measured }, (_, runIndex) =>
          latencyOf(group, entries, phaseIndex, cellIndex, runIndex),
        ),
      );
      for (let runIndex = 0; runIndex < measured; runIndex += 1) {
        writeRun(
          runs,
          columns,
          variables,
          `run-${runIndex}`,
          "committed",
          latencies.map((ofPhase) => ofPhase[runIndex] as number),
        );
      }
      cells.push({ entries, latencies });
      cellIndex += 1;
    }
    groups.set(keyOf(group), { group, cells });
  }
  TRAPS.forEach((trap, at) => {
    writeRun(
      runs,
      columns,
      {
        ...variablesOf(FIRST.group, trap.shape, FIRST.runs),
        ...trap.overrides,
      },
      trap.run,
      trap.status,
      PHASES.map(() => ABSURD + at),
    );
  });
  runs.close();
  const refused = [...groups.values()]
    .filter(({ cells }) => new Set(cells.map((cell) => cell.entries)).size < 3)
    .map(({ group }) => keyOf(group));
  return { groups, refused };
}

// ---- The arithmetic of the test ---------------------------------------------

/**
 * The integral from 0 to `theta` of the cosine to a power, by Simpson's
 * rule over 8192 equal intervals. Under the change of variable
 * `t = sqrt(v) tan(theta)` the density of Student's t with v degrees of
 * freedom is the cosine to the power (v - 1), up to a constant that the
 * integral over the half circle fixes. This is the way of the test to the
 * law, where the module follows the reduction of the same integral: on the
 * powers met here the error of the rule is below 1e-14, under the 1e-16 of
 * the double arithmetic itself.
 */
function cosineIntegral(theta: number, power: number): number {
  const intervals = 1 << 13;
  const step = theta / intervals;
  // The two ends once, the odd points four times, the even points twice.
  let sum = 1 + Math.cos(theta) ** power;
  for (let interval = 1; interval < intervals; interval += 1) {
    sum += (interval % 2 === 1 ? 4 : 2) * Math.cos(interval * step) ** power;
  }
  return (sum * step) / 3;
}

const QUANTILES = new Map<number, number>();

/** The 0.975 quantile of Student's t, by the integral of its density: the angle is halved sixty times, to narrower than any number there. */
function studentT975(degreesOfFreedom: number): number {
  const known = QUANTILES.get(degreesOfFreedom);
  if (known !== undefined) {
    return known;
  }
  const power = degreesOfFreedom - 1;
  const whole = cosineIntegral(Math.PI / 2, power);
  let low = 0;
  let high = Math.PI / 2;
  for (let halving = 0; halving < 60; halving += 1) {
    const middle = low + (high - low) / 2;
    if (cosineIntegral(middle, power) / whole < 0.95) {
      low = middle;
    } else {
      high = middle;
    }
  }
  const found = Math.sqrt(degreesOfFreedom) * Math.tan((low + high) / 2);
  QUANTILES.set(degreesOfFreedom, found);
  return found;
}

type Point = readonly [number, number];

/** A line through points by ordinary least squares, written here from its formulas, with what the prediction interval and the halves need. */
interface Line {
  readonly fixed: number;
  readonly perEntry: number;
  readonly fixedInterval: readonly [number, number] | null;
  readonly perEntryInterval: readonly [number, number] | null;
  readonly degreesOfFreedom: number;
  readonly residualStandardError: number;
  readonly residualSumOfSquares: number;
  readonly rSquared: number;
  readonly points: number;
  readonly meanSize: number;
  readonly sumOfSquares: number;
}

/** The least squares line through the points `(size, latency)`: an error when they are fewer than two or are of one size. No interval when there is no residual degree of freedom to estimate the error from. */
function fitted(points: readonly Point[]): Line {
  const count = points.length;
  const meanSize = points.reduce((sum, [size]) => sum + size, 0) / count;
  const meanLatency =
    points.reduce((sum, [, latency]) => sum + latency, 0) / count;
  const sumOfSquares = points.reduce(
    (sum, [size]) => sum + (size - meanSize) ** 2,
    0,
  );
  if (count < 2 || sumOfSquares === 0) {
    throw new Error(`no line through ${count} points of one size`);
  }
  const perEntry =
    points.reduce(
      (sum, [size, latency]) =>
        sum + (size - meanSize) * (latency - meanLatency),
      0,
    ) / sumOfSquares;
  const fixed = meanLatency - perEntry * meanSize;
  // The residuals are taken from the line here, where the module takes
  // them from the means.
  const residualSumOfSquares = points.reduce(
    (sum, [size, latency]) => sum + (latency - (fixed + perEntry * size)) ** 2,
    0,
  );
  const total = points.reduce(
    (sum, [, latency]) => sum + (latency - meanLatency) ** 2,
    0,
  );
  const degreesOfFreedom = count - 2;
  const without = {
    fixed,
    perEntry,
    fixedInterval: null,
    perEntryInterval: null,
    degreesOfFreedom,
    residualStandardError: Number.NaN,
    residualSumOfSquares,
    rSquared: Number.NaN,
    points: count,
    meanSize,
    sumOfSquares,
  };
  if (degreesOfFreedom < 1) {
    return without;
  }
  const residualStandardError = Math.sqrt(
    residualSumOfSquares / degreesOfFreedom,
  );
  const quantile = studentT975(degreesOfFreedom);
  const halfPerEntry =
    quantile *
    Math.sqrt((residualStandardError * residualStandardError) / sumOfSquares);
  const halfFixed =
    quantile *
    residualStandardError *
    Math.sqrt(1 / count + meanSize ** 2 / sumOfSquares);
  return {
    ...without,
    fixedInterval: [fixed - halfFixed, fixed + halfFixed],
    perEntryInterval: [perEntry - halfPerEntry, perEntry + halfPerEntry],
    residualStandardError,
    rSquared: total === 0 ? Number.NaN : 1 - residualSumOfSquares / total,
  };
}

/** The 95 percent prediction interval of the line at a size: the interval of one new observation, which carries the variance of a residual. */
function predictionInterval(
  line: Line,
  size: number,
): readonly [number, number] {
  const predicted = line.fixed + line.perEntry * size;
  const half =
    studentT975(line.degreesOfFreedom) *
    line.residualStandardError *
    Math.sqrt(
      1 + 1 / line.points + (size - line.meanSize) ** 2 / line.sumOfSquares,
    );
  return [predicted - half, predicted + half];
}

/** The cost per entry of one half of the sizes, as the script writes it. */
interface HalfSlope {
  readonly value: number;
  readonly interval: readonly [number, number] | null;
  /** The sizes of the half, from its first to its last. */
  readonly span: string;
}

/** The two halves of the sizes; a null one where the sizes are fewer than four. */
interface Halves {
  readonly smaller: HalfSlope | null;
  readonly larger: HalfSlope | null;
}

/**
 * The cost per entry fitted on the points of the smaller half of the sizes
 * and on those of the larger half. The sizes are ordered and cut in two,
 * and the larger half takes the middle size when they are an odd number.
 * Each interval comes from the residuals of the two half-fits pooled, with
 * the points less four degrees of freedom: the error variance when the
 * growth is linear. Fewer than four sizes give no slope, and fewer than
 * five points no interval.
 */
function halved(points: readonly Point[]): Halves {
  const sizes = [...new Set(points.map(([size]) => size))].sort(
    (left, right) => left - right,
  );
  if (sizes.length < 4) {
    return { smaller: null, larger: null };
  }
  const cut = Math.floor(sizes.length / 2);
  const smaller = fitted(
    points.filter(([size]) => size <= (sizes[cut - 1] as number)),
  );
  const larger = fitted(
    points.filter(([size]) => size >= (sizes[cut] as number)),
  );
  const degreesOfFreedom = smaller.degreesOfFreedom + larger.degreesOfFreedom;
  const pooled =
    degreesOfFreedom < 1
      ? null
      : (smaller.residualSumOfSquares + larger.residualSumOfSquares) /
        degreesOfFreedom;
  const slopeOf = (
    line: Line,
    sizesOfTheHalf: readonly number[],
  ): HalfSlope => {
    const half =
      pooled === null
        ? 0
        : studentT975(degreesOfFreedom) * Math.sqrt(pooled / line.sumOfSquares);
    return {
      value: line.perEntry,
      interval:
        pooled === null ? null : [line.perEntry - half, line.perEntry + half],
      span: `${sizesOfTheHalf[0] as number}-${
        sizesOfTheHalf[sizesOfTheHalf.length - 1] as number
      }`,
    };
  };
  return {
    smaller: slopeOf(smaller, sizes.slice(0, cut)),
    larger: slopeOf(larger, sizes.slice(cut)),
  };
}

/** A row the script must write: its key (its group, its phase and its size), its columns by name, a number or an empty field for one that holds a number. */
interface ExpectedRow {
  readonly key: string;
  readonly text: Readonly<Record<string, string>>;
  readonly numbers: Readonly<Record<string, number | "">>;
}

/** The sizes a group was measured at, in ascending order. */
function sizesOf(cells: readonly HonestCell[]): number[] {
  return [...new Set(cells.map((cell) => cell.entries))].sort(
    (left, right) => left - right,
  );
}

/** What the script must write for a group whose fit is not refused: one row per phase and per size, the measured sizes and then each multiple of the largest. */
function expectedOf(
  group: Group,
  cells: readonly HonestCell[],
  beyond: readonly number[],
): ExpectedRow[] {
  const identity = {
    ledger: group.ledger,
    asset: group.asset,
    level: group.level,
    direction: group.direction,
    committeeSize: String(group.committeeSize),
    quorumSize: String(group.quorumSize),
  };
  const rows: ExpectedRow[] = [];
  PHASES.forEach((phase, phaseIndex) => {
    // One point per cell, and the latencies of the group by size for the
    // median that was measured.
    const points = cells.map(
      (cell): Point => [
        cell.entries,
        medianOf(cell.latencies[phaseIndex] as number[]),
      ],
    );
    const line = fitted(points);
    const halves = halved(points);
    const largest = sizesOf(cells)[sizesOf(cells).length - 1] as number;
    const latenciesAt = new Map<number, number[]>();
    for (const cell of cells) {
      latenciesAt.set(cell.entries, [
        ...(latenciesAt.get(cell.entries) ?? []),
        ...(cell.latencies[phaseIndex] as number[]),
      ]);
    }
    const fixedInterval = line.fixedInterval as readonly [number, number];
    const perEntryInterval = line.perEntryInterval as readonly [number, number];
    const ofTheFit = {
      fixedCostMs: line.fixed,
      costPerEntryMs: line.perEntry,
      fixedCostLowMs: fixedInterval[0],
      fixedCostHighMs: fixedInterval[1],
      costPerEntryLowMs: perEntryInterval[0],
      costPerEntryHighMs: perEntryInterval[1],
      degreesOfFreedom: line.degreesOfFreedom,
      residualStandardErrorMs: line.residualStandardError,
      rSquared: line.rSquared,
      cells: line.points,
      runs: [...latenciesAt.values()].reduce(
        (sum, latencies) => sum + latencies.length,
        0,
      ),
    };
    const ofTheHalves = (
      half: HalfSlope | null,
    ): {
      readonly costPerEntry: number | "";
      readonly low: number | "";
      readonly high: number | "";
    } => ({
      costPerEntry: half?.value ?? "",
      low: half?.interval?.[0] ?? "",
      high: half?.interval?.[1] ?? "",
    });
    const sizesOfRows: readonly (readonly [number, boolean, number | null])[] =
      [
        ...sizesOf(cells).map((size): [number, boolean, number | null] => [
          size,
          false,
          null,
        ]),
        ...beyond.map((multiple): [number, boolean, number | null] => [
          multiple * largest,
          true,
          multiple,
        ]),
      ];
    for (const [size, isBeyond, multiple] of sizesOfRows) {
      const [low, high] = predictionInterval(line, size);
      const smaller = ofTheHalves(halves.smaller);
      const larger = ofTheHalves(halves.larger);
      rows.push({
        key: [keyOf(group), phase, String(size)].join("|"),
        text: {
          ...identity,
          phase,
          entries: String(size),
          beyond: String(isBeyond),
          multiple: multiple === null ? "" : String(multiple),
          // The median is the middle run of the cell: no arithmetic, so the
          // script must write it to the digit.
          measuredMedianMs: isBeyond
            ? ""
            : String(medianOf(latenciesAt.get(size) as number[])),
          interval: "prediction",
          smallerHalfEntries: halves.smaller?.span ?? "",
          largerHalfEntries: halves.larger?.span ?? "",
          note: NOTE,
        },
        numbers: {
          predictedMs: line.fixed + line.perEntry * size,
          predictionLowMs: low,
          predictionHighMs: high,
          ...ofTheFit,
          costPerEntrySmallerHalfMs: smaller.costPerEntry,
          costPerEntrySmallerHalfLowMs: smaller.low,
          costPerEntrySmallerHalfHighMs: smaller.high,
          costPerEntryLargerHalfMs: larger.costPerEntry,
          costPerEntryLargerHalfLowMs: larger.low,
          costPerEntryLargerHalfHighMs: larger.high,
        },
      });
    }
  });
  return rows;
}

// ---- What is compared -------------------------------------------------------

/**
 * Nine significant digits. The two arithmetics differ in the order of their
 * sums, by the round-off of the double arithmetic (1e-16 relative at each
 * step), and in the quantile of Student's t: exact here to 1e-14 by the
 * integration of the density, and in the module to 1e-15 by the closed
 * form. The intercept of a line subtracts a slope times a mean size, which
 * loses what the size adds to the round-off: below 1e-13 for the sizes of
 * the table. Nine digits leave three orders of margin over all of it.
 */
const SIGNIFICANT_DIGITS = 9;

/** Nine significant digits of a number: the half of the unit in the ninth digit, which is an absolute 1e-9 below one. */
function expectNineDigits(
  what: string,
  actual: number,
  expected: number,
): void {
  const order = Math.max(0, Math.floor(Math.log10(Math.abs(expected))));
  expect({ what, value: actual }).toEqual({
    what,
    value: expect.closeTo(expected, SIGNIFICANT_DIGITS - order),
  });
}

/** A row of the table as it must be: its text column by column, and its numbers to nine digits, each written as the other tables write a number. */
function expectRow(row: Record<string, string>, expected: ExpectedRow): void {
  // Every column is covered by one of the two.
  expect(
    [...Object.keys(expected.text), ...Object.keys(expected.numbers)].sort(),
  ).toEqual([...HEADER].sort());
  for (const [column, value] of Object.entries(expected.text)) {
    expect({ key: expected.key, column, value: row[column] }).toEqual({
      key: expected.key,
      column,
      value,
    });
  }
  for (const [column, value] of Object.entries(expected.numbers)) {
    const text = row[column] as string;
    if (value === "") {
      expect({ key: expected.key, column, value: text }).toEqual({
        key: expected.key,
        column,
        value: "",
      });
      continue;
    }
    // Written in full precision, as eval-csv.ts writes a number: the
    // shortest decimal that reads back as the same number, and never a
    // padded one nor a rounded one.
    expect({
      key: expected.key,
      column,
      written: String(Number(text)),
    }).toEqual({ key: expected.key, column, written: text });
    expectNineDigits(`${expected.key} ${column}`, Number(text), value);
  }
}

/** The order the script takes the groups in: by their six columns, the committee and the quorum as numbers. */
function compareGroups(left: Group, right: Group): number {
  const mine: readonly (string | number)[] = [
    left.ledger,
    left.asset,
    left.level,
    left.direction,
    left.committeeSize,
    left.quorumSize,
  ];
  const its: readonly (string | number)[] = [
    right.ledger,
    right.asset,
    right.level,
    right.direction,
    right.committeeSize,
    right.quorumSize,
  ];
  for (let at = 0; at < mine.length; at += 1) {
    const one = mine[at] as string | number;
    const other = its[at] as string | number;
    if (typeof one === "number" && typeof other === "number") {
      if (one !== other) {
        return one - other;
      }
    } else if (String(one) !== String(other)) {
      return String(one) < String(other) ? -1 : 1;
    }
  }
  return 0;
}

/** A run of the script over the runs.csv of the test, with its table checked row by row against the arithmetic of the test. */
interface Checked {
  readonly run: ScriptRun;
  readonly truth: Truth;
  /** The groups with a fit, in the order of the script. */
  readonly fitted: readonly FittedGroup[];
  readonly rows: readonly Record<string, string>[];
}

/** Writes the runs.csv of the test, runs the script on it with the arguments given after its directory, and checks the header, every row and every line of stdout. */
function checkedExtrapolation(
  label: string,
  beyond: readonly number[],
  ...rest: readonly string[]
): Checked {
  const reportDir = scratchDirectory(label);
  const truth = syntheticRuns(path.join(reportDir, CSV_DIRECTORY_NAME));

  const run = extrapolate(["--report-dir", reportDir, ...rest]);

  expect([run.status, run.stderr]).toEqual([0, ""]);
  // The script imports the module of the fit from the directory of the
  // package, and compiles it in memory: nothing is left there.
  expect(bytecodeOfTheModule()).toEqual([]);
  const table = readTable(extrapolationTable(reportDir));
  expect(table.header).toEqual([...HEADER]);
  const all = [...truth.groups.values()].sort((left, right) =>
    compareGroups(left.group, right.group),
  );
  const fittedGroups = all.filter(
    ({ group }) => !truth.refused.includes(keyOf(group)),
  );
  const expected = fittedGroups.flatMap(({ group, cells }) =>
    expectedOf(group, cells, beyond),
  );
  expect(table.rows).toHaveLength(expected.length);
  const rowsByKey = new Map(table.rows.map((row) => [rowKey(row), row]));
  expect(rowsByKey.size).toBe(table.rows.length);
  expected.forEach((row, at) => {
    // In the order of the script: the groups, then the phases, then the
    // sizes.
    expect(rowKey(table.rows[at] as Record<string, string>)).toBe(row.key);
    expectRow(rowsByKey.get(row.key) as Record<string, string>, row);
  });

  // One line per group and phase, and one per group without a fit; then
  // the line that names the table.
  const lines = run.stdout.split("\n");
  expect(lines[lines.length - 1]).toBe("");
  const said = lines.slice(0, -1) as string[];
  expect(said[said.length - 1]).toBe(
    `The extrapolation is in ${extrapolationTable(reportDir)}.`,
  );
  const prefixes = all.flatMap(({ group }) =>
    truth.refused.includes(keyOf(group))
      ? [`${labelOf(group)} | no fit: `]
      : PHASES.map((phase) => `${labelOf(group)} | ${phase} | fixed cost `),
  );
  expect(said.slice(0, -1)).toHaveLength(prefixes.length);
  prefixes.forEach((prefix, at) => {
    expect((said[at] as string).startsWith(prefix)).toBe(true);
  });
  return { run, truth, fitted: fittedGroups, rows: table.rows };
}

/** The key of a row of extrapolation.csv: its group, its phase and its size. */
function rowKey(row: Record<string, string>): string {
  return [
    row.ledger,
    row.asset,
    row.level,
    row.direction,
    row.committeeSize,
    row.quorumSize,
    row.phase,
    row.entries,
  ].join("|");
}

/** The rows of the table under the key of a group. */
function rowsOf(
  rows: readonly Record<string, string>[],
  group: Group,
): Record<string, string>[] {
  return rows.filter((row) => rowKey(row).startsWith(`${keyOf(group)}|`));
}

// ---- The tests --------------------------------------------------------------

describeWithTheEnvironment(
  "The extrapolation of the cost by the size of the state",
  () => {
    test("the fixed cost and the cost per entry of each phase, their intervals, the prediction intervals at the measured sizes and at the multiples of the largest, and the cost per entry of each half of the sizes equal an arithmetic of the test's own", () => {
      // The columns the script fits are columns of runs.csv, in the order
      // of the table.
      expect(
        runsColumns().filter((column) =>
          (PHASES as readonly string[]).includes(column),
        ),
      ).toEqual([...PHASES]);

      const { truth, fitted, rows } = checkedExtrapolation(
        "fit",
        DEFAULT_BEYOND,
      );

      // Seven groups with a fit; the two of fewer sizes have no row.
      expect(fitted).toHaveLength(7);
      expect(truth.refused).toHaveLength(2);
      // The seven shapes of the first experiment: four sizes and the three
      // multiples, eleven phases, on each ledger. A phase comes first, then
      // its sizes.
      expect(rowsOf(rows, FIRST.group)).toHaveLength(11 * 7);
      const markings = [
        ...[1, 10, 100, 1_000].map(
          (entries) => [String(entries), "false"] as const,
        ),
        ...[2_000, 5_000, 10_000].map(
          (entries) => [String(entries), "true"] as const,
        ),
      ];
      expect(
        rowsOf(rows, FIRST.group).map((row) => [row.entries, row.beyond]),
      ).toEqual(PHASES.flatMap(() => markings.map((marking) => [...marking])));
    });

    test("a group with fewer than three sizes gets no fit and the script says so, without failing the others", () => {
      const { truth, fitted, rows, run } = checkedExtrapolation(
        "refused",
        DEFAULT_BEYOND,
      );

      for (const key of truth.refused) {
        // No row, measured or beyond.
        expect(rows.some((row) => rowKey(row).startsWith(`${key}|`))).toBe(
          false,
        );
        const { group, cells } = truth.groups.get(key) as FittedGroup;
        const sizes = sizesOf(cells);
        expect(sizes).toHaveLength(2);
        expect(run.stdout).toContain(
          `${labelOf(group)} | no fit: 2 distinct sizes (${sizes.join(", ")}) and a fit needs 3\n`,
        );
      }
      // The others are all there.
      expect(rows).toHaveLength(
        fitted.reduce(
          (sum, { cells }) =>
            sum +
            PHASES.length * (sizesOf(cells).length + DEFAULT_BEYOND.length),
          0,
        ),
      );
    });

    test("the measured sizes are marked as measured and the multiples as beyond, under the multiples --beyond names; and no row beyond is written for a group whose fit was refused", () => {
      const { truth, rows } = checkedExtrapolation(
        "beyond",
        [3, 7],
        "--beyond",
        "3,7",
      );

      for (const row of rows) {
        const { cells } = truth.groups.get(
          rowKey(row).split("|").slice(0, 6).join("|"),
        ) as FittedGroup;
        const sizes = sizesOf(cells);
        const entries = Number(row.entries);
        const largest = sizes[sizes.length - 1] as number;
        if (sizes.includes(entries)) {
          expect([
            row.beyond,
            row.multiple,
            row.measuredMedianMs === "",
          ]).toEqual(["false", "", false]);
        } else {
          expect([3, 7]).toContain(entries / largest);
          expect([row.beyond, row.multiple, row.measuredMedianMs]).toEqual([
            "true",
            String(entries / largest),
            "",
          ]);
        }
      }
      for (const key of truth.refused) {
        expect(rows.some((row) => rowKey(row).startsWith(`${key}|`))).toBe(
          false,
        );
      }
    });

    test("the rows of a cell with a fault, with a conflict or with an abort are left out of the fit, and so are a warm-up and a run that aborted", () => {
      const { truth, rows } = checkedExtrapolation("traps", DEFAULT_BEYOND);

      // The fit of the first group rests on its seven honest cells and
      // their runs alone: the traps would make ten cells.
      const ofTheFirst = rowsOf(rows, FIRST.group);
      expect(
        new Set(
          ofTheFirst.map((row) => `${row.cells} cells, ${row.runs} runs`),
        ),
      ).toEqual(new Set([`7 cells, ${7 * FIRST.runs} runs`]));
      // And the traps would have moved the line, had the fit taken them in.
      const { cells } = truth.groups.get(keyOf(FIRST.group)) as FittedGroup;
      const total = PHASES.indexOf("totalMs");
      const honest = cells.map(
        (cell): Point => [
          cell.entries,
          medianOf(cell.latencies[total] as number[]),
        ],
      );
      const withTheTraps = TRAPS.slice(0, 3).map((trap, at): Point => {
        const variables = {
          ...variablesOf(FIRST.group, trap.shape, FIRST.runs),
          ...trap.overrides,
        };
        return [scopeEntriesOf(variables), ABSURD + at];
      });
      expect(
        Math.abs(fitted([...honest, ...withTheTraps]).perEntry),
      ).toBeGreaterThan(10 * Math.abs(fitted(honest).perEntry));
      // The last two traps are under the name of the first honest cell.
      const first = cells[0] as HonestCell;
      expect(
        medianOf([
          ...(first.latencies[total] as number[]),
          ABSURD + 3,
          ABSURD + 4,
        ]),
      ).not.toBe(medianOf(first.latencies[total] as number[]));
    });

    test("without runs.csv the script exits with 2, names the file, writes the usage and writes nothing", () => {
      const reportDir = scratchDirectory("no-table");
      mkdirSync(path.join(reportDir, CSV_DIRECTORY_NAME));

      const run = extrapolate(["--report-dir", reportDir]);

      expect([run.status, run.stdout]).toEqual([2, ""]);
      expect(run.stderr).toBe(
        `extrapolate.py: no ${path.join(reportDir, CSV_DIRECTORY_NAME, RUNS_TABLE)}; run \`yarn eval:post-process\` first\n${USAGE}\n`,
      );
      expect(existsSync(extrapolationTable(reportDir))).toBe(false);
      // A directory that is not there at all is said the same way.
      const nowhere = extrapolate([
        "--report-dir",
        path.join(reportDir, "nowhere"),
      ]);
      expect([nowhere.status, nowhere.stdout]).toEqual([2, ""]);
      expect(nowhere.stderr).toBe(
        `extrapolate.py: no ${path.join(reportDir, "nowhere", CSV_DIRECTORY_NAME, RUNS_TABLE)}; run \`yarn eval:post-process\` first\n${USAGE}\n`,
      );
    });

    test("a runs.csv of its header alone gives a table of its header alone, and the exit code 0", () => {
      const reportDir = scratchDirectory("header-alone");
      const csvDirectory = path.join(reportDir, CSV_DIRECTORY_NAME);
      mkdirSync(csvDirectory);
      const runs = new CsvTable(
        path.join(csvDirectory, RUNS_TABLE),
        runsColumns(),
      );
      runs.close();

      const run = extrapolate(["--report-dir", reportDir]);

      expect([run.status, run.stderr]).toEqual([0, ""]);
      expect(readFileSync(extrapolationTable(reportDir), "utf8")).toBe(
        `${HEADER.join(",")}\n`,
      );
      expect(run.stdout).toBe(
        `no group has three sizes: the table holds its header alone\nThe extrapolation is in ${extrapolationTable(reportDir)}.\n`,
      );
    });

    const refused: readonly [
      string,
      (reportDir: string) => readonly string[],
    ][] = [
      ["nothing", () => []],
      ["a directory without its value", () => ["--report-dir"]],
      ["an unknown argument", (dir) => ["--report-dir", dir, "--unknown", "x"]],
      ["no directory", () => ["--beyond", "2,5,10"]],
      [
        "a directory after the option of another",
        () => ["--report-dir", "--beyond", "2"],
      ],
      [
        "the multiple one, which is the largest size itself",
        (dir) => ["--report-dir", dir, "--beyond", "1"],
      ],
      ["the multiple zero", (dir) => ["--report-dir", dir, "--beyond", "0"]],
      [
        "a multiple that is not whole",
        (dir) => ["--report-dir", dir, "--beyond", "2.5"],
      ],
      [
        "a multiple in words",
        (dir) => ["--report-dir", dir, "--beyond", "two,five"],
      ],
      [
        "a multiple named twice",
        (dir) => ["--report-dir", dir, "--beyond", "2,2"],
      ],
      [
        "an empty list of multiples",
        (dir) => ["--report-dir", dir, "--beyond", ""],
      ],
      ["a value outside any option", (dir) => ["--report-dir", dir, "2,5,10"]],
    ];
    test.each(refused)(
      "the script is refused with %s: the exit code 2 and the usage, nothing on stdout and no table",
      (_, argumentsOf) => {
        const reportDir = scratchDirectory("arguments");

        const run = extrapolate(argumentsOf(reportDir));

        expect([run.status, run.stdout]).toEqual([2, ""]);
        expect(run.stderr.startsWith(`${USAGE}\nextrapolate.py: error: `)).toBe(
          true,
        );
        expect(existsSync(extrapolationTable(reportDir))).toBe(false);
      },
    );
  },
);
