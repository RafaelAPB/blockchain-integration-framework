/*
 * The tables of the evaluation campaign: the entry point render-tables.py
 * over a small set of the CSV tables of the package, written under a
 * temporary directory with the columns of the package; the six tables as
 * LaTeX and as markdown, and their index; the tables skipped for want of
 * data; the arguments refused; and one compile of the tables with pdflatex
 * in a paper of IEEE. Nothing reaches the network.
 */

import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";

import { PACKAGE_ROOT, commandOnPath } from "../utils/eval-environment";
import {
  CALLS_COLUMNS,
  CALLS_TABLE,
  CELLS_COLUMNS,
  CELLS_TABLE,
  CSV_DIRECTORY_NAME,
  EXIT_COLUMNS,
  EXIT_TABLE,
  RUNS_TABLE,
  csvRow,
  runsColumns,
  usdOf,
} from "../utils/eval-csv";

/** The entry point of the tables, as the scripts of the package name it. */
const ENTRY = "scripts/eval/render-tables.py";

/** The tables, in the order of the paper. */
const TABLES = [
  "blocks",
  "post-conditions",
  "exit",
  "gas",
  "committee",
  "extrapolation",
] as const;

type TableName = (typeof TABLES)[number];

/** The file of the extrapolation, which extrapolate.py writes among the other tables. */
const EXTRAPOLATION_TABLE = "extrapolation.csv";

/** The columns of extrapolation.csv, as extrapolate.py writes them: a group of cells and a phase, then the fit of the phase over the cells of the group. */
const EXTRAPOLATION_COLUMNS = [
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

/** The first line of a file of LaTeX: where it is from, and a comment alone. */
const WRITTEN_BY =
  "% Written by scripts/eval/render-tables.py: change the script, not this file.";

/** How the script says it is called, as it does when an argument is refused. */
const USAGE =
  "usage: render-tables.py --report-dir <dir> " +
  "[--out-dir <dir>] [--formats latex,markdown]";

/** The reason of an abort of the synthetic campaign, with a character of each kind that LaTeX reads as its own: an ampersand, a percent, a hash and an underscore. */
const PLAN_REFUSED = "staging-refused:proof-invalid & plan 100% off #1_under";

/** The Python of the tables: the interpreter that the script `eval:plots` of the package names, relative to the package (README, "The environment of Python", says how it is made). */
const PLOT_PYTHON = path.resolve(
  PACKAGE_ROOT,
  (/^\S+/.exec(
    (
      JSON.parse(
        readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
      ) as {
        scripts: Record<string, string>;
      }
    ).scripts["eval:plots"] ?? "",
  ) ?? [])[0] ?? "",
);

/** Where the distribution of LaTeX of the Mac holds pdflatex. */
const TEX_BIN = "/Library/TeX/texbin";

/** pdflatex: at the path of the distribution of the Mac, and else the first that the PATH holds; null when none is there. */
const PDFLATEX = existsSync(path.join(TEX_BIN, "pdflatex"))
  ? path.join(TEX_BIN, "pdflatex")
  : commandOnPath("pdflatex", process.env.PATH ?? "");

if (existsSync(PLOT_PYTHON) && PDFLATEX === null) {
  console.log(
    `The compile of the tables is skipped: no pdflatex under ${TEX_BIN} or on the PATH.`,
  );
}

const describeWithTheEnvironment = existsSync(PLOT_PYTHON)
  ? describe
  : describe.skip;

/** The test of the compile of the tables: skipped when pdflatex is not there, with its reason said above. */
const compile = PDFLATEX === null ? test.skip : test;

/** A row of a table of CSV, by the name of its column. */
type Row = Record<string, unknown>;

/** What a script printed and how it ended. */
interface ScriptRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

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
    path.join(tmpdir(), `ares-eval-tables-${label}-`),
  );
  scratch.push(directory);
  return directory;
}

/** Runs the entry point of the tables with the Python of the package, from the directory of the package. */
function render(args: readonly string[]): ScriptRun {
  const run = spawnSync(PLOT_PYTHON, [ENTRY, ...args], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    // The PATH alone to the Python: nothing of the shell reaches it.
    env: { PATH: process.env.PATH ?? "" },
  });
  if (run.error !== undefined) {
    throw run.error;
  }
  return { status: run.status ?? -1, stdout: run.stdout, stderr: run.stderr };
}

/** Writes a table of CSV: its header, which is that of the package, and its rows; a row holds nothing where a column is empty in it. */
function writeTable(
  file: string,
  columns: readonly string[],
  rows: readonly Row[],
): void {
  writeFileSync(
    file,
    [
      csvRow(columns),
      ...rows.map((row) => csvRow(columns.map((column) => row[column] ?? ""))),
    ].join(""),
  );
}

/** What the entry point wrote under tables/ in a directory of the output. */
function written(out: string, name: string): string {
  return readFileSync(path.join(out, "tables", name), "utf8");
}

/** The files under tables/ in a directory of the output, in the order of their names. */
function filesOf(out: string): string[] {
  return readdirSync(path.join(out, "tables")).sort();
}

/** The line that says how the columns of a pipe table are set: a colon, dashes and a colon in each of its cells. */
const RULE = /^\| [:\-| ]+ \|$/;

/** The rows of the pipe tables of a file of markdown, in their order: the line under the head of a table, which says how its columns are set, is left out, as are the caption, the titles of the blocks and the notes. */
function pipeRows(markdown: string): string[] {
  const lines = markdown.split("\n");
  // The rule of a pipe table stands under the head of its block, and the
  // line before the head is neither a row nor a head.
  return lines.filter(
    (line, index) =>
      line.startsWith("| ") &&
      !(RULE.test(line) && !(lines[index - 2] ?? "").startsWith("| ")),
  );
}

/** How many times a character stands in a text with no backslash before it: where LaTeX reads it as its own. */
function bare(text: string, character: string): number {
  return [...text].filter(
    (sign, index) => sign === character && text[index - 1] !== "\\",
  ).length;
}

/** The file of a table of LaTeX with the rows that a block sets under a name (those of a block that has a column that wraps) standing where LaTeX sets them: every tabular of the file then holds its own rows. */
function expanded(tex: string): string {
  const bodies = [...tex.matchAll(/\\def\\aresrows\{([\s\S]*?)\n\}/g)].map(
    (match) => match[1] ?? "",
  );
  let used = 0;
  return tex
    .replace(/\\def\\aresrows\{[\s\S]*?\n\}/g, "")
    .replace(/\\aresrows\n/g, () => `${bodies[used++] ?? ""}\n`);
}

/** The columns of a tabular, by its preamble: the letters that say how each is set. */
function columnsIn(preamble: string): number {
  return [...preamble].filter((letter) => "lcr".includes(letter)).length;
}

/** A tabular of a file of LaTeX, between the rules of booktabs: the preamble that says how its columns are set, and its lines. */
interface Tabular {
  readonly preamble: string;
  readonly lines: readonly string[];
}

/** The tabulars of a file of LaTeX, in their order. */
function tabularsOf(tex: string): Tabular[] {
  return [
    ...tex.matchAll(
      /\\begin\{tabular\}(@\{\}(?:[lcr]|p\{\\dimen0\})+@\{\})\n([\s\S]*?)\\end\{tabular\}/g,
    ),
  ].map((match) => ({
    preamble: match[1] ?? "",
    lines: (match[2] ?? "").replace(/\n$/, "").split("\n"),
  }));
}

/** How many columns each tabular of a table holds, in their order. */
const COLUMNS: Readonly<Record<TableName, readonly number[]>> = {
  blocks: [11],
  "post-conditions": [6, 6],
  exit: [6, 9],
  gas: [11, 11],
  committee: [3],
  extrapolation: [6, 6],
};

/** The tables that stand over the whole width of the text, in a `table*`; the others stand in one column of the page. */
const WIDE: Readonly<Record<TableName, boolean>> = {
  blocks: true,
  "post-conditions": false,
  exit: true,
  gas: true,
  committee: false,
  extrapolation: true,
};

/** Checks a file of a table of LaTeX as the six must be: a comment alone on its first line; the float that opens on the second, over the whole width of the text or in one column as the table stands; a caption, a label, and the rules of booktabs around the head and the rows of each tabular; one cell per column in a row; and no character that breaks a cell outside the comment, where LaTeX reads an ampersand, a percent, a hash or an underscore as its own. */
function assertWellSet(out: string, name: TableName): void {
  const tex = expanded(written(out, `${name}.tex`));
  const lines = tex.split("\n");
  const wide = WIDE[name];
  // A float that opened on the line of the comment would be read as part of
  // the comment, and its caption would stand outside a float.
  expect(lines.slice(0, 5)).toEqual([
    WRITTEN_BY,
    wide ? "\\begin{table*}[tp]" : "\\begin{table}[tbp]",
    "\\centering",
    expect.stringMatching(/^\\caption\{.+\}$/),
    `\\label{tab:ares-${name}}`,
  ]);
  expect(tex.trimEnd().endsWith(wide ? "\\end{table*}" : "\\end{table}")).toBe(
    true,
  );
  const tabulars = tabularsOf(tex);
  const expected = COLUMNS[name];
  expect(tabulars.map((tabular) => columnsIn(tabular.preamble))).toEqual(
    tabulars.map(
      (_, position) => expected[Math.min(position, expected.length - 1)],
    ),
  );
  for (const { preamble, lines: body } of tabulars) {
    const [top, head, below, ...rows] = body;
    expect([top, below, rows.at(-1)]).toEqual([
      "\\toprule",
      "\\midrule",
      "\\bottomrule",
    ]);
    for (const line of [head ?? "", ...rows.slice(0, -1)]) {
      expect([bare(line, "&"), line.endsWith(" \\\\")]).toEqual([
        columnsIn(preamble) - 1,
        true,
      ]);
    }
  }
  // The names of the paper stand in mathematics, where LaTeX reads an
  // underscore as its own: every line opens and closes it as many times.
  for (const line of lines.slice(1)) {
    expect({ file: name, line, signs: bare(line, "$") % 2 }).toEqual({
      file: name,
      line,
      signs: 0,
    });
  }
  const prose = lines
    .slice(1)
    .join("\n")
    .replace(/\\begin\{tabular\}[\s\S]*?\\end\{tabular\}/g, "")
    .replace(/\$[^$]*\$/g, "");
  for (const character of ["&", "%", "#", "_"]) {
    expect({ file: name, character, bare: bare(prose, character) }).toEqual({
      file: name,
      character,
      bare: 0,
    });
  }
}

/** A text as the pattern of its characters alone: what a regular expression would read otherwise stands for itself. */
function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The line of a table in the index of the tables: its files, what it holds, its cells and its runs, and what it lacks; what it holds is any text. */
function indexLine(
  name: TableName,
  files: string,
  cells: string,
  runs: string,
  lacks = "",
): RegExp {
  return new RegExp(
    `^\\| \`${literal(name)}\` \\| ${literal(files)} \\| [^|]+ \\| ${cells} \\| ${runs} \\| ${literal(lacks)} \\|$`,
    "m",
  );
}

/** How the index names the two files of a table that was written as LaTeX and as markdown. */
function bothFiles(name: TableName): string {
  return `[${name}.tex](${name}.tex), [${name}.md](${name}.md)`;
}

/** A program of Python, run by one test: three tables built wrong, each handed to the check and to the two writers, which must refuse it. */
const REFUSALS = `
import sys
sys.path.insert(0, "scripts/eval")
from aresfig import latex, markdown, tables
column = tables.Column("Latency", "ms")
wrong = {
    "row": [[tables.Interval(1.0, 0.0, 2.0, "ms"), tables.Text("one cell more")]],
    "unit": [[tables.Figure(1.0, "s")]],
    "mark": [[tables.Text("packed", tables.DAGGER)]],
    "figure": [[tables.Figure(1.0, "ms")]],
    "wrap": [[tables.Text("short"), tables.Text("short")]],
}
for name, rows in wrong.items():
    columns = (column,) if name != "wrap" else (tables.Column("A", wrap=True), tables.Column("B", wrap=True))
    if name == "figure":
        columns = (tables.Column("Latency", "ms", wrap=True),)
    table = tables.Table("t", "A table.", (tables.Part("", columns, rows),), (), 1, 1)
    for setter in (tables.check, latex.latex, markdown.markdown):
        try:
            setter(table)
        except ValueError:
            pass
        else:
            sys.exit(f"{name} was set by {setter.__name__}")
    print(name)
`;

/** The 0.975 quantile of Student's t with one degree of freedom, in the closed form its law has: the tangent of 85.5 degrees. */
const T975_OF_ONE = Math.tan(Math.PI * 0.475);

/** A line through three points by ordinary least squares, with the 95 percent intervals of Student's t for its intercept and its slope: the fit the table of the committee makes, written here again, so that what it holds is checked against another arithmetic. The points are (size, latency). */
function fitted(points: readonly (readonly [number, number])[]): {
  readonly fixed: number;
  readonly perMember: number;
  readonly fixedInterval: readonly [number, number];
  readonly perMemberInterval: readonly [number, number];
} {
  const count = points.length;
  const meanSize = points.reduce((sum, [size]) => sum + size, 0) / count;
  const meanLatency = points.reduce((sum, [, ms]) => sum + ms, 0) / count;
  const squares = points.reduce(
    (sum, [size]) => sum + (size - meanSize) ** 2,
    0,
  );
  const perMember =
    points.reduce(
      (sum, [size, ms]) => sum + (size - meanSize) * (ms - meanLatency),
      0,
    ) / squares;
  const fixed = meanLatency - perMember * meanSize;
  const variance =
    points.reduce(
      (sum, [size, ms]) => sum + (ms - (fixed + perMember * size)) ** 2,
      0,
    ) /
    (count - 2);
  const halfPerMember = T975_OF_ONE * Math.sqrt(variance / squares);
  const halfFixed =
    T975_OF_ONE * Math.sqrt(variance * (1 / count + meanSize ** 2 / squares));
  return {
    fixed,
    perMember,
    fixedInterval: [fixed - halfFixed, fixed + halfFixed],
    perMemberInterval: [perMember - halfPerMember, perMember + halfPerMember],
  };
}

/** The three figures of a cell with the interval of its value: the value, the low and the high. */
function figuresOf(
  cell: string | undefined,
): readonly [number, number, number] {
  const [value, low, high] = (cell ?? "")
    .trim()
    .replace(/[[\]]/g, "")
    .split(/[,\s]+/)
    .map(Number);
  return [value ?? NaN, low ?? NaN, high ?? NaN];
}

/** A figure of a table is a number as the table shows it: within half a unit of the last digit it shows of the number it holds. */
function shown(figure: number, held: number): void {
  const decimals = (String(figure).split(".")[1] ?? "").length;
  expect(Math.abs(figure - held)).toBeLessThan(0.5 * 10 ** -decimals);
}

// ---- The synthetic campaign -------------------------------------------------

/** The variables that say which cell a run is of, in the words of runs.csv. */
interface Cell {
  readonly cell: string;
  readonly asset: "oracle" | "token";
  readonly keys: number;
  readonly contracts: number;
  /** Empty for a cell of the oracle. */
  readonly holdersPerContract: number | null;
  readonly committeeSize: number;
  readonly quorumSize: number;
  /** The level of the cell: the granularity of the migration. */
  readonly level: string;
  readonly ledger: "simulated" | "node";
}

/** A cell of the oracle, of a thousand records and one contract, over a committee of four whose quorum is three. */
const PACKED: Cell = {
  cell: "besu-to-fabric-K1000-C1-N4-Q3",
  asset: "oracle",
  keys: 1000,
  contracts: 1,
  holdersPerContract: null,
  committeeSize: 4,
  quorumSize: 3,
  level: "packed",
  ledger: "simulated",
};

/** A cell of five runs alone: under six, no interval of the median reaches 95 percent. */
const DIGEST: Cell = {
  cell: "besu-to-fabric-token-H100-K0-C10-N4-Q3-digest",
  asset: "token",
  keys: 0,
  contracts: 10,
  holdersPerContract: 100,
  committeeSize: 4,
  quorumSize: 3,
  level: "digest",
  ledger: "simulated",
};

/** A cell under a fault of the catalogue, with a bounded wait, whose runs abort. */
const FAULT: Cell = {
  cell: "besu-to-fabric-K1000-C1-N4-Q3-fabricated-value-F1-wait-5s",
  asset: "oracle",
  keys: 1000,
  contracts: 1,
  holdersPerContract: null,
  committeeSize: 4,
  quorumSize: 3,
  level: "packed",
  ledger: "simulated",
};

/** A cell at packed digest on the local node, where the users claim their records after the run. */
const CLAIMS: Cell = {
  cell: "besu-to-fabric-K1000-C1-N4-Q3-packed-digest-node",
  asset: "oracle",
  keys: 1000,
  contracts: 1,
  holdersPerContract: null,
  committeeSize: 4,
  quorumSize: 3,
  level: "packed-digest",
  ledger: "node",
};

/** A cell of the token, at the full level, on the local node, over the smallest committee. */
const FULL: Cell = {
  cell: "besu-to-fabric-token-H10-K0-C1-N1-Q1-node",
  asset: "token",
  keys: 0,
  contracts: 1,
  holdersPerContract: 10,
  committeeSize: 1,
  quorumSize: 1,
  level: "full",
  ledger: "node",
};

/** The size and the quorum of the three committees of the second experiment. */
const COMMITTEES = [
  [1, 1],
  [3, 2],
  [4, 3],
] as const;

/** Three cells of the token that differ by the size of their committee alone: with one, three and four members. */
const COMMITTEE: readonly Cell[] = COMMITTEES.map(
  ([committeeSize, quorumSize]) => ({
    cell: `besu-to-fabric-token-H100-K0-C10-N${committeeSize}-Q${quorumSize}`,
    asset: "token",
    keys: 0,
    contracts: 10,
    holdersPerContract: 100,
    committeeSize,
    quorumSize,
    level: "packed",
    ledger: "simulated",
  }),
);

/** The cells on the local node, which alone meters gas. */
const NODE: readonly string[] = [CLAIMS.cell, FULL.cell];

/** The names of the cells of the three committees. */
const COMMITTEE_NAMES: readonly string[] = COMMITTEE.map((cell) => cell.cell);

/** The entries of a cell, as scopeEntriesOf counts them (experiments.ts): the records of the oracle, and the holders of each contract for the token. */
function entriesOf(cell: Cell): number {
  return cell.asset === "oracle"
    ? cell.keys
    : cell.contracts * (cell.holdersPerContract ?? 0);
}

/** A run of the synthetic campaign over the columns of runs.csv: a measured run of its cell that committed, without a fault; what is given overrides it. */
function runOf(cell: Cell, index: number, variables: Row = {}): Row {
  return {
    cell: cell.cell,
    run: `${cell.cell}/run-${index}`,
    runIndex: index,
    status: "committed",
    direction: "besu-to-fabric",
    asset: cell.asset,
    keys: cell.keys,
    contracts: cell.contracts,
    holdersPerContract: cell.holdersPerContract,
    committeeSize: cell.committeeSize,
    quorumSize: cell.quorumSize,
    migrationGranularity: cell.level,
    runs: 1,
    warmups: 0,
    seed: 1,
    conflicts: 0,
    ledger: cell.ledger,
    keyCount: entriesOf(cell),
    totalMs: 100,
    ...variables,
  };
}

/** The measured runs of a cell, one for each latency of its run end to end; what is given holds in each of them. */
function runsOf(
  cell: Cell,
  latencies: readonly number[],
  variables: Row = {},
): Row[] {
  return latencies.map((totalMs, index) =>
    runOf(cell, index, { totalMs, runs: latencies.length, ...variables }),
  );
}

/** The cost in USD beside a gas, as the table of the package writes it: the column of the gas with Usd at its end. */
function costBeside(column: string, gas: unknown): Row {
  return typeof gas === "number" ? { [`${column}Usd`]: usdOf(gas) } : {};
}

/** The gas of a run on the local node, with what each total of it costs in USD. */
function gasOf(gas: Row): Row {
  return {
    ...gas,
    ...costBeside("targetGasTotal", gas["targetGasTotal"]),
    ...costBeside("claimGasTotal", gas["claimGasTotal"]),
  };
}

/** The line of a cell in cells.csv: its runs, how many of them committed and aborted, and how many hold the post-conditions of their level. */
function lineOfCell(
  cell: Cell,
  runs: number,
  committed: number,
  aborted: number,
  holding: number,
  fault = "",
): Row {
  return {
    cell: cell.cell,
    ledger: cell.ledger,
    level: cell.level,
    entries: entriesOf(cell),
    committeeSize: cell.committeeSize,
    quorumSize: cell.quorumSize,
    fault,
    runs,
    committedRuns: committed,
    abortedRuns: aborted,
    postConditionsHoldRuns: holding,
    postConditionsShare: holding / runs,
    guardrail: "checked",
  };
}

/** The line of a cell in exit.csv: twenty runs that aborted, as the catalogue prescribes, which all showed the fault in half a second and left the escrow cleanly; what is given overrides it. */
function exitOf(cell: string, variables: Row): Row {
  return {
    cell,
    ledger: "simulated",
    fault: "",
    faultyMembers: 1,
    waitSeconds: "",
    committeeSize: 4,
    quorumSize: 3,
    level: "packed",
    entries: 1000,
    detection: "",
    prescribed: "aborted",
    runs: 20,
    committedRuns: 0,
    abortedRuns: 20,
    abortReason: "budget-exhausted",
    outcomeAsPrescribedRuns: 20,
    detectedRuns: 20,
    detectionMsMedian: 500,
    detectionMsLow: 480,
    detectionMsHigh: 530,
    detectionMsP95: 540,
    exitMsMedian: 5000,
    exitMsLow: 4900,
    exitMsHigh: 5100,
    exitMsP95: 5250,
    runMsMedian: "",
    runMsLow: "",
    runMsHigh: "",
    faultFreeMsMedian: "",
    faultFreeMsLow: "",
    faultFreeMsHigh: "",
    overheadMs: "",
    txBeforeOutcomeMedian: 1009,
    gasBeforeOutcomeMedian: "",
    faultyMemberTxMedian: 1,
    faultyMemberGasMedian: "",
    writtenBytesBeforeOutcomeMedian: 864792,
    cleanExitRuns: 20,
    blame: "nobody",
    blameAsPrescribedRuns: 20,
    blamedMembers: "nobody (20)",
    blamedMembersMedian: 0,
    ...variables,
  };
}

/** What the table of the extrapolation reads of the note of extrapolation.csv. */
const HALF_NOTE =
  "The sizes measured do not reach the term that grows with the square of the records.";

/** The line of a phase in extrapolation.csv, for a group of seven cells of the oracle at the packed level over a committee of four: its fit is empty where none is given. */
function fitOf(variables: Row): Row {
  return {
    ledger: "simulated",
    asset: "oracle",
    level: "packed",
    direction: "besu-to-fabric",
    committeeSize: 4,
    quorumSize: 3,
    phase: "totalMs",
    entries: 100,
    beyond: "false",
    multiple: "",
    measuredMedianMs: "",
    predictedMs: "",
    interval: "prediction",
    predictionLowMs: "",
    predictionHighMs: "",
    fixedCostMs: "",
    costPerEntryMs: "",
    fixedCostLowMs: "",
    fixedCostHighMs: "",
    costPerEntryLowMs: "",
    costPerEntryHighMs: "",
    degreesOfFreedom: 5,
    residualStandardErrorMs: "",
    rSquared: "",
    cells: 7,
    runs: 140,
    smallerHalfEntries: "",
    costPerEntrySmallerHalfMs: "",
    costPerEntrySmallerHalfLowMs: "",
    costPerEntrySmallerHalfHighMs: "",
    largerHalfEntries: "",
    costPerEntryLargerHalfMs: "",
    costPerEntryLargerHalfLowMs: "",
    costPerEntryLargerHalfHighMs: "",
    note: HALF_NOTE,
    ...variables,
  };
}

/** The tables of CSV of the synthetic campaign. */
interface Campaign {
  readonly runs: readonly Row[];
  readonly cells: readonly Row[];
  readonly exits: readonly Row[];
  readonly extrapolations: readonly Row[];
}

/** The synthetic campaign, small and with a case of each kind in it: a cell of twenty runs and two warm-ups, one of five runs, one under a fault, two on the local node of which one leaves claims to the users, three that differ by the size of their committee alone, four lines of exit and three of extrapolation; `extraCells` adds as many cells of one run, for a table longer than a float holds. */
function campaign(extraCells = 0): Campaign {
  const more: readonly Cell[] = Array.from(
    { length: extraCells },
    (_, index) => ({
      cell: `besu-to-fabric-K1-C1-N1-Q1-${index}`,
      asset: "oracle",
      keys: 1,
      contracts: 1,
      holdersPerContract: null,
      committeeSize: 1,
      quorumSize: 1,
      level: "packed",
      ledger: "simulated",
    }),
  );
  return {
    runs: [
      // From 1 ms to 20 ms: the median is 10.5 ms, and the interval of order
      // statistics runs from the 6th to the 15th of the sorted runs.
      ...runsOf(
        PACKED,
        Array.from({ length: 20 }, (_, index) => index + 1),
        {
          runs: 20,
          warmups: 2,
        },
      ),
      // The warm-ups, named as the reporter names them, are left out.
      ...[0, 1].map((index) =>
        runOf(PACKED, index, {
          run: `${PACKED.cell}/warmup-${index}`,
          runs: 20,
          warmups: 2,
          totalMs: 999,
        }),
      ),
      ...runsOf(DIGEST, [10, 20, 30, 40, 50]),
      ...runsOf(
        FAULT,
        Array.from({ length: 20 }, () => 100),
        {
          status: "aborted",
          fault: "fabricated-value",
          faultyMembers: 1,
          waitSeconds: 5,
        },
      ),
      ...runsOf(CLAIMS, [50, 50, 50, 50], {
        claimCount: 1000,
        ...gasOf({
          gasPrepare: 100000,
          gasStageBatch: 60000,
          gasClaim: 1000,
          claimGasTotal: 3000,
          gasApprove: 8000,
          gasCommit: 12000,
          targetGasTotal: 181000,
        }),
      }),
      ...runsOf(
        FULL,
        [7, 7, 7],
        gasOf({
          gasPrepare: 2000,
          gasStage: 3500,
          gasApprove: 4000,
          gasCommit: 5500,
          targetGasTotal: 20000,
        }),
      ),
      // A committee of one, three and four members takes 10, 20 and 30 ms.
      ...COMMITTEE.flatMap((cell, index) =>
        runsOf(
          cell,
          Array.from({ length: 3 }, () => 10 * (index + 1)),
          {
            agreeMs: 10 * (index + 1),
            endorseCStarMs: 10 * (index + 1),
            endorseDStarMs: 10 * (index + 1),
          },
        ),
      ),
      ...more.flatMap((cell) => runsOf(cell, [1])),
    ],
    cells: [
      ...COMMITTEE.map((cell) => lineOfCell(cell, 3, 3, 0, 3)),
      lineOfCell(DIGEST, 5, 5, 0, 5),
      lineOfCell(PACKED, 20, 20, 0, 20),
      lineOfCell(FAULT, 20, 0, 20, 0, "fabricated-value"),
      lineOfCell(FULL, 3, 3, 0, 2),
      lineOfCell(CLAIMS, 4, 4, 0, 3),
      ...more.map((cell) => lineOfCell(cell, 1, 1, 0, 1)),
    ],
    exits: [
      // The fault that the catalogue says commits: the members at fault are the deviators, and the verifier names one of them.
      exitOf(FAULT.cell, {
        fault: "fabricated-value",
        waitSeconds: 5,
        detection: "view-rejected",
        prescribed: "committed",
        committedRuns: 20,
        abortedRuns: 0,
        abortReason: "",
        detectionMsMedian: 500.13,
        detectionMsLow: 480.5,
        detectionMsHigh: 530.25,
        exitMsMedian: 5125.5,
        exitMsLow: 5100,
        exitMsHigh: 5200,
        faultyMemberTxMedian: 2,
        blame: "deviators",
        blamedMembers: "M4 (20)",
        blamedMembersMedian: 1,
      }),
      // The reason of the abort holds a character of each kind that a text escapes.
      exitOf(`${PACKED.cell}-off-plan-staging-F1`, {
        fault: "off-plan-staging",
        detection: "escrow-refused",
        abortReason: `${PLAN_REFUSED}, on time | in full`,
        detectionMsMedian: 0.27,
        detectionMsLow: 0.25,
        detectionMsHigh: 0.31,
        exitMsMedian: 86.82,
        exitMsLow: 83.99,
        exitMsHigh: 89.08,
        txBeforeOutcomeMedian: 481,
        writtenBytesBeforeOutcomeMedian: 412686,
      }),
      // The runs divided, and no run showed the fault or reached an outcome of it.
      exitOf(`${PACKED.cell}-silent-approve-F1-wait-5s`, {
        fault: "silent-approve",
        waitSeconds: 5,
        committeeSize: 7,
        quorumSize: 5,
        detection: "ledger-silent",
        committedRuns: 12,
        abortedRuns: 8,
        outcomeAsPrescribedRuns: 12,
        detectedRuns: 0,
        detectionMsMedian: "",
        detectionMsLow: "",
        detectionMsHigh: "",
        exitMsMedian: "",
        exitMsLow: "",
        exitMsHigh: "",
        txBeforeOutcomeMedian: 1007,
        writtenBytesBeforeOutcomeMedian: 864658,
        blamedMembers: "M2;M3;M4;M5;M6;M7 (11) | M1 (9)",
      }),
      // On the local node, where the ledger meters the gas: six runs alone.
      exitOf(`${PACKED.cell}-unsigned-view-F2-node`, {
        ledger: "node",
        fault: "unsigned-view",
        faultyMembers: 2,
        detection: "view-rejected",
        runs: 6,
        abortedRuns: 6,
        abortReason: "absent-members",
        outcomeAsPrescribedRuns: 6,
        detectedRuns: 6,
        detectionMsMedian: 4.5,
        detectionMsLow: 1.5,
        detectionMsHigh: 9.5,
        exitMsMedian: 100.25,
        exitMsLow: 90.75,
        exitMsHigh: 111.25,
        txBeforeOutcomeMedian: 0,
        gasBeforeOutcomeMedian: 54000,
        faultyMemberTxMedian: 0,
        writtenBytesBeforeOutcomeMedian: 0,
        cleanExitRuns: 6,
        blameAsPrescribedRuns: 6,
        blamedMembers: "nobody (6)",
      }),
    ],
    extrapolations: [
      // A group of four sizes, from 1 to 1,000 records: it has halves.
      fitOf({ phase: "agreeMs", entries: 1, costPerEntryMs: 0.001 }),
      fitOf({ phase: "endorseDStarMs", entries: 10, costPerEntryMs: 0.002 }),
      fitOf({
        phase: "stageMs",
        entries: 10,
        costPerEntryMs: 0.001234,
        costPerEntryLowMs: 0.001,
        costPerEntryHighMs: 0.0015,
        smallerHalfEntries: "10-100",
        costPerEntrySmallerHalfMs: 0.002,
        costPerEntrySmallerHalfLowMs: 0.0015,
        costPerEntrySmallerHalfHighMs: 0.0025,
        largerHalfEntries: "1000-10000",
        costPerEntryLargerHalfMs: 0.0005,
        costPerEntryLargerHalfLowMs: -0.0005,
        costPerEntryLargerHalfHighMs: 0.0015,
      }),
      // The phase at a second size: the table keeps its first row.
      fitOf({ phase: "stageMs", entries: 100, costPerEntryMs: 0.0012 }),
      fitOf({ phase: "totalMs", entries: 1000, costPerEntryMs: 0.000333 }),
      // A size beyond the measured ones: its fit is that of the rows at the
      // measured sizes, and it is no row of the table.
      fitOf({
        phase: "agreeMs",
        entries: 1000,
        beyond: "true",
        multiple: "10",
        costPerEntryMs: 0.001,
      }),
      // A group of the local node with three sizes: it has no halves.
      fitOf({
        ledger: "node",
        asset: "token",
        phase: "agreeMs",
        entries: 1,
        cells: 4,
        runs: 80,
        costPerEntryMs: 0.004,
      }),
      fitOf({
        ledger: "node",
        asset: "token",
        phase: "agreeMs",
        entries: 10,
        cells: 4,
        runs: 80,
      }),
      fitOf({
        ledger: "node",
        asset: "token",
        phase: "agreeMs",
        entries: 100,
        cells: 4,
        runs: 80,
      }),
    ],
  };
}

/** What a campaign holds, where a table may be left out. */
interface Tables {
  readonly runs?: readonly Row[];
  readonly cells?: readonly Row[];
  readonly exits?: readonly Row[];
  readonly extrapolations?: readonly Row[];
}

/** Writes a campaign under the header of each of its tables, as post-process.ts lays them out: under csv/ in the directory of the reports; the extrapolation at the root of the directory when `atRoot` is set, where the contract of the campaign has it as well. */
function writeCampaign(report: string, tables: Tables, atRoot = false): string {
  const csv = path.join(report, CSV_DIRECTORY_NAME);
  mkdirSync(csv, { recursive: true });
  if (tables.runs !== undefined) {
    writeTable(path.join(csv, RUNS_TABLE), runsColumns(), tables.runs);
  }
  if (tables.cells !== undefined) {
    writeTable(path.join(csv, CELLS_TABLE), CELLS_COLUMNS, tables.cells);
  }
  if (tables.exits !== undefined) {
    writeTable(path.join(csv, EXIT_TABLE), EXIT_COLUMNS, tables.exits);
  }
  if (tables.extrapolations !== undefined) {
    writeTable(
      path.join(atRoot ? report : csv, EXTRAPOLATION_TABLE),
      EXTRAPOLATION_COLUMNS,
      tables.extrapolations,
    );
  }
  return csv;
}

describeWithTheEnvironment("The tables of the campaign", () => {
  /** The root of what the tests share, removed after them all. */
  let root: string;
  /** The directory of the reports of the campaign, written once. */
  let report: string;
  /** Where the entry point wrote its tables over the campaign, once. */
  let out: string;
  let first: ScriptRun;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "ares-eval-tables-campaign-"));
    report = path.join(root, "report");
    writeCampaign(report, campaign());
    out = path.join(root, "out");
    first = render(["--report-dir", report, "--out-dir", out]);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Renders a campaign into a directory of its own, and says where it was written and what the entry point printed. */
  function rendered(tables: Tables): {
    readonly out: string;
    readonly run: ScriptRun;
  } {
    const directory = scratchDirectory("campaign");
    writeCampaign(directory, tables);
    const output = path.join(directory, "out");
    return {
      out: output,
      run: render(["--report-dir", directory, "--out-dir", output]),
    };
  }

  test("the entry point writes the six tables of the paper, as LaTeX and as markdown, with their index, and ends well", () => {
    expect([first.status, first.stderr]).toEqual([0, ""]);
    expect(filesOf(out)).toEqual(
      [
        "index.md",
        ...TABLES.flatMap((name) => [`${name}.md`, `${name}.tex`]),
      ].sort(),
    );
    expect(first.stdout).toBe(
      [
        "blocks: 8 blocks, 61 runs; tables/blocks.tex, tables/blocks.md",
        "post-conditions: 8 blocks, 61 runs; tables/post-conditions.tex, tables/post-conditions.md",
        "exit: 4 blocks, 66 runs; tables/exit.tex, tables/exit.md",
        "gas: 2 blocks, 7 runs; tables/gas.tex, tables/gas.md",
        "committee: 3 blocks, 9 runs; tables/committee.tex, tables/committee.md",
        "extrapolation: 11 blocks, 220 runs; tables/extrapolation.tex, tables/extrapolation.md",
        `The index of the tables is in ${path.join(out, "tables", "index.md")}.`,
        "",
      ].join("\n"),
    );

    // The index names the six in the order of the paper: what each holds,
    // from how many cells and runs, and nothing skipped.
    const lines = written(out, "index.md").split("\n");
    expect(lines.slice(0, 6)).toEqual([
      "# The tables of the campaign",
      "",
      `Read under \`${report}\`: runs.csv (63 runs of 8 blocks); cells.csv (8 blocks); exit.csv (4 blocks); extrapolation.csv (9 rows).`,
      "",
      "| Table | Written | Holds | Blocks | Runs | Skipped for want of data |",
      "| :--- | :--- | :--- | ---: | ---: | :--- |",
    ]);
    const cells = ["8", "8", "4", "2", "3", "11"];
    const runs = ["61", "61", "66", "7", "9", "220"];
    expect(lines.slice(6, 12)).toEqual(
      TABLES.map((name, position) =>
        expect.stringMatching(
          indexLine(
            name,
            `[${name}.tex](${name}.tex), [${name}.md](${name}.md)`,
            cells[position] ?? "",
            runs[position] ?? "",
          ),
        ),
      ),
    );
    expect(lines.slice(12)).toEqual([
      "",
      `The tables are in \`${path.join(out, "tables")}\`.`,
      "",
    ]);
  });

  test("a table of LaTeX is a float with booktabs: a comment alone on its first line, the float that opens on the second, a caption and a label, the head of each column with its unit, one cell per column in a row, and no character that breaks a cell", () => {
    for (const name of TABLES) {
      assertWellSet(out, name);
    }
    // A table wider than a column of the page stands over the whole width of
    // the text; one that fits a column stands in one.
    expect(
      TABLES.map((name) => written(out, `${name}.tex`).split("\n")[1]),
    ).toEqual([
      "\\begin{table*}[tp]",
      "\\begin{table}[tbp]",
      "\\begin{table*}[tp]",
      "\\begin{table*}[tp]",
      "\\begin{table}[tbp]",
      "\\begin{table*}[tp]",
    ]);
  });

  test("the table of the cells tells each cell where it runs, the shape of its scope, its level and committee, its fault, its runs, the share that holds the post-conditions, the latency of its run with the interval of its median over the measured runs alone, and the gas of its target", () => {
    const markdown = written(out, "blocks.md");
    expect(markdown.split("\n")[0]).toBe(
      "**The blocks of the campaign, one line per block: its runs, the share of its runs whose post-conditions hold, the latency of the run end to end, from its first phase to its outcome, and the gas of its target.**",
    );
    // The unit of a column stands in its head; the warm-ups are left out; a
    // cell of fewer than six runs has no interval; a ledger that meters no
    // gas shows a dash.
    expect(pipeRows(markdown)).toEqual([
      "| Ledger | Asset | Shape | Entries | Level | N/Q | Fault | Runs | Met (%) | Latency (ms) | Gas |",
      "| simulated pair | token | 10 × 100 | 1,000 | packed | 1/1 |  | 3 | 100.0 | 10.0 | -- |",
      "| simulated pair | token | 10 × 100 | 1,000 | packed | 3/2 |  | 3 | 100.0 | 20.0 | -- |",
      "| simulated pair | token | 10 × 100 | 1,000 | packed | 4/3 |  | 3 | 100.0 | 30.0 | -- |",
      "| simulated pair | token | 10 × 100 | 1,000 | digest | 4/3 |  | 5 | 100.0 | 30.0 | -- |",
      "| simulated pair | oracle | 1,000 + 1 | 1,000 | packed | 4/3 |  | 20 | 100.0 | 10.5 [6.0, 15.0] | -- |",
      "| simulated pair | oracle | 1,000 + 1 | 1,000 | packed | 4/3 | fabricated-value (1), wait 5 s | 20 | 0.0 | 100.0 [100.0, 100.0] | -- |",
      "| local node | token | 1 × 10 | 10 | full | 1/1 |  | 3 | 66.7 | 7.0 | 20,000 |",
      "| local node | oracle | 1,000 + 1 | 1,000 | packed digest | 4/3 |  | 4 | 75.0 | 50.0 | 181,000 |",
    ]);
    expect(
      markdown
        .split("\n")
        .filter((line) => line !== "" && !line.startsWith("|"))
        .slice(1),
    ).toEqual([
      expect.stringMatching(
        /^The shape of the scope of a block is its contracts/,
      ),
      expect.stringMatching(
        /^A block under a fault of the catalogue is meant to abort/,
      ),
      expect.stringMatching(
        /^In brackets, the interval of the median: the two order statistics/,
      ),
      expect.stringMatching(
        /^A median without its interval is that of fewer than six runs/,
      ),
      expect.stringMatching(
        /^A dash in gas: a ledger that meters none, as the simulated pair\.$/,
      ),
    ]);

    // In LaTeX the thousands are separated by a comma in braces, a times is
    // the sign of mathematics, and a percent is escaped in the head alone.
    const tex = written(out, "blocks.tex");
    expect(tex).toContain(
      String.raw`Level & $n$/$Q_e$ & Fault & Runs & Met (\%) & Latency (ms) & Gas \\`,
    );
    expect(tex).toContain(
      String.raw`simulated pair & token & 10 $\times$ 100 & 1{,}000 & packed & 1/1 &  & 3 & 100.0 & 10.0 & -- \\`,
    );
    expect(tex).toContain(
      String.raw`simulated pair & oracle & 1{,}000 + 1 & 1{,}000 & packed & 4/3 &  & 20 & 100.0 & 10.5 [6.0, 15.0] & -- \\`,
    );
    expect(tex).toContain(
      String.raw`local node & oracle & 1{,}000 + 1 & 1{,}000 & packed digest & 4/3 &  & 4 & 75.0 & 50.0 & 181{,}000 \\`,
    );
    // The notes stand under the table, in a block as wide as the float.
    expect(tex).toContain(
      "\\end{tabular}\n\\par\\smallskip\n\\parbox{\\linewidth}{",
    );
  });

  test("the table of the post-conditions counts, by ledger and level, the cells, their runs, those committed and aborted and the share that holds; the cells under a fault stand apart, under the level they ran at, with a note", () => {
    expect(written(out, "post-conditions.md")).toBe(
      [
        "**The post-conditions of the level met, by level and ledger: the blocks, their runs, how many of the runs committed and aborted, and the share of the runs whose post-conditions hold.**",
        "",
        "**simulated pair**",
        "",
        "| Level | Blocks | Runs | Committed | Aborted | Met (%) |",
        "| :--- | ---: | ---: | ---: | ---: | ---: |",
        "| packed | 4 | 29 | 29 | 0 | 100.0 |",
        "| packed, under a fault† | 1 | 20 | 0 | 20 | 0.0 |",
        "| digest | 1 | 5 | 5 | 0 | 100.0 |",
        "",
        "**local node**",
        "",
        "| Level | Blocks | Runs | Committed | Aborted | Met (%) |",
        "| :--- | ---: | ---: | ---: | ---: | ---: |",
        "| full | 1 | 3 | 3 | 0 | 66.7 |",
        "| packed digest | 1 | 4 | 4 | 0 | 75.0 |",
        "",
        "† A block under a fault of the catalogue: its runs are meant to abort, or to commit, as the catalogue prescribes, and an aborted run holds no post-condition. What they must show is in the table of the exit.",
        "",
      ].join("\n"),
    );
    // One block per ledger, each under its title; the mark of a cell under a
    // fault is raised, and its note under the table carries the same.
    expect(written(out, "post-conditions.tex")).toBe(
      [
        WRITTEN_BY,
        "\\begin{table}[tbp]",
        "\\centering",
        "\\caption{The post-conditions of the level met, by level and ledger: the blocks, their runs, how many of the runs committed and aborted, and the share of the runs whose post-conditions hold.}",
        "\\label{tab:ares-post-conditions}",
        "\\footnotesize",
        "{\\itshape simulated pair}\\par\\smallskip",
        "\\setlength{\\tabcolsep}{4pt}",
        "\\begin{tabular}{@{}lrrrrr@{}}",
        "\\toprule",
        "Level & Blocks & Runs & Committed & Aborted & Met (\\%) \\\\",
        "\\midrule",
        "packed & 4 & 29 & 29 & 0 & 100.0 \\\\",
        "packed, under a fault\\textsuperscript{\\dag} & 1 & 20 & 0 & 20 & 0.0 \\\\",
        "digest & 1 & 5 & 5 & 0 & 100.0 \\\\",
        "\\bottomrule",
        "\\end{tabular}",
        "\\par\\bigskip",
        "{\\itshape local node}\\par\\smallskip",
        "\\setlength{\\tabcolsep}{4pt}",
        "\\begin{tabular}{@{}lrrrrr@{}}",
        "\\toprule",
        "Level & Blocks & Runs & Committed & Aborted & Met (\\%) \\\\",
        "\\midrule",
        "full & 1 & 3 & 3 & 0 & 66.7 \\\\",
        "packed digest & 1 & 4 & 4 & 0 & 75.0 \\\\",
        "\\bottomrule",
        "\\end{tabular}",
        "\\par\\smallskip",
        "\\parbox{\\linewidth}{\\textsuperscript{\\dag} A block under a fault of the catalogue: its runs are meant to abort, or to commit, as the catalogue prescribes, and an aborted run holds no post-condition. What they must show is in the table of the exit.}",
        "\\end{table}",
        "",
      ].join("\n"),
    );
  });

  test("the table of the exit tells each violation and committee its outcome over the runs, the time to see the fault and to reach the outcome with the intervals of their medians, what the run spent, whom the verifier names, and whether the exit is clean; a fault that no run showed is marked and a text of the campaign is escaped", () => {
    const markdown = written(out, "exit.md");
    expect(markdown).toContain(
      "**The outcome, and the time to see the fault and to reach it**",
    );
    expect(markdown).toContain(
      "**What the run spent before the outcome, and whom the verifier names**",
    );
    const rows = pipeRows(markdown);
    // The reason of the abort holds a pipe, which a cell of markdown escapes.
    expect(rows.slice(0, 5)).toEqual([
      "| Violation | Ledger | N/Q | Outcome (as prescribed) | Saw the fault (ms) | Outcome (ms) |",
      "| fabricated-value (1), wait 5 s | simulated pair | 4/3 | commits (20/20) | 500.13 [480.50, 530.25] | 5,125.50 [5,100.00, 5,200.00] |",
      `| off-plan-staging (1) | simulated pair | 4/3 | aborts: ${PLAN_REFUSED}, on time \\| in full (20/20) | 0.27 [0.25, 0.31] | 86.82 [83.99, 89.08] |`,
      "| silent-approve (1), wait 5 s†‡ | simulated pair | 7/5 | commits 12, aborts 8: budget-exhausted (12/20) | -- | -- |",
      "| unsigned-view (2) | local node | 4/3 | aborts: absent-members (6/6) | 4.50 [1.50, 9.50] | 100.25 [90.75, 111.25] |",
    ]);
    // The sets of names are told apart by a semicolon and the names of a
    // set by a comma, as the reporter writes them with pipes and semicolons.
    expect(rows.slice(5)).toEqual([
      "| Violation | Ledger | N/Q | Tx before outcome | Gas before outcome | Must name | Named by the verifier | Blame exact | Clean exit |",
      "| fabricated-value (1), wait 5 s | simulated pair | 4/3 | 1,009 | -- | deviators | M4 (20) | 20/20 | 20/20 |",
      `| off-plan-staging (1) | simulated pair | 4/3 | 481 | -- | nobody | nobody (20) | 20/20 | 20/20 |`,
      "| silent-approve (1), wait 5 s†‡ | simulated pair | 7/5 | 1,007 | -- | nobody | M2, M3, M4, M5, M6, M7 (11); M1 (9) | 20/20 | 20/20 |",
      "| unsigned-view (2) | local node | 4/3 | 0 | 54,000 | nobody | nobody (6) | 6/6 | 6/6 |",
    ]);
    // Under the table, what the marks mean.
    expect(markdown).toContain(
      "\n† No run showed the fault: it left no mark in the run, as a transaction the writer delays leaves none when the run commits under it.\n",
    );
    expect(markdown).toContain(
      "\n‡ Nothing of the fault arrived before the run was over: there was no outcome of the fault to time.\n",
    );

    // In LaTeX a character of the campaign that LaTeX reads as its own is
    // escaped, and the marks are raised as LaTeX raises them.
    const tex = written(out, "exit.tex");
    expect(tex).toContain(
      String.raw`aborts: staging-refused:proof-invalid \& plan 100\% off \#1\_under, on time | in full (20/20)`,
    );
    expect(tex).toContain(
      String.raw`silent-approve (1), wait 5 s\textsuperscript{\dag}\textsuperscript{\ddag} & simulated pair & 7/5`,
    );
    expect(tex).toContain(
      String.raw`\textsuperscript{\dag} No run showed the fault: it left no mark in the run`,
    );
    expect(tex).toContain(
      String.raw`\textsuperscript{\ddag} Nothing of the fault arrived before the run was over`,
    );

    // The two columns whose text may be long wrap. LaTeX measures the block,
    // and the column takes the width that keeps the table within the page,
    // and no less than its longest word; its text is set ragged.
    expect(tex).toContain(
      String.raw`\def\aresrows{Violation & Ledger & $n$/$Q_e$ & \raggedright Outcome (as prescribed) & Saw the fault (ms) & Outcome (ms) \\`,
    );
    expect(tex).toContain(String.raw`& \raggedright commits (20/20) & 500.13`);
    expect(tex).toContain(String.raw`\begin{tabular}{@{}llcp{\dimen0}rr@{}}`);
    expect(tex).toContain(
      String.raw`\begin{tabular}{@{}llcrrlp{\dimen0}ll@{}}`,
    );
    // Where the block is wider than the line even with the column at its
    // longest word, the column takes what the line leaves, as before.
    expect(tex).toContain(
      String.raw`\ifdim\dimen2>\linewidth` +
        "\n" +
        String.raw`\advance\dimen0 by \linewidth\advance\dimen0 by -\wd0`,
    );
    expect(tex).toContain(String.raw`\ifdim\dimen0<\wd2\dimen0=\wd2\fi`);
    // The space between the columns grows first with the slack of the line,
    // a share for each of its sides, up to 8 pt; the column takes what is
    // left, and the tabular is set under the space in a group of its own.
    expect(tex).toContain(
      String.raw`\dimen5=\linewidth\advance\dimen5 by -\dimen2`,
    );
    expect(tex).toContain(
      String.raw`\dimen3=\dimen5\divide\dimen3 by 10\advance\dimen3 by \tabcolsep`,
    );
    expect(tex).toContain(String.raw`\ifdim\dimen3>8pt\dimen3=8pt\fi`);
    expect(tex).toContain(
      "{\\setlength{\\tabcolsep}{\\dimen3}\n\\begin{tabular}{@{}llcp{\\dimen0}rr@{}}",
    );
    expect(tex).toContain(
      "{\\setlength{\\tabcolsep}{\\dimen3}\n\\begin{tabular}{@{}llcrrlp{\\dimen0}ll@{}}",
    );
  });

  test("the table in gas tells, per entry and by entry point and level on the local node, the gas of the escrow and what it costs in USD at the price that runs.csv holds beside its gas; the claim counts the claims of the users after the run, and a cost below a millionth is a power of ten", () => {
    const markdown = written(out, "gas.md");
    expect(markdown).toContain("**Gas per entry**");
    expect(markdown).toContain("**Cost per entry (USD)**");
    expect(pipeRows(markdown)).toEqual([
      "| Asset | Shape | Level | N/Q | Prepare | Stage | StageBatch | Claim† | Approve | Commit | All |",
      "| token | 1 × 10 | full | 1/1 | 200 | 350 | -- | -- | 400 | 550 | 2,000 |",
      "| oracle | 1,000 + 1 | packed digest | 4/3 | 100 | -- | 60 | 4 | 8 | 12 | 181 |",
      "| Asset | Shape | Level | N/Q | Prepare | Stage | StageBatch | Claim† | Approve | Commit | All |",
      "| token | 1 × 10 | full | 1/1 | 0.0000141 | 0.0000247 | -- | -- | 0.0000282 | 0.0000388 | 0.000141 |",
      "| oracle | 1,000 + 1 | packed digest | 4/3 | 0.00000705 | -- | 0.00000423 | 2.82 × 10⁻⁷ | 5.64 × 10⁻⁷ | 8.46 × 10⁻⁷ | 0.0000128 |",
    ]);
    // The price is read off runs.csv, and the note says so.
    expect(markdown).toContain(
      "\nAt the price of runs.csv, a million gas costs 0.0705 USD.\n",
    );
    expect(markdown).toContain(
      "\n† The claims of the users at packed digest, which the run leaves to them: one per entry, made after the run, outside its time and apart from its gas.\n",
    );

    const tex = written(out, "gas.tex");
    expect(tex).toContain(
      String.raw`oracle & 1{,}000 + 1 & packed digest & 4/3 & 100 & -- & 60 & 4 & 8 & 12 & 181 \\`,
    );
    expect(tex).toContain(
      String.raw`token & 1 $\times$ 10 & full & 1/1 & 0.0000141 & 0.0000247 & -- & -- & 0.0000282 & 0.0000388 & 0.000141 \\`,
    );
    // A cost with five zeros after the point or more is a mantissa times a
    // power of ten, in mathematics.
    expect(tex).toContain(
      String.raw` & 0.00000705 & -- & 0.00000423 & $2.82{\times}10^{-7}$ & $5.64{\times}10^{-7}$ & $8.46{\times}10^{-7}$ & 0.0000128 \\`,
    );
    expect(tex).toContain(
      String.raw`Claim\textsuperscript{\dag} & Approve & Commit & All \\`,
    );
  });

  test("the table of the committee holds, per phase, the fixed cost and the cost per member fitted on the cells that differ by the size of their committee alone, as another arithmetic fits them", () => {
    const markdown = written(out, "committee.md");
    expect(markdown).toContain(
      "**simulated pair, token, 10 × 100, packed: committees of 1, 3 and 4 members**",
    );
    expect(pipeRows(markdown)).toEqual([
      "| Phase | Fixed cost (ms) | Per member (ms) |",
      "| Agreement | 2.86 [-43.4, 49.1] | 6.43 [-9.29, 22.1] |",
      "| c* endorsement | 2.86 [-43.4, 49.1] | 6.43 [-9.29, 22.1] |",
      "| d* endorsement | 2.86 [-43.4, 49.1] | 6.43 [-9.29, 22.1] |",
      "| Total | 2.86 [-43.4, 49.1] | 6.43 [-9.29, 22.1] |",
    ]);
    // A committee of one, three and four members takes 10, 20 and 30 ms.
    const line = fitted([
      [1, 10],
      [3, 20],
      [4, 30],
    ]);
    const [, , fixed, perMember] = pipeRows(markdown)[2]?.split("|") ?? [];
    const [value, low, high] = figuresOf(fixed);
    shown(value, line.fixed);
    shown(low, line.fixedInterval[0]);
    shown(high, line.fixedInterval[1]);
    const [slope, from, to] = figuresOf(perMember);
    shown(slope, line.perMember);
    shown(from, line.perMemberInterval[0]);
    shown(to, line.perMemberInterval[1]);

    // In LaTeX a negative number carries the minus of mathematics, and the
    // title of the block is set in italics above its tabular.
    const tex = written(out, "committee.tex");
    expect(tex).toContain(
      String.raw`Total & 2.86 [$-$43.4, 49.1] & 6.43 [$-$9.29, 22.1] \\`,
    );
    // The two digests of the plan stand in the mathematics of the paper.
    expect(tex).toContain(
      String.raw`$c^{*}$ endorsement & 2.86 [$-$43.4, 49.1] & 6.43 [$-$9.29, 22.1] \\`,
    );
    expect(tex).toContain(
      String.raw`$d^{*}$ endorsement & 2.86 [$-$43.4, 49.1] & 6.43 [$-$9.29, 22.1] \\`,
    );
    expect(tex).toContain(
      String.raw`{\itshape simulated pair, token, 10 $\times$ 100, packed: committees of 1, 3 and 4 members}\par\smallskip`,
    );
  });

  test("the table of the extrapolation holds, per phase, the slope of the line fitted through the cells of a group in milliseconds per thousand entries, and the slope of each half of the measured sizes; a row at a size beyond the measured ones is no row of it; and a note says that a group with fewer than four sizes has no halves", () => {
    const markdown = written(out, "extrapolation.md");
    expect(markdown).toContain(
      "**simulated pair, oracle, packed, N/Q 4/3: 7 blocks, 140 runs, from 1 to 1,000 entries**",
    );
    expect(markdown).toContain(
      "**local node, token, packed, N/Q 4/3: 4 blocks, 80 runs, from 1 to 100 entries**",
    );
    expect(pipeRows(markdown)).toEqual([
      "| Phase | Slope (ms) | Smaller half: entries | Smaller half (ms) | Larger half: entries | Larger half (ms) |",
      "| Agreement | 1.00 | -- | -- | -- | -- |",
      "| d* endorsement | 2.00 | -- | -- | -- | -- |",
      "| Staging | 1.23 [1.00, 1.50] | 10–100 | 2.00 [1.50, 2.50] | 1,000–10,000 | 0.500 [-0.500, 1.50] |",
      "| Total | 0.333 | -- | -- | -- | -- |",
      "| Phase | Slope (ms) | Smaller half: entries | Smaller half (ms) | Larger half: entries | Larger half (ms) |",
      "| Agreement | 4.00 | -- | -- | -- | -- |",
    ]);
    // The note of extrapolation.csv is a note of the table, under its own;
    // and a group without halves has its note.
    expect(markdown).toContain(`\n${HALF_NOTE}\n`);
    expect(markdown).toContain(
      "\nA group with fewer than four sizes has no halves, and its four columns are a dash.\n",
    );

    const tex = written(out, "extrapolation.tex");
    expect(tex).toContain(
      String.raw`{\itshape simulated pair, oracle, packed, $n$/$Q_e$ 4/3: 7 blocks, 140 runs, from 1 to 1{,}000 entries}\par\smallskip`,
    );
    expect(tex).toContain(
      String.raw`$d^{*}$ endorsement & 2.00 & -- & -- & -- & -- \\`,
    );
    expect(tex).toContain(
      String.raw`Staging & 1.23 [1.00, 1.50] & 10--100 & 2.00 [1.50, 2.50] & 1{,}000--10{,}000 & 0.500 [$-$0.500, 1.50] \\`,
    );
  });

  test("where every group of the extrapolation has its halves, no note tells of a group without them", () => {
    const base = campaign();
    const { out: only, run } = rendered({
      ...base,
      extrapolations: base.extrapolations.slice(0, 6),
    });
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(written(only, "extrapolation.md")).not.toContain("has no halves");
    expect(written(only, "extrapolation.tex")).not.toContain("has no halves");
  });

  test("the format asked for alone is written", () => {
    for (const [kind, extension] of [
      ["latex", "tex"],
      ["markdown", "md"],
    ] as const) {
      const only = scratchDirectory(kind);
      const run = render([
        "--report-dir",
        report,
        "--out-dir",
        only,
        "--formats",
        kind,
      ]);
      expect([run.status, run.stderr]).toEqual([0, ""]);
      expect(filesOf(only)).toEqual(
        ["index.md", ...TABLES.map((name) => `${name}.${extension}`)].sort(),
      );
      expect(written(only, "index.md")).toMatch(
        indexLine(
          "blocks",
          `[blocks.${extension}](blocks.${extension})`,
          "8",
          "61",
        ),
      );
    }
  });

  test("a table whose CSV is not there is skipped and named in the index with what it lacks, and the exit code is still 0; a file of a render before is left where it is and named", () => {
    const base = campaign();
    const kept = rendered(base);
    expect([kept.run.status, kept.run.stderr]).toEqual([0, ""]);

    // A second render over the same output, from reports without the exit
    // and without the extrapolation.
    const without = scratchDirectory("without");
    const csv = writeCampaign(without, {
      runs: base.runs,
      cells: base.cells,
    });
    const run = render(["--report-dir", without, "--out-dir", kept.out]);
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(run.stdout.split("\n").slice(0, 6)).toEqual([
      "blocks: 8 blocks, 61 runs; tables/blocks.tex, tables/blocks.md",
      "post-conditions: 8 blocks, 61 runs; tables/post-conditions.tex, tables/post-conditions.md",
      `exit: skipped, no exit.csv in ${csv}`,
      "gas: 2 blocks, 7 runs; tables/gas.tex, tables/gas.md",
      "committee: 3 blocks, 9 runs; tables/committee.tex, tables/committee.md",
      `extrapolation: skipped, no extrapolation.csv in ${csv}`,
    ]);
    const lines = written(kept.out, "index.md").split("\n");
    expect(lines.slice(6, 12)).toEqual([
      expect.stringMatching(
        indexLine("blocks", bothFiles("blocks"), "8", "61"),
      ),
      expect.stringMatching(
        indexLine("post-conditions", bothFiles("post-conditions"), "8", "61"),
      ),
      expect.stringMatching(
        indexLine(
          "exit",
          "",
          "--",
          "--",
          `no exit.csv in ${csv} Left from a render before: \`exit.tex\`, \`exit.md\``,
        ),
      ),
      expect.stringMatching(indexLine("gas", bothFiles("gas"), "2", "7")),
      expect.stringMatching(
        indexLine("committee", bothFiles("committee"), "3", "9"),
      ),
      expect.stringMatching(
        indexLine(
          "extrapolation",
          "",
          "--",
          "--",
          `no extrapolation.csv in ${csv} Left from a render before: \`extrapolation.tex\`, \`extrapolation.md\``,
        ),
      ),
    ]);
    // The files of the render before stay where they were.
    expect(filesOf(kept.out)).toHaveLength(13);
  });

  test("a table of CSV that holds its header alone, or lacks a column, skips the tables that read it, each named with what it lacks; the exit code is 0 also when the six are skipped", () => {
    const broken = scratchDirectory("broken");
    const csv = path.join(broken, CSV_DIRECTORY_NAME);
    mkdirSync(csv);
    writeTable(path.join(csv, RUNS_TABLE), runsColumns(), []);
    writeTable(path.join(csv, EXIT_TABLE), EXIT_COLUMNS, []);
    writeTable(
      path.join(csv, CELLS_TABLE),
      CELLS_COLUMNS.filter((column) => column !== "postConditionsShare"),
      campaign().cells.map(({ postConditionsShare: _, ...row }) => row),
    );
    const out = scratchDirectory("nothing");
    const run = render(["--report-dir", broken, "--out-dir", out]);
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(run.stdout.split("\n").slice(0, 6)).toEqual([
      "blocks: skipped, runs.csv holds its header alone; cells.csv has no column postConditionsShare",
      "post-conditions: skipped, cells.csv has no column postConditionsShare",
      "exit: skipped, exit.csv holds its header alone",
      "gas: skipped, runs.csv holds its header alone",
      "committee: skipped, runs.csv holds its header alone",
      `extrapolation: skipped, no extrapolation.csv in ${csv}`,
    ]);
    // Only the index is written.
    expect(filesOf(out)).toEqual(["index.md"]);
    expect(written(out, "index.md").split("\n").slice(6, 12)).toEqual([
      expect.stringMatching(
        indexLine(
          "blocks",
          "",
          "--",
          "--",
          "runs.csv holds its header alone; cells.csv has no column postConditionsShare",
        ),
      ),
      expect.stringMatching(
        indexLine(
          "post-conditions",
          "",
          "--",
          "--",
          "cells.csv has no column postConditionsShare",
        ),
      ),
      expect.stringMatching(
        indexLine("exit", "", "--", "--", "exit.csv holds its header alone"),
      ),
      expect.stringMatching(
        indexLine("gas", "", "--", "--", "runs.csv holds its header alone"),
      ),
      expect.stringMatching(
        indexLine(
          "committee",
          "",
          "--",
          "--",
          "runs.csv holds its header alone",
        ),
      ),
      expect.stringMatching(
        indexLine(
          "extrapolation",
          "",
          "--",
          "--",
          `no extrapolation.csv in ${csv}`,
        ),
      ),
    ]);
  });

  test("the extrapolation is read at the root of the directory of the reports as well; the tables are written by default under output/ there; and a runs.csv that holds more than one price of a gas skips the table in gas", () => {
    const base = campaign();
    // A cost of one dollar for one gas in the first run: a second price.
    const priced = base.runs.map((run, index) =>
      index === 0 ? { ...run, targetGasTotal: 1, targetGasTotalUsd: 1 } : run,
    );
    const root = scratchDirectory("root");
    writeCampaign(root, { ...base, runs: priced }, true);
    const run = render(["--report-dir", root, "--formats", "latex"]);
    expect([run.status, run.stderr]).toEqual([0, ""]);
    const out = path.join(root, "output");
    expect(filesOf(out)).toEqual(
      [
        "blocks.tex",
        "committee.tex",
        "exit.tex",
        "extrapolation.tex",
        "index.md",
        "post-conditions.tex",
      ].sort(),
    );
    expect(run.stdout).toContain(
      "gas: skipped, runs.csv holds more than one price of a gas in USD",
    );
    const index = written(out, "index.md");
    expect(index).toMatch(
      indexLine(
        "gas",
        "",
        "--",
        "--",
        "runs.csv holds more than one price of a gas in USD",
      ),
    );
    expect(index).toMatch(
      indexLine(
        "extrapolation",
        "[extrapolation.tex](extrapolation.tex)",
        "11",
        "220",
      ),
    );
  });

  test("a runs.csv that holds no cost in USD beside its gas leaves the cost out, as dashes under a note that says why, while the gas is set", () => {
    const base = campaign();
    const { out, run } = rendered({
      ...base,
      runs: base.runs.map((row) => ({
        ...row,
        targetGasTotalUsd: "",
        claimGasTotalUsd: "",
      })),
    });
    expect([run.status, run.stderr]).toEqual([0, ""]);
    const rows = pipeRows(written(out, "gas.md"));
    expect(rows.slice(3)).toEqual([
      "| Asset | Shape | Level | N/Q | Prepare | Stage | StageBatch | Claim† | Approve | Commit | All |",
      "| token | 1 × 10 | full | 1/1 | -- | -- | -- | -- | -- | -- | -- |",
      "| oracle | 1,000 + 1 | packed digest | 4/3 | -- | -- | -- | -- | -- | -- | -- |",
    ]);
    expect(rows[2]).toBe(
      "| oracle | 1,000 + 1 | packed digest | 4/3 | 100 | -- | 60 | 4 | 8 | 12 | 181 |",
    );
    expect(written(out, "gas.md")).toContain(
      "\nruns.csv holds no cost in USD beside its gas: the price of the gas is not known, and the cost is not shown.\n",
    );
  });

  test("with no measured run on the local node, and no cells that differ by the size of their committee alone, the table in gas and that of the committee are skipped, each with what it lacks", () => {
    const kept = (row: Row): boolean =>
      !NODE.includes(String(row["cell"])) &&
      !COMMITTEE_NAMES.includes(String(row["cell"]));
    const base = campaign();
    const { out, run } = rendered({
      runs: base.runs.filter(kept),
      cells: base.cells.filter(kept),
      exits: base.exits,
    });
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(run.stdout.split("\n").slice(3, 5)).toEqual([
      "gas: skipped, no measured run of a block without a fault on the local node",
      "committee: skipped, no blocks of one ledger and one shape of the scope differ by the size of their committee alone over three sizes at least",
    ]);
    expect(filesOf(out)).toEqual(
      [
        "blocks.md",
        "blocks.tex",
        "exit.md",
        "exit.tex",
        "index.md",
        "post-conditions.md",
        "post-conditions.tex",
      ].sort(),
    );
  });

  test("a table longer than a float holds is written as floats one after the other: the first carries the caption and the label, the others say that they continue it, each under the head of its columns again, and every row stands once", () => {
    const { out, run } = rendered(campaign(60));
    expect([run.status, run.stderr]).toEqual([0, ""]);
    assertWellSet(out, "blocks");
    const floats = written(out, "blocks.tex")
      .trimEnd()
      .split("\n\n")
      .map((part) => part.replace(/^%[^\n]*\n/, "").split("\n"));
    expect(floats).toHaveLength(2);
    expect(floats[0]?.slice(2, 4)).toEqual([
      expect.stringMatching(/^\\caption\{/),
      "\\label{tab:ares-blocks}",
    ]);
    // The second float refers to the label the first wrote, and sets the
    // head of the columns again.
    expect(floats[1]?.slice(2, 4)).toEqual([
      String.raw`\textsc{Table~\ref{tab:ares-blocks} (continued)} \\`,
      "\\scriptsize",
    ]);
    const head =
      "Ledger & Asset & Shape & Entries & Level & $n$/$Q_e$ & Fault & Runs & Met (\\%) & Latency (ms) & Gas \\\\";
    expect(
      floats.map((lines) => lines.filter((line) => line === head).length),
    ).toEqual([1, 1]);
    // A float holds 44 lines of body: the head and 43 rows; the 25 rows that remain follow.
    const row = String.raw`simulated pair & oracle & 1 + 1 & 1 & packed & 1/1 &  & 1 & 100.0 & 1.0 & -- \\`;
    expect(
      floats.map((lines) => lines.filter((line) => line === row).length),
    ).toEqual([39, 21]);
    const all = floats.flatMap((lines) =>
      lines.filter((line) => line.endsWith(" \\\\")),
    );
    expect(all).toHaveLength(68 + 2 + 1);
  });

  test("an argument that is unknown, missing or malformed is refused with the usage and the exit code 2, and nothing is written", () => {
    const out = scratchDirectory("refused");
    const refused: readonly (readonly string[])[] = [
      ["--report-dir", report, "--out-dir", out, "--formats", "pdf"],
      ["--report-dir", report, "--out-dir", out, "--formats", ""],
      ["--report-dir", report, "--out-dir", out, "--format", "latex"],
      ["--report-dir", report, "--out-dir"],
      ["--report-dir"],
      [],
    ];
    for (const args of refused) {
      const run = render(args);
      expect({ args, status: run.status, stdout: run.stdout }).toEqual({
        args,
        status: 2,
        stdout: "",
      });
      expect(run.stderr).toContain(`${USAGE}\n`);
    }
    expect(readdirSync(out)).toEqual([]);
  });

  test("when no table of CSV can be read under the directory of the reports, the exit code is 2, the usage says how the script is called, and nothing is written", () => {
    const empty = scratchDirectory("empty");
    mkdirSync(path.join(empty, CSV_DIRECTORY_NAME));
    const calls = scratchDirectory("calls");
    const csv = writeCampaign(calls, {});
    writeTable(path.join(csv, CALLS_TABLE), CALLS_COLUMNS, []);
    for (const directory of [empty, calls]) {
      const run = render(["--report-dir", directory]);
      expect([run.status, run.stdout]).toEqual([2, ""]);
      expect(run.stderr).toContain(
        `render-tables.py: no table of CSV can be read under ${path.join(directory, CSV_DIRECTORY_NAME)} (no runs.csv in ${path.join(directory, CSV_DIRECTORY_NAME)}; `,
      );
      expect(
        run.stderr.endsWith(
          "); run `yarn eval:post-process` first\n" + USAGE + "\n",
        ),
      ).toBe(true);
      expect(existsSync(path.join(directory, "output"))).toBe(false);
    }
  });

  test("a table built wrong is refused before any writer sets it: a row without one cell per column, a figure in the unit of another column, a mark without a note, a figure in a column that wraps, and two columns that wrap", () => {
    const refused = spawnSync(PLOT_PYTHON, ["-B", "-c", REFUSALS], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    });
    if (refused.error !== undefined) {
      throw refused.error;
    }
    expect([refused.status, refused.stderr]).toEqual([0, ""]);
    expect(refused.stdout).toBe("row\nunit\nmark\nfigure\nwrap\n");
  });

  compile(
    "the six tables compile in a paper of IEEE that loads booktabs and fontenc alone: no error, no box wider than the page, and no reference left undefined",
    () => {
      const proof = scratchDirectory("proof");
      const document = path.join(proof, "proof.tex");
      writeFileSync(
        document,
        [
          "\\documentclass[journal]{IEEEtran}",
          "\\usepackage[T1]{fontenc}",
          "\\usepackage{booktabs}",
          "\\begin{document}",
          ...TABLES.map(
            (name) => `\\input{${path.join(out, "tables", `${name}.tex`)}}`,
          ),
          "\\end{document}",
          "",
        ].join("\n"),
      );
      // Compiled twice: a float that continues a table refers to its label.
      let log = "";
      for (const pass of [1, 2]) {
        const run = spawnSync(
          PDFLATEX ?? "",
          ["-interaction=nonstopmode", "-halt-on-error", document],
          {
            cwd: proof,
            encoding: "utf8",
            env: {
              PATH: `${path.dirname(PDFLATEX ?? "")}${path.delimiter}${process.env.PATH ?? ""}`,
            },
          },
        );
        if (run.error !== undefined) {
          throw run.error;
        }
        expect([run.status, pass]).toEqual([0, pass]);
        log = readFileSync(path.join(proof, "proof.log"), "utf8");
      }
      expect(
        log
          .split("\n")
          .filter((line) =>
            /^(?:! |Overfull|LaTeX Warning: (?:Reference|Label))/.test(line),
          ),
      ).toEqual([]);
      expect(
        readFileSync(path.join(proof, "proof.pdf")).subarray(0, 5).toString(),
      ).toBe("%PDF-");
    },
  );
});
