/*
 * The frames of the evaluation: the script that draws them from the CSV
 * tables of a directory of reports, the files it writes beside them, the
 * numbers it drew in a table per panel, and what it does for a lack of data
 * and for an argument it refuses. Every table here is a small one, written
 * under a temporary directory that is removed again; nothing reaches the
 * network.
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
import { inflateSync } from "zlib";

import {
  CALLS_COLUMNS,
  CELLS_COLUMNS,
  CSV_DIRECTORY_NAME,
  CsvTable,
  EXIT_COLUMNS,
  RECEIPTS_COLUMNS,
  runsColumns,
} from "./utils/eval-csv";
import { PACKAGE_ROOT } from "./utils/eval-environment";
import {
  coefficientOfVariation,
  medianIntervalOf,
  medianOf,
} from "./utils/eval-statistics";

import { defaultPython } from "./eval-campaign/process";

/** The Python of the frames (`local/venv/bin/python`). */
const PLOT_PYTHON = defaultPython(PACKAGE_ROOT);

/**
 * Where matplotlib keeps its configuration and its cache of fonts: under
 * the temporary directory of the system, where it stays from one run of the
 * tests to the next, so that the cache of fonts is built once.
 */
const MPLCONFIG = path.join(tmpdir(), "cactus-ares-frames-mplconfig");

/** What matplotlib says while it builds its cache of fonts, the first time it is run. */
const FONT_CACHE =
  "Matplotlib is building the font cache; this may take a moment.\n";

/** The width of every frame, in inches: the text block of the paper; and the dots to the inch of its PNG. */
const FRAME_WIDTH_INCHES = 7.0;
const PNG_DPI = 300;

/** The panels of the three frames, by the letter and the name of their table of data. */
const PANELS = [
  ["cost", "a", "latency-simulated"],
  ["cost", "b", "latency-node"],
  ["cost", "c", "throughput"],
  ["cost", "d", "gas"],
  ["cost", "e", "committee"],
  ["cost", "f", "committee-cost"],
  ["exit", "a", "verifier-time"],
  ["exit", "b", "artifact-sizes"],
  ["exit", "c", "exit-table"],
  ["appendix", "a", "staging-call"],
  ["appendix", "b", "phases-by-committee"],
  ["appendix", "c", "extrapolation"],
] as const;

/** The header of extrapolation.csv, which extrapolate.py writes beside the tables of the post-processing. */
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
    path.join(tmpdir(), `ares-eval-frames-${label}-`),
  );
  scratch.push(directory);
  return directory;
}

interface ScriptRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the script of the frames, as the package would, on a directory of reports. */
function render(args: readonly string[]): ScriptRun {
  mkdirSync(MPLCONFIG, { recursive: true });
  const drawn = spawnSync(
    PLOT_PYTHON,
    ["scripts/eval/render-figures.py", ...args],
    {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      // The PATH alone to the Python: nothing of the shell reaches it.
      env: { PATH: process.env.PATH ?? "", MPLCONFIGDIR: MPLCONFIG },
      timeout: 240_000,
    },
  );
  return {
    status: drawn.status ?? -1,
    stdout: drawn.stdout ?? "",
    // Building the cache of fonts is told, and is no warning about a figure.
    stderr: (drawn.stderr ?? "").replace(FONT_CACHE, ""),
  };
}

// ---- The tables of the test ---------------------------------------------------

/** A cell of the tables: where it runs, and the latency end to end of each of its measured runs. */
interface Cell {
  readonly ledger: "simulated" | "node";
  readonly level: "packed" | "digest";
  readonly committee: number;
  readonly quorum: number;
  readonly keys: number;
  /** The latency end to end of each measured run, in ms. */
  readonly totals: readonly number[];
}

/** The asset every cell of the test holds, and the contracts of its scope: an entry is a record and one nonce per contract (scopeEntriesOf). */
const ASSET = "oracle";
const CONTRACTS = 1;

/** The committee whose cells span the most numbers of entries: the one the panels against the entries draw. */
const SWEEP = { committee: 4, quorum: 3 } as const;

/** The price of a gas in the tables of the test, in USD. */
const GAS_USD = 1e-8;

const CELLS: readonly Cell[] = [
  {
    ledger: "simulated",
    level: "packed",
    ...SWEEP,
    keys: 9,
    totals: [100, 101, 102, 103, 104, 105],
  },
  {
    ledger: "simulated",
    level: "packed",
    ...SWEEP,
    keys: 99,
    totals: [200, 201, 202, 203, 204, 205],
  },
  {
    ledger: "simulated",
    level: "digest",
    ...SWEEP,
    keys: 99,
    totals: [210, 211, 212, 213, 214, 215],
  },
  {
    ledger: "node",
    level: "packed",
    ...SWEEP,
    keys: 9,
    totals: [150, 151, 152, 153, 154, 155],
  },
  {
    ledger: "node",
    level: "packed",
    ...SWEEP,
    keys: 99,
    totals: [300, 301, 302, 303, 304, 305],
  },
  {
    ledger: "node",
    level: "digest",
    ...SWEEP,
    keys: 99,
    totals: [310, 311, 312, 313, 314, 315],
  },
  // The committee of the packed level on the simulated pair, by its size.
  {
    ledger: "simulated",
    level: "packed",
    committee: 1,
    quorum: 1,
    keys: 9,
    totals: [90, 91, 92, 93, 94, 95],
  },
  {
    ledger: "simulated",
    level: "packed",
    committee: 3,
    quorum: 3,
    keys: 9,
    totals: [130, 131, 132, 133, 134, 135],
  },
];

function cellName(cell: Cell): string {
  return `${ASSET}-${cell.ledger}-${cell.level}-K${cell.keys}-N${cell.committee}-Q${cell.quorum}`;
}

function entriesOf(cell: Cell): number {
  return cell.keys + CONTRACTS;
}

/** A run of a cell, as runs.csv holds it: its phases share its latency in a fixed proportion, and what it cost and left behind follows from its ledger and its scope. */
function runRow(
  cell: Cell,
  name: string,
  index: number,
  total: number,
): Record<string, string | number> {
  const entries = entriesOf(cell);
  const gas = (perEntry: number): number | string =>
    cell.ledger === "node" ? entries * perEntry : "";
  const node = (value: number): number | string =>
    cell.ledger === "node" ? value : "";
  return {
    cell: cellName(cell),
    run: `${cellName(cell)}/${name}`,
    runIndex: index,
    status: "committed",
    direction: "besu-to-fabric",
    asset: ASSET,
    keys: cell.keys,
    contracts: CONTRACTS,
    committeeSize: cell.committee,
    quorumSize: cell.quorum,
    migrationGranularity: cell.level,
    runs: cell.totals.length,
    ledger: cell.ledger,
    agreeMs: total * 0.1,
    extractMs: total * 0.18,
    closureMs: total * 0.02,
    consolidateMs: total * 0.1,
    endorseCStarMs: total * 0.05,
    endorseDStarMs: total * 0.05,
    stageMs: total * 0.2,
    prepareMs: total * 0.03,
    verificationMs: total * 0.04,
    approveMs: total * 0.1,
    commitMs: total * 0.05,
    migrationOtherMs: total * 0.08,
    totalMs: total,
    keysPerSecond: (cell.keys * 1000) / total,
    targetGasTotal: gas(1000),
    targetGasTotalUsd: node(entries * 1000 * GAS_USD),
    gasPrepare: gas(10),
    gasStage: gas(20),
    gasApprove: gas(30),
    gasCommit: gas(40),
    judgeVerificationMs: 10 + index,
    judgeBlameMs: 20 + 2 * index,
    viewJsonBytes: entries * 100 + index,
    perKeyProofBytesAvg: 400 + index,
    perKeyProofBytesMax: 800 + index,
    evidenceJsonBytes: entries * 1000 + index,
    baselineLatencyMs: node(total * 2),
  };
}

/** The measured runs of the cells, and a warm-up before them, which no panel draws. */
function runRows(): Record<string, string | number>[] {
  return CELLS.flatMap((cell) => [
    runRow(cell, "warmup-0", 0, 99_999),
    ...cell.totals.map((total, index) =>
      runRow(cell, `run-${index}`, index, total),
    ),
  ]);
}

/** The staging calls of the measured runs: two of each run, beside a call no panel reads. */
function callRows(): Record<string, string | number>[] {
  return CELLS.flatMap((cell) =>
    cell.totals.flatMap((_, index) => {
      const base = cell.ledger === "node" ? 40 : 10;
      const head = {
        cell: cellName(cell),
        run: `${cellName(cell)}/run-${index}`,
      };
      const call = (method: string, durationMs: number) => ({
        ...head,
        kind: "escrow-call",
        method,
        member: "M1",
        durationMs,
        outcome: "answered",
      });
      return [
        call("stage", base + index),
        call("stage", base + 20 + index),
        call("isStaged", 999),
      ];
    }),
  );
}

/** The receipts of the staging transactions of the measured runs: a gas where the ledger meters it, and none elsewhere. */
function receiptRows(): Record<string, string | number>[] {
  return CELLS.flatMap((cell) =>
    cell.totals.map((_, index) => ({
      cell: cellName(cell),
      run: `${cellName(cell)}/run-${index}`,
      entryPoint: "stage",
      transactionHash: `tx-${index}`,
      status: "mined",
      gasUsed: cell.ledger === "node" ? 5000 + 10 * index : "",
      receiptMs: 12,
    })),
  );
}

function cellRows(): Record<string, string | number>[] {
  return CELLS.map((cell) => ({
    cell: cellName(cell),
    ledger: cell.ledger,
    level: cell.level,
    entries: entriesOf(cell),
    committeeSize: cell.committee,
    quorumSize: cell.quorum,
    fault: "",
    runs: cell.totals.length,
    committedRuns: cell.totals.length,
    abortedRuns: 0,
    postConditionsHoldRuns: cell.totals.length,
    postConditionsShare: 1,
    guardrail: "checked",
  }));
}

/** A cell that ran with a fault, as exit.csv holds it. What the catalogue prescribes for the fault is text: a cell that commits without the member at fault is prescribed `without-the-member`, and its runs commit. */
function exitRow(
  fault: string,
  ledger: "simulated" | "node",
  prescribed: "committed" | "aborted" | "without-the-member",
  detectionMs: number,
  exitMs: number,
): Record<string, string | number> {
  const committed = prescribed !== "aborted";
  return {
    cell: `${ASSET}-${ledger}-${fault}`,
    ledger,
    fault,
    faultyMembers: 1,
    waitSeconds: "",
    committeeSize: SWEEP.committee,
    quorumSize: SWEEP.quorum,
    level: "packed",
    entries: 10,
    detection: "view-rejected",
    prescribed,
    runs: 6,
    committedRuns: committed ? 6 : 0,
    abortedRuns: committed ? 0 : 6,
    abortReason: committed ? "" : "staging-refused:proof-invalid",
    outcomeAsPrescribedRuns: 6,
    detectedRuns: 6,
    detectionMsMedian: detectionMs,
    detectionMsLow: detectionMs - 1,
    detectionMsHigh: detectionMs + 1,
    detectionMsP95: detectionMs + 1,
    exitMsMedian: exitMs,
    exitMsLow: exitMs - 5,
    exitMsHigh: exitMs + 5,
    exitMsP95: exitMs + 5,
    faultFreeMsMedian: 100,
    faultFreeMsLow: 95,
    faultFreeMsHigh: 105,
    overheadMs: exitMs - 100,
    txBeforeOutcomeMedian: 3,
    cleanExitRuns: 6,
    blame: "deviators",
    blameAsPrescribedRuns: 6,
    blamedMembers: "M4 (6)",
    blamedMembersMedian: 1,
  };
}

/** The latency end to end, extrapolated from the cells measured: a row per number of entries, the greatest of them beyond what was measured. */
function extrapolationRows(): Record<string, string | number>[] {
  const points: readonly [readonly number[], readonly number[]][] = [
    [
      [10, 100, 1000],
      [102.5, 202.5, 2000],
    ],
    [
      [10, 100, 1000],
      [152.5, 302.5, 3000],
    ],
  ];
  const ledgers = ["simulated", "node"] as const;
  return points.flatMap(([sizes, predicted], at) =>
    sizes.map((entries, index) => ({
      ledger: ledgers[at] ?? "simulated",
      asset: ASSET,
      level: "packed",
      direction: "besu-to-fabric",
      committeeSize: SWEEP.committee,
      quorumSize: SWEEP.quorum,
      phase: "totalMs",
      entries,
      beyond: entries === 1000 ? "true" : "false",
      multiple: entries === 1000 ? 10 : "",
      measuredMedianMs: entries === 1000 ? "" : predicted[index] ?? 0,
      predictedMs: predicted[index] ?? 0,
      interval: "prediction",
      // A lower bound that is not positive is written as an empty field.
      predictionLowMs:
        entries === 1000 && at === 1 ? "" : (predicted[index] ?? 0) - 50,
      predictionHighMs: (predicted[index] ?? 0) + 50,
      fixedCostMs: 100,
      costPerEntryMs: 1,
      degreesOfFreedom: 1,
      cells: 2,
      runs: 12,
    })),
  );
}

/** Writes a CSV table under its exact header: the fields a row leaves out are empty. */
function writeTable(
  directory: string,
  file: string,
  columns: readonly string[],
  rows: readonly Record<string, string | number>[],
): void {
  const table = new CsvTable(path.join(directory, file), columns);
  for (const row of rows) {
    table.writeRow(columns.map((column) => row[column] ?? ""));
  }
  table.close();
}

/** A directory of reports whose csv/ holds every table, small ones. */
function reports(label: string): string {
  const root = scratchDirectory(label);
  const csv = path.join(root, CSV_DIRECTORY_NAME);
  mkdirSync(csv, { recursive: true });
  writeTable(csv, "runs.csv", runsColumns(), runRows());
  writeTable(csv, "cells.csv", [...CELLS_COLUMNS], cellRows());
  writeTable(csv, "calls.csv", [...CALLS_COLUMNS], callRows());
  writeTable(csv, "receipts.csv", [...RECEIPTS_COLUMNS], receiptRows());
  writeTable(
    csv,
    "exit.csv",
    [...EXIT_COLUMNS],
    [
      exitRow("fabricated-value", "simulated", "committed", 5, 50),
      exitRow("off-plan-staging", "node", "aborted", 0.5, 80),
    ],
  );
  writeTable(
    csv,
    "extrapolation.csv",
    [...EXTRAPOLATION_COLUMNS],
    extrapolationRows(),
  );
  return root;
}

// ---- What the script wrote ----------------------------------------------------

function readTable(file: string): Record<string, string>[] {
  const [header, ...lines] = readFileSync(file, "utf8").split("\n");
  const columns = header?.split(",") ?? [];
  return lines
    .filter((line) => line !== "")
    .map((line) =>
      Object.fromEntries(
        columns.map((column, index) => [column, line.split(",")[index] ?? ""]),
      ),
    );
}

/** The first row of a table whose columns hold the given values. */
function rowOf(
  file: string,
  where: Readonly<Record<string, string>>,
): Record<string, string> {
  const row = readTable(file).find((held) =>
    Object.entries(where).every(([column, value]) => held[column] === value),
  );
  if (row === undefined) {
    throw new Error(`${file}: no row holds ${JSON.stringify(where)}`);
  }
  return row;
}

/** A field of a table of data as a number, and null where it is empty. */
function numberOrNone(field: string | undefined): number | null {
  return field === undefined || field === "" ? null : Number(field);
}

/** The width of a PNG file, in pixels: the fourth word of its header. */
function pngWidth(file: string): number {
  return readFileSync(file).readUInt32BE(16);
}

/** The pixels of a PNG of eight bits and four channels, as the function that reads one: the red, the green and the blue of the pixel at (x, y), y from the top. */
function pngPixels(
  file: string,
): (x: number, y: number) => readonly [number, number, number] {
  const bytes = readFileSync(file);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const held: Buffer[] = [];
  for (let at = 8; at < bytes.length; ) {
    const length = bytes.readUInt32BE(at);
    if (bytes.toString("latin1", at + 4, at + 8) === "IDAT") {
      held.push(bytes.subarray(at + 8, at + 8 + length));
    }
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(held));
  const stride = width * 4;
  const flat = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const line = y * (stride + 1) + 1;
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? flat[y * stride + i - 4] : 0;
      const over = y > 0 ? flat[(y - 1) * stride + i] : 0;
      const corner = y > 0 && i >= 4 ? flat[(y - 1) * stride + i - 4] : 0;
      const paeth = left + over - corner;
      const near = [
        Math.abs(paeth - left),
        Math.abs(paeth - over),
        Math.abs(paeth - corner),
      ];
      const filters = [
        0,
        left,
        over,
        (left + over) >> 1,
        near[0] <= near[1] && near[0] <= near[2]
          ? left
          : near[1] <= near[2]
            ? over
            : corner,
      ];
      flat[y * stride + i] =
        (raw[line + i] + (filters[raw[line - 1]] ?? 0)) & 255;
    }
  }
  return (x, y) => {
    const at = y * stride + x * 4;
    return [flat[at], flat[at + 1], flat[at + 2]];
  };
}

/**
 * The colour of an outcome committed, as its red, green and blue: the style
 * of the frames names a constant of the palette at that outcome, and the
 * constant names the colour. Read from the style, so that the pixels of a
 * marker are sought in the colour it is drawn with, whichever palette it is.
 */
function committedColour(): readonly [number, number, number] {
  const style = readFileSync(
    path.join(PACKAGE_ROOT, "scripts", "eval", "aresfig", "style.py"),
    "utf8",
  );
  const name = /^ {4}"committed": \(([A-Z_]+), "o"\),$/m.exec(style)?.[1];
  const colour =
    name === undefined
      ? undefined
      : new RegExp(`^${name} = "(#[0-9A-Fa-f]{6})"$`, "m").exec(style)?.[1];
  if (colour === undefined) {
    throw new Error(
      "the style of the frames declares no colour for an outcome committed",
    );
  }
  return [1, 3, 5].map((at) =>
    Number.parseInt(colour.slice(at, at + 2), 16),
  ) as unknown as [number, number, number];
}

/** Whether a pixel is of a colour, within the blur of the edge of its marker. */
function isOfColour(
  pixel: readonly [number, number, number],
  colour: readonly [number, number, number],
): boolean {
  return (
    Math.abs(pixel[0] - colour[0]) < 30 &&
    Math.abs(pixel[1] - colour[1]) < 30 &&
    Math.abs(pixel[2] - colour[2]) < 30
  );
}

/** The staging calls of each measured run of a ledger and a level, as its median: what the panel of the staging call pools. */
function stagingCalls(ledger: Cell["ledger"], level: Cell["level"]): number[] {
  return CELLS.filter(
    (cell) => cell.ledger === ledger && cell.level === level,
  ).flatMap((cell) =>
    cell.totals.map((_, index) => (ledger === "node" ? 40 : 10) + 10 + index),
  );
}

/** The tests need the Python of the figures: where it is not installed, they are skipped, as the campaign test skips its own. */
const describeWithTheEnvironment = existsSync(PLOT_PYTHON)
  ? describe
  : describe.skip;

describeWithTheEnvironment("The frames of the evaluation", () => {
  test.each(["legacy", "mixed"])(
    "phase panels do not draw unavailable timings as zero (%s CSV)",
    (schema) => {
      const root = scratchDirectory(schema);
      const csv = path.join(root, CSV_DIRECTORY_NAME);
      mkdirSync(csv, { recursive: true });
      const columns = runsColumns();
      const split = ["closureMs", "prepareMs", "verificationMs"];
      const rows = runRows().map((row) =>
        row.runIndex === 0 ? { ...row, verificationMs: "unavailable" } : row,
      );
      writeTable(
        csv,
        "runs.csv",
        schema === "legacy"
          ? columns.filter((name) => !split.includes(name))
          : columns,
        rows,
      );
      const result = render([
        "--report-dir",
        root,
        "--out-dir",
        root,
        "--frames",
        "cost",
        "--format",
        "png",
      ]);
      expect(result.status).toBe(0);
      const figures = path.join(root, "figures");
      const index = readFileSync(path.join(figures, "index.md"), "utf8");
      expect(index).toContain("omitted from phase panels, not counted as zero");
      const data = path.join(figures, "data", "cost-a-latency-simulated.csv");
      if (schema === "legacy") {
        expect(existsSync(data)).toBe(false);
      } else {
        const { runs, ms } = rowOf(data, {
          ledger: "simulated",
          level: "packed",
          entries: "100.0",
          series: "verification",
        });
        expect(runs).toBe("5");
        expect(numberOrNone(ms)).toBeCloseTo(203 * 0.04, 9);
      }
    },
  );

  test("one sample gives verifier and artifact points without intervals; no exit samples is a valid skip", () => {
    const root = scratchDirectory("one-sample");
    const csv = path.join(root, CSV_DIRECTORY_NAME);
    mkdirSync(csv, { recursive: true });
    writeTable(csv, "runs.csv", runsColumns(), [
      runRow(CELLS[0], "run-0", 0, 100),
    ]);
    writeTable(csv, "exit.csv", EXIT_COLUMNS, []);
    const result = render([
      "--report-dir",
      root,
      "--out-dir",
      root,
      "--frames",
      "exit",
      "--format",
      "png",
    ]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const index = readFileSync(path.join(root, "figures/index.md"), "utf8");
    expect(index).toContain("| exit | 2 of 3 | (c) |");
    expect(index).toContain("fewer than six runs at 10 entries");
  });

  test("an unexpected frame exception is indexed and returns a failing process status", () => {
    const root = reports("frame-error");
    // cspell:word runpy
    const script = [
      "import runpy, sys",
      "from unittest.mock import patch",
      "sys.path.insert(0, 'scripts/eval')",
      "renderer = runpy.run_path('scripts/eval/render-figures.py')",
      "with patch.dict(renderer['frames'].FRAMES, exit=lambda *_: 1 / 0):",
      "    sys.exit(renderer['main'](sys.argv[1:]))",
    ].join("\n");
    const result = spawnSync(
      PLOT_PYTHON,
      [
        "-c",
        script,
        "--report-dir",
        root,
        "--out-dir",
        root,
        "--frames",
        "exit",
      ],
      {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
        env: { PATH: process.env.PATH, MPLCONFIGDIR: MPLCONFIG },
      },
    );
    expect(result.stderr).toContain("exit: not drawn: ZeroDivisionError");
    expect(result.status).toBe(1);
    expect(readFileSync(path.join(root, "figures/index.md"), "utf8")).toContain(
      "none: not drawn, ZeroDivisionError",
    );
  });

  test("the script draws the three frames from the CSV tables, as a PDF and as a PNG of the width of the paper, with the numbers it drew in a table per panel, each the statistics of the measured runs of its cell; and the index names every panel", () => {
    const root = reports("all");
    const out = path.join(root, "output");

    const drawn = render(["--report-dir", root, "--out-dir", out]);

    expect(drawn.status).toBe(0);
    expect(drawn.stderr).toBe("");
    for (const frame of ["cost", "exit", "appendix"]) {
      expect(existsSync(path.join(out, "figures", `${frame}.pdf`))).toBe(true);
      expect(pngWidth(path.join(out, "figures", `${frame}.png`))).toBe(
        Math.round(FRAME_WIDTH_INCHES * PNG_DPI),
      );
    }
    const data = path.join(out, "figures", "data");
    const index = readFileSync(path.join(out, "figures", "index.md"), "utf8");
    for (const [frame, letter, slug] of PANELS) {
      expect(
        existsSync(path.join(data, `${frame}-${letter}-${slug}.csv`)),
      ).toBe(true);
      expect(index).toContain(`| ${frame} | (${letter}) ${slug} |`);
    }
    const coreFiles = readdirSync(data).filter(
      (name) => !/^cost-[g-k]-/.test(name),
    );
    expect(coreFiles).toHaveLength(PANELS.length);
    // The warm-ups are never drawn, and no cell pools with another asset.
    expect(index).toContain(
      `${CELLS.length} blocks, ${runRows().length - CELLS.length} runs.`,
    );

    // (a) of the cost: the latency end to end of a cell, with the interval
    // of its median and its coefficient of variation.
    const simulated = CELLS[1]?.totals ?? [];
    const total = rowOf(path.join(data, "cost-a-latency-simulated.csv"), {
      ledger: "simulated",
      level: "packed",
      entries: "100.0",
      series: "total",
    });
    expect(numberOrNone(total.ms)).toBeCloseTo(medianOf(simulated), 9);
    const interval = medianIntervalOf(simulated);
    expect(numberOrNone(total.low)).toBeCloseTo(interval?.low ?? -1, 9);
    expect(numberOrNone(total.high)).toBeCloseTo(interval?.high ?? -1, 9);
    expect(numberOrNone(total.cv)).toBeCloseTo(
      coefficientOfVariation(simulated) ?? -1,
      9,
    );
    expect(total.runs).toBe("6");
    for (const [series, share] of [
      ["closure", 0.02],
      ["prepare", 0.03],
      ["verification", 0.04],
    ] as const) {
      const band = rowOf(path.join(data, "cost-a-latency-simulated.csv"), {
        ledger: "simulated",
        level: "packed",
        entries: "100.0",
        series,
      });
      expect(numberOrNone(band.ms)).toBeCloseTo(medianOf(simulated) * share, 9);
    }
    const stage = rowOf(path.join(data, "cost-a-latency-simulated.csv"), {
      ledger: "simulated",
      level: "packed",
      entries: "100.0",
      series: "stage",
    });
    expect(numberOrNone(stage.ms)).toBeCloseTo(
      medianOf(simulated.map((value) => value * 0.2)),
      9,
    );
    // (b) of the cost: the baseline of the single operator on the local
    // node, a measurement under every level: the runs of every level at a
    // number of entries are pooled for it.
    const baseline = rowOf(path.join(data, "cost-b-latency-node.csv"), {
      level: "baseline",
      entries: "100.0",
    });
    const baselineRuns = CELLS.filter(
      (cell) => cell.ledger === "node" && cell.keys === 99,
    ).flatMap((cell) => cell.totals.map((value) => value * 2));
    expect(numberOrNone(baseline.ms)).toBeCloseTo(medianOf(baselineRuns), 9);
    expect(numberOrNone(baseline.low)).toBeCloseTo(
      medianIntervalOf(baselineRuns)?.low ?? -1,
      9,
    );
    // (a) and (b) of the exit: the time of the verifier and the sizes, at the packed level.
    const verification = rowOf(path.join(data, "exit-a-verifier-time.csv"), {
      ledger: "simulated",
      entries: "100.0",
      series: "verification",
    });
    expect(numberOrNone(verification.ms)).toBeCloseTo(12.5, 9);
    expect(numberOrNone(verification.low)).toBeCloseTo(10, 9);
    expect(numberOrNone(verification.high)).toBeCloseTo(15, 9);
    const views = rowOf(path.join(data, "exit-b-artifact-sizes.csv"), {
      ledger: "node",
      entries: "100.0",
      series: "views",
    });
    expect(numberOrNone(views.bytes)).toBeCloseTo(10_002.5, 9);
    // (a) of the appendix: the median staging call of each run, over the
    // runs of a level and a ledger; and the gas on the local node.
    const calls = stagingCalls("simulated", "packed");
    const call = rowOf(path.join(data, "appendix-a-staging-call.csv"), {
      ledger: "simulated",
      level: "packed",
    });
    expect(call.runs).toBe(String(calls.length));
    expect(numberOrNone(call.callMs)).toBeCloseTo(medianOf(calls), 9);
    expect(numberOrNone(call.low)).toBeCloseTo(
      medianIntervalOf(calls)?.low ?? -1,
      6,
    );
    const stagedCalls = stagingCalls("node", "packed");
    const staged = rowOf(path.join(data, "appendix-a-staging-call.csv"), {
      ledger: "node",
      level: "packed",
    });
    expect(numberOrNone(staged.callMs)).toBeCloseTo(medianOf(stagedCalls), 9);
    // The gas of a staging transaction on the local node: one receipt of
    // 5,000 gas and ten more per run, over the runs of the level.
    const gas = CELLS.filter(
      (cell) => cell.ledger === "node" && cell.level === "packed",
    ).flatMap((cell) => cell.totals.map((_, index) => 5000 + 10 * index));
    expect(numberOrNone(staged.stageGas)).toBeCloseTo(medianOf(gas), 6);
    expect(numberOrNone(staged.stageGasLow)).toBeCloseTo(
      medianIntervalOf(gas)?.low ?? -1,
      6,
    );
  });

  test("a table that is not there skips its panels, named in the index, and the frames are still written; and a format names the files", () => {
    const root = scratchDirectory("partial");
    const csv = path.join(root, CSV_DIRECTORY_NAME);
    mkdirSync(csv, { recursive: true });
    writeTable(csv, "runs.csv", runsColumns(), runRows());
    writeTable(csv, "cells.csv", [...CELLS_COLUMNS], cellRows());
    const figures = path.join(root, "figures");

    const drawn = render([
      "--report-dir",
      root,
      "--out-dir",
      root,
      "--format",
      "png",
    ]);

    expect(drawn.status).toBe(0);
    for (const frame of ["cost", "exit", "appendix"]) {
      expect(existsSync(path.join(figures, `${frame}.png`))).toBe(true);
      expect(existsSync(path.join(figures, `${frame}.pdf`))).toBe(false);
    }
    const index = readFileSync(path.join(figures, "index.md"), "utf8");
    expect(index).toContain(
      "| exit | (c) exit-table | every violation by committee",
    );
    expect(index).toContain("skipped: no table of the exit (csv/exit.csv)");
    expect(index).toContain(
      "no table of the extrapolation (extrapolation.csv)",
    );
    expect(index).toContain("no table of the calls (csv/calls.csv)");
    expect(index).toContain("| exit | 2 of 3 | (c) |");
    expect(
      existsSync(path.join(figures, "data", "exit-c-exit-table.csv")),
    ).toBe(false);
    expect(
      existsSync(path.join(figures, "data", "exit-b-artifact-sizes.csv")),
    ).toBe(true);
  });

  test("a cell that commits without the member at fault is drawn as committed; and one whose verifier was never called keeps its outcome, with no line to it, in the band of what never happened", () => {
    const root = reports("without-the-member");
    const untimed = exitRow(
      "silent-approve",
      "node",
      "without-the-member",
      0,
      0,
    );
    for (const column of [
      "detectionMsMedian",
      "detectionMsLow",
      "detectionMsHigh",
      "exitMsMedian",
      "exitMsLow",
      "exitMsHigh",
    ]) {
      untimed[column] = "";
    }
    writeTable(
      path.join(root, CSV_DIRECTORY_NAME),
      "exit.csv",
      [...EXIT_COLUMNS],
      [
        exitRow("off-plan-staging", "node", "aborted", 0.5, 80),
        exitRow("silent-prepare", "simulated", "without-the-member", 2, 60),
        untimed,
      ],
    );

    const drawn = render([
      "--report-dir",
      root,
      "--out-dir",
      root,
      "--frames",
      "exit",
      "--format",
      "png",
    ]);

    expect(drawn.status).toBe(0);
    expect(drawn.stderr).toBe("");
    const figures = path.join(root, "figures");
    const table = path.join(figures, "data", "exit-c-exit-table.csv");
    const timed = rowOf(table, { fault: "silent-prepare" });
    expect(timed.prescribed).toBe("without-the-member");
    expect(timed.outcome).toBe("committed");
    expect(numberOrNone(timed.exitMs)).toBe(60);
    const never = rowOf(table, { fault: "silent-approve" });
    expect(never.outcome).toBe("committed");
    expect(numberOrNone(never.exitMs)).toBeNull();
    expect(numberOrNone(never.detectionMs)).toBeNull();
    const index = readFileSync(path.join(figures, "index.md"), "utf8");
    expect(index).toContain(
      "no time to the outcome in 1 block: the verifier was never called there, and the outcome stands at never",
    );
    // The block that was never timed is the last row of the exit table, the
    // panel at the right of the frame, and its marker stands in the band of
    // what never happened, at the left of the times of its column. Over the
    // band of the height that holds the last row, from past the panels at
    // the left of the frame to the right edge, the only outcome committed is
    // that marker: no line of its colour runs from it over the times, and
    // the pixels of its colour stand over the width of one marker.
    const file = path.join(figures, "exit.png");
    const width = pngWidth(file);
    const height = readFileSync(file).readUInt32BE(20);
    const pixel = pngPixels(file);
    const committed: number[] = [];
    const colour = committedColour();
    for (let y = Math.round(height * 0.7); y < height; y++) {
      for (let x = Math.round(width * 0.36); x < width; x++) {
        if (isOfColour(pixel(x, y), colour)) {
          committed.push(x);
        }
      }
    }
    expect(committed.length).toBeGreaterThan(30);
    expect(Math.max(...committed) - Math.min(...committed)).toBeLessThan(40);
    expect(Math.max(...committed)).toBeLessThan(width * 0.8);
  });

  test("a directory whose csv/ holds no table is refused with the exit code 2, and so is an argument the script does not take", () => {
    const empty = scratchDirectory("empty");
    mkdirSync(path.join(empty, CSV_DIRECTORY_NAME), { recursive: true });
    const nothing = render(["--report-dir", empty]);
    expect(nothing.status).toBe(2);
    expect(nothing.stderr).toContain("no table can be read");

    const root = reports("arguments");
    expect(render(["--report-dir", root, "--frames", "nope"]).status).toBe(2);
    expect(render(["--report-dir", root, "--format", "jpg"]).status).toBe(2);
    expect(render(["--report-dir", root, "--frames", "cost,cost"]).status).toBe(
      2,
    );
    expect(render([]).status).toBe(2);
  });
});
