/*
 * The testbed around the reporter: the manifest beside the report of a cell
 * and the registry of the cells that finished, the software and the
 * hardware they record, the CSV tables of a directory of reports, the two
 * experiments as data, the decisions of the runner and its chunks, a cell
 * run through the reporter by the runner, and the figures. Every cell that
 * runs here is a small one; everything is written under a temporary
 * directory, which is removed again; nothing reaches the network.
 */

import { execFile, execFileSync, spawnSync } from "child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";

import {
  PACKAGE_ROOT,
  commandOnPath,
  forgeVersionOf,
  gitStateOf,
  readHardware,
  readSoftware,
  solcVersionOf,
} from "../utils/eval-environment";
import {
  EvalCellResultWithTimings,
  evalCellName,
  evalManifestFileName,
  filterByCellName,
  loggedRunsOf,
  readSweepJournal,
  RunLoad,
  variablesAsRun,
  writeManifest,
} from "../utils/eval-manifest";
import {
  appendRegistry,
  readRegistry,
  registryEntryOf,
  registryFileName,
} from "../utils/eval-registry";
import {
  CALLS_COLUMNS,
  CALLS_TABLE,
  CELLS_COLUMNS,
  CELLS_TABLE,
  CSV_DIRECTORY_NAME,
  CsvTable,
  EVENTS_COLUMNS,
  EVENTS_TABLE,
  EXIT_COLUMNS,
  EXIT_TABLE,
  ETH_USD,
  GAS_PRICE_GWEI,
  OPERATION_KINDS,
  RECEIPTS_COLUMNS,
  RECEIPTS_TABLE,
  RUNS_TABLE,
  SyncWriter,
  csvField,
  csvRow,
  faultOfVariables,
  formatTablesSummary,
  guardrailOfReport,
  listCellReports,
  parsePostProcessArguments,
  runsColumns,
  usdOf,
  writeCsvTables,
} from "../utils/eval-csv";
import {
  CAMPAIGN,
  EVAL_LEDGERS,
  EXIT_FAULTS,
  EXPERIMENTS,
  EXPERIMENT_1,
  EXPERIMENT_2,
  EXPERIMENT_3,
  EXPERIMENT_LEVELS,
  ExperimentDefinition,
  CampaignCellVariables,
  FaultOfACell,
  GridCell,
  ORACLE_TRACK,
  WAIT_SWEPT_FAULTS,
  WAITS_OF_THE_EXIT_SECONDS,
  bandOfEntries,
  campaignScenarioFactory,
  cellsOfGrid,
  experimentOf,
  ledgerOf,
  quorumOfCommittee,
  scopeEntriesOf,
} from "../utils/experiments";
import { EVAL_FAULTS, EVAL_WAIT_SECONDS } from "../utils/eval-faults";
import {
  DEFAULT_CHUNK_MINUTES,
  MAX_RUN_MS,
  TWIN_RUNS,
  assertDistinctNames,
  bandsOf,
  cellName,
  countCells,
  emptyState,
  estimateRunsMs,
  estimateSlotMs,
  exitCodeOf,
  formatChunkTable,
  formatDuration,
  interruptedSweeps,
  isSettled,
  measuredAlready,
  parseRunnerArguments,
  planProbe,
  planSweep,
  readState,
  recordOf,
  reporterCellRunner,
  reporterCellRunnerOf,
  runChunk,
  saveState,
  selectCells,
  stateFileName,
  withRecord,
  withSweep,
  workUnitsOf,
  CellRecord,
  CellRunner,
  ChunkBudget,
  ChunkReport,
  ExperimentState,
  RunChunkOptions,
  ScenarioFactoryIgnoredError,
  SweepPlan,
  SweepRecord,
} from "../utils/eval-runner";
import {
  EvalCellResult,
  EvalEnvVariables,
  EvalScenarioFactory,
  defaultScenarioFactory,
  evalReportFileName,
  GUARDRAIL_SKIPPED_BY_CALLER,
  runEvalCell,
  SweepSuspendedError,
} from "../utils/eval-reporter";
import { buildEvalScenario } from "../../../main/typescript/ledgers/eval-scenario";
import {
  medianIntervalOf,
  medianOf,
  percentileOf,
} from "../utils/eval-statistics";

/** The name under which a test puts a value in the environment of the process, to see whether a tool run for a manifest inherits it. */
const CANARY = "ARES_EVAL_CAMPAIGN_CANARY";

/** The commit of an example, forty hex digits. */
const COMMIT = "4f89b7e6fc2650ae94da9b8cfe69d4d64ab5d334";

/** The load of a run for the fixtures of the tests: a machine at rest. */
const LOAD = {
  atStart: [1.5, 1.25, 1.1] as const,
  atEnd: [1.5, 1.25, 1.1] as const,
  freeBytes: 8_000_000_000,
};

/** The temporary directories of a test, removed after it. */
let scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch) {
    rmSync(directory, { recursive: true, force: true });
  }
  scratch = [];
  delete process.env[CANARY];
});

/** A directory of the test, under the temporary directory of the system. */
function scratchDirectory(label: string): string {
  const directory = mkdtempSync(
    path.join(tmpdir(), `ares-eval-campaign-${label}-`),
  );
  scratch.push(directory);
  return directory;
}

/** A small cell, fast enough for the unit tier. */
function smallCell(
  overrides: Partial<EvalEnvVariables> = {},
): EvalEnvVariables {
  return {
    direction: "besu-to-fabric",
    keys: 3,
    contracts: 1,
    committeeSize: 1,
    quorumSize: 1,
    runs: 1,
    warmups: 0,
    seed: 1,
    conflicts: 0,
    abortAt: undefined,
    ...overrides,
  };
}

/** A tool of a test: a shell script of that name, that a PATH of the test holds. */
function writeTool(directory: string, name: string, script: string): void {
  const file = path.join(directory, name);
  writeFileSync(file, script);
  chmodSync(file, 0o755);
}

/** The commit of HEAD of the repository, as git gives it. */
function headOfRepository(): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
  }).trim();
}

/** The lines of a file of JSON lines, each parsed. */
function jsonLinesOf(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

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

/** A kind as a column of the counts names it: `escrow-call` as `escrowCall`, behind `ops`. */
function operationsColumn(kind: string): string {
  const camel = kind
    .split("-")
    .map((part, index) =>
      index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("");
  return `ops${camel.charAt(0).toUpperCase()}${camel.slice(1)}`;
}

// ---- The software and the hardware ------------------------------------------

describe("The software and the hardware a manifest records", () => {
  test("the commit and the state of the tree are read off what git printed: a status of one line or more is a dirty tree, an empty one a clean tree", () => {
    expect(gitStateOf(`${COMMIT}\n`, "")).toEqual({
      commit: COMMIT,
      dirty: false,
    });
    for (const status of [
      " M src/main/typescript/run.ts\n",
      "?? src/test/typescript/utils/new.ts\n",
      "D  src/gone.ts\n",
      "A  src/added.ts\n",
      "MM src/staged-and-modified.ts\n",
    ]) {
      expect(gitStateOf(`${COMMIT}\n`, status)).toEqual({
        commit: COMMIT,
        dirty: true,
      });
    }
    // A tree with no commit yet is still a tree git tells from nothing.
    expect(gitStateOf("", "?? everything\n")).toEqual({
      commit: null,
      dirty: true,
    });
    expect(gitStateOf("not a hash", "")).toEqual({
      commit: null,
      dirty: false,
    });
  });

  test("the version of forge and the versions of the compiler are read off what they printed", () => {
    expect(
      forgeVersionOf(
        "forge Version: 1.9.0-Homebrew\nCommit SHA: 6056c5845d34\nBuild Timestamp: 2026-11-02\n",
      ),
    ).toBe("1.9.0-Homebrew");
    expect(forgeVersionOf("")).toBeNull();
    expect(forgeVersionOf("   \n")).toBeNull();
    expect(solcVersionOf('{"Solidity":[{"version":"0.8.20"}]}\n')).toBe(
      "0.8.20",
    );
    // A project that resolves several compilers names them all.
    expect(
      solcVersionOf('{"Solidity":[{"version":"0.8.20"},{"version":"0.8.24"}]}'),
    ).toBe("0.8.20, 0.8.24");
    expect(solcVersionOf("{}")).toBeNull();
    expect(solcVersionOf("[]")).toBeNull();
    expect(solcVersionOf("forge: error")).toBeNull();
  });

  test("a tool is found on the PATH and run with the PATH alone: its versions are what it printed, and no other variable of the process reached it", () => {
    const tools = scratchDirectory("tools");
    const packageRoot = scratchDirectory("package");
    writeFileSync(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: "a-package-of-the-test", version: "9.9.9" }),
    );
    // Both tools print the canary back when they see it.
    writeTool(
      tools,
      "forge",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then',
        `  echo "forge Version: 9.9.9-test; saw [$${CANARY}]"`,
        'elif [ "$1" = "compiler" ]; then',
        '  echo \'{"Solidity":[{"version":"0.8.99"}]}\'',
        "fi",
        "",
      ].join("\n"),
    );
    writeTool(
      tools,
      "git",
      [
        "#!/bin/sh",
        'if [ "$1" = "rev-parse" ]; then',
        // Forty zeros after the canary, apart from the name of its variable.
        `  echo "$${CANARY}"0000000000000000000000000000000000000000`,
        'elif [ "$1" = "status" ]; then',
        "  printf ' M src/changed.ts\\n?? src/new.ts\\n'",
        "fi",
        "",
      ].join("\n"),
    );
    process.env[CANARY] = "leaked-";

    const software = readSoftware({
      path: tools,
      packageRoot,
      node: "v1.2.3",
    });

    expect(software).toEqual({
      node: "v1.2.3",
      package: { name: "a-package-of-the-test", version: "9.9.9" },
      // Forty zeros: the canary did not come before them.
      commit: "0".repeat(40),
      dirty: true,
      forge: "9.9.9-test; saw []",
      solc: "0.8.99",
    });
  });

  test("a tool that is not on the PATH is absent and nothing is run in its place; a tool that fails is absent too", () => {
    const tools = scratchDirectory("tools");
    const packageRoot = scratchDirectory("package");
    writeFileSync(path.join(packageRoot, "package.json"), "{}");
    let spawned = 0;
    const failing = (): string => {
      spawned += 1;
      throw new Error("nothing is on this PATH");
    };
    expect(
      readSoftware({ path: tools, packageRoot, run: failing, node: "v1" }),
    ).toEqual({
      node: "v1",
      package: { name: "", version: "" },
      commit: null,
      dirty: null,
      forge: null,
      solc: null,
    });
    expect(spawned).toBe(0);

    writeTool(tools, "forge", "#!/bin/sh\nexit 3\n");
    expect(
      readSoftware({ path: tools, packageRoot, run: failing, node: "v1" }),
    ).toMatchObject({ forge: null, solc: null });
    // Forge was asked, once for each of its two questions.
    expect(spawned).toBe(2);
  });

  test("on this repository the commit is that of HEAD, and the state of the tree is what git says of the package", () => {
    const software = readSoftware();
    expect(software.node).toBe(process.version);
    const manifest = JSON.parse(
      readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
    ) as { name: string; version: string };
    expect(software.package).toEqual({
      name: manifest.name,
      version: manifest.version,
    });
    expect(software.commit).toBe(headOfRepository());
    const status = execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=normal", "--", "."],
      { cwd: PACKAGE_ROOT, encoding: "utf8" },
    );
    expect(software.dirty).toBe(status.trim() !== "");
  });

  test("a command is the first executable file of that name on the PATH: a directory of that name, a file without the right to execute and an empty entry are passed over", () => {
    const first = scratchDirectory("path-first");
    const second = scratchDirectory("path-second");
    mkdirSync(path.join(first, "git"));
    writeTool(first, "forge", "#!/bin/sh\necho first\n");
    writeFileSync(path.join(second, "git"), "#!/bin/sh\necho second\n");
    chmodSync(path.join(second, "git"), 0o644);
    writeTool(second, "ls", "#!/bin/sh\necho second\n");
    const pathValue = ["", scratchDirectory("path-empty"), first, second].join(
      path.delimiter,
    );

    expect(commandOnPath("forge", pathValue)).toBe(path.join(first, "forge"));
    // A directory passes the test of the right to execute as every
    // searchable directory does; it is no command, and the file that has
    // no right to execute is none either.
    expect(commandOnPath("git", pathValue)).toBeNull();
    expect(commandOnPath("ls", pathValue)).toBe(path.join(second, "ls"));
    expect(commandOnPath("nothing-of-that-name", pathValue)).toBeNull();
    expect(commandOnPath("forge", "")).toBeNull();
  });

  test("the hardware names the platform, its release, the architecture, the processor and its count, and the memory", () => {
    const hardware = readHardware();
    expect(hardware.platform).toBe(process.platform);
    expect(hardware.arch).toBe(process.arch);
    expect(hardware.release).toEqual(expect.any(String));
    expect(hardware.cpuModel).toEqual(expect.any(String));
    expect(hardware.cpuCount).toBeGreaterThan(0);
    expect(hardware.totalMemoryBytes).toBeGreaterThan(0);
  });
});

// ---- The manifest -----------------------------------------------------------

describe("The manifest beside the report of a cell", () => {
  test("a cell writes its manifest beside its report: what was measured, on what, and every run with its start, its duration and the load of the machine as the reporter timed it, the warm-up included", async () => {
    const reportDir = scratchDirectory("manifest");
    const cell = (await runEvalCell(smallCell({ keys: 4 }), {
      runs: 2,
      warmups: 1,
      seed: 3,
      guardrail: false,
      reportDir,
      // However busy the machine is while the test runs, nothing is noted.
      maxLoad: Number.POSITIVE_INFINITY,
    })) as EvalCellResultWithTimings;

    // The reporter writes the manifest once it has written the report;
    // writing it again from the result gives the same file.
    const file = path.join(
      reportDir,
      "besu-to-fabric-K4-C1-N1-Q1.manifest.json",
    );
    expect(existsSync(file)).toBe(true);
    expect(await writeManifest(cell)).toBe(file);
    const manifest = JSON.parse(readFileSync(file, "utf8")) as {
      schemaVersion: number;
      variables: unknown;
      ledger: string;
      order: unknown;
      software: Record<string, unknown>;
      hardware: Record<string, unknown>;
      runs: {
        name: string;
        measured: boolean;
        startedAt: string;
        durationMs: number;
        status: string;
        load: RunLoad;
      }[];
      medianLoad1m: number | null;
      notes: string[];
    };
    expect(Object.keys(manifest)).toEqual([
      "schemaVersion",
      "variables",
      "ledger",
      "order",
      "software",
      "hardware",
      "runs",
      "medianLoad1m",
      "notes",
    ]);
    expect(manifest.schemaVersion).toBe(1);
    // The runs and the warm-ups are those the cell was given; its options
    // overrode the ones its variables named.
    expect(cell.variables).toMatchObject({ runs: 1, warmups: 0 });
    expect(manifest.variables).toEqual({
      ...cell.variables,
      runs: 2,
      warmups: 1,
    });
    expect(variablesAsRun(cell)).toEqual(manifest.variables);
    expect(manifest.ledger).toBe("simulated");
    expect(manifest.order).toEqual(cell.order);
    expect(manifest.software).toMatchObject({
      node: process.version,
      package: {
        name: "@hyperledger-cacti/cactus-plugin-ares-migration",
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      },
      commit: headOfRepository(),
    });
    // A tool is a version or an absence, never a field that is not there.
    for (const tool of ["forge", "solc"]) {
      expect(
        manifest.software[tool] === null ||
          (typeof manifest.software[tool] === "string" &&
            (manifest.software[tool] as string) !== ""),
      ).toBe(true);
    }
    expect(manifest.software.dirty).toEqual(expect.any(Boolean));
    expect(manifest.hardware).toMatchObject({
      platform: process.platform,
      arch: process.arch,
    });

    // Three runs under the names the operation log gives them, the warm-up
    // first, each as the reporter timed it. A run is the whole slot: it
    // began before its scenario was built and ended once its post-conditions
    // were checked, so it starts no later than its first line and lasts at
    // least as long as the log of the run says.
    const stem = "besu-to-fabric-K4-C1-N1-Q1";
    const timings = cell.runTimings ?? [];
    expect(timings.map((timing) => timing.name)).toEqual([
      `${stem}/warmup-0`,
      `${stem}/run-0`,
      `${stem}/run-1`,
    ]);
    expect(timings.map((timing) => timing.warmup)).toEqual([
      true,
      false,
      false,
    ]);
    expect(manifest.runs).toEqual(
      timings.map((timing) => ({
        name: timing.name,
        measured: !timing.warmup,
        startedAt: timing.startedAt,
        durationMs: timing.durationMs,
        status: timing.status,
        load: timing.load,
      })),
    );
    expect(manifest.runs.map((run) => [run.measured, run.status])).toEqual([
      [false, "committed"],
      [true, "committed"],
      [true, "committed"],
    ]);
    // The load of the machine: the three averages of the system at the
    // start of the slot of the run and at its end, and the memory the
    // machine had free at the start of the slot. The median of the
    // 1-minute load over the measured runs stands in the manifest, and
    // nothing is noted of a run under a threshold none reaches.
    for (const run of manifest.runs) {
      expect(run.load.atStart).toHaveLength(3);
      expect(run.load.atEnd).toHaveLength(3);
      for (const average of [...run.load.atStart, ...run.load.atEnd]) {
        expect(Number.isFinite(average) && average >= 0).toBe(true);
      }
      expect(run.load.freeBytes).toBeGreaterThan(0);
    }
    const measured = manifest.runs.filter((run) => run.measured);
    expect(manifest.medianLoad1m).toBe(
      medianOf(measured.map((run) => run.load.atStart[0] ?? 0)),
    );
    expect(manifest.notes).toEqual([]);
    const lines = jsonLinesOf(cell.operationLog ?? "");
    for (const run of manifest.runs) {
      expect(run.startedAt).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
      expect(run.durationMs).toBeGreaterThan(0);
      const own = lines.filter((line) => line.run === run.name);
      const first = own[0]?.timestamp as number;
      const last = own.at(-1)?.timestamp as number;
      expect(Date.parse(run.startedAt)).toBeLessThanOrEqual(first);
      expect(run.durationMs).toBeGreaterThanOrEqual(last - first);
    }
  });

  test("what the reporter observed of the runs as it ran them is written in place of what the log says", async () => {
    const reportDir = scratchDirectory("manifest");
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      reportDir,
    });
    const software = {
      node: "v0.0.0",
      package: { name: "none", version: "0" },
      commit: "0".repeat(40),
      dirty: false,
      forge: null,
      solc: null,
    };
    const hardware = {
      platform: "test",
      release: "0",
      arch: "test",
      cpuModel: null,
      cpuCount: 0,
      totalMemoryBytes: 0,
    };
    const timings = [
      {
        name: "besu-to-fabric-K3-C1-N1-Q1/run-0",
        warmup: false,
        startedAt: "2026-12-04T10:00:05.000Z",
        durationMs: 50,
        status: "committed" as const,
      },
      {
        name: "besu-to-fabric-K3-C1-N1-Q1/warmup-0",
        warmup: true,
        startedAt: "2026-12-04T10:00:00.000Z",
        durationMs: 900,
        status: "failed" as const,
      },
    ].map((timing) => ({ ...timing, load: LOAD }));

    const file = await writeManifest(cell, { timings, software, hardware });

    const manifest = JSON.parse(readFileSync(file ?? "", "utf8")) as {
      software: unknown;
      hardware: unknown;
      runs: unknown[];
    };
    // In the order in which they started, whoever reported them last.
    expect(manifest.runs).toEqual([
      {
        name: "besu-to-fabric-K3-C1-N1-Q1/warmup-0",
        measured: false,
        startedAt: "2026-12-04T10:00:00.000Z",
        durationMs: 900,
        status: "failed",
        load: LOAD,
      },
      {
        name: "besu-to-fabric-K3-C1-N1-Q1/run-0",
        measured: true,
        startedAt: "2026-12-04T10:00:05.000Z",
        durationMs: 50,
        status: "committed",
        load: LOAD,
      },
    ]);
    expect(manifest.software).toEqual(software);
    expect(manifest.hardware).toEqual(hardware);
  });

  test("a result that carries what the reporter observed of its runs has it written", async () => {
    const reportDir = scratchDirectory("manifest");
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      reportDir,
    });

    await writeManifest({
      ...cell,
      runTimings: [
        {
          name: "besu-to-fabric-K3-C1-N1-Q1/run-0",
          warmup: false,
          startedAt: "2026-12-04T10:00:00.000Z",
          durationMs: 7,
          status: "aborted" as const,
          load: LOAD,
        },
      ],
    });

    const manifest = JSON.parse(
      readFileSync(
        path.join(reportDir, evalManifestFileName(cell.variables)),
        "utf8",
      ),
    ) as { runs: unknown[] };
    expect(manifest.runs).toEqual([
      {
        name: "besu-to-fabric-K3-C1-N1-Q1/run-0",
        measured: true,
        startedAt: "2026-12-04T10:00:00.000Z",
        durationMs: 7,
        status: "aborted",
        load: LOAD,
      },
    ]);
  });

  test("a cell that wrote no report writes no manifest, though the reporter timed its runs; a cell that wrote a report and no operation log, and timed none of its runs, is an error rather than a manifest without its runs", async () => {
    const cell = (await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    })) as EvalCellResultWithTimings;
    expect(await writeManifest(cell)).toBeNull();
    expect([cell.reportPath, cell.operationLog]).toEqual([null, null]);
    // The reporter times the runs of a cell whether or not it writes the
    // report of the cell.
    expect(
      cell.runTimings?.map((timing) => [
        timing.name,
        timing.warmup,
        timing.status,
      ]),
    ).toEqual([["besu-to-fabric-K3-C1-N1-Q1/run-0", false, "committed"]]);

    // The same cell, said to have written a report, with nothing to read
    // its runs from. The report is said to be in a directory of its own, so
    // that nothing the writer does before it refuses lands in the package.
    const untimed = { ...cell };
    Reflect.deleteProperty(untimed, "runTimings");
    const refused = scratchDirectory("manifest-refused");
    await expect(
      writeManifest({
        ...untimed,
        reportPath: path.join(refused, "a-report.json"),
      }),
    ).rejects.toThrow(/wrote a report and no operation log/);
    expect(readdirSync(refused)).toEqual([]);
  });

  test("the manifest is JSON, indented, closed by a line feed, and written over the one before it", async () => {
    const reportDir = scratchDirectory("manifest");
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      reportDir,
    });
    const file = path.join(reportDir, evalManifestFileName(cell.variables));

    const first = await writeManifest(cell, {
      software: {
        node: "v0.0.0",
        package: { name: "none", version: "0" },
        commit: "0".repeat(40),
        dirty: false,
        forge: null,
        solc: null,
      },
    });
    const second = await writeManifest(cell);

    expect([first, second]).toEqual([file, file]);
    const text = readFileSync(file, "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.split("\n")[1]).toBe('  "schemaVersion": 1,');
    expect(
      (JSON.parse(text) as { software: { node: string } }).software.node,
    ).toBe(process.version);
  });

  test("a run that aborted is recorded aborted; one whose log holds neither its commit nor its abort is incomplete; a line that is not JSON is an error", async () => {
    const reportDir = scratchDirectory("manifest");
    const aborted = await runEvalCell(smallCell({ abortAt: "agree" }), {
      runs: 1,
      guardrail: false,
      reportDir,
    });
    const file = await writeManifest(aborted);
    const manifest = JSON.parse(readFileSync(file ?? "", "utf8")) as {
      runs: { status: string }[];
    };
    expect(manifest.runs.map((run) => run.status)).toEqual(["aborted"]);

    const cut = path.join(reportDir, "cut.operations.jsonl");
    writeFileSync(
      cut,
      `${[
        {
          seq: 1,
          timestamp: 1_000,
          run: "a-cell/run-0",
          kind: "phase-started",
        },
        {
          seq: 2,
          timestamp: 1_700,
          run: "a-cell/run-0",
          kind: "view-accepted",
        },
        {
          seq: 1,
          timestamp: 900,
          run: "a-cell/warmup-0",
          kind: "phase-started",
        },
        // The lines of the warm-up come after those of the run and the
        // last of them after the run's own last: the order of the file is
        // not the order of the starts.
        {
          seq: 2,
          timestamp: 1_100,
          run: "a-cell/warmup-0",
          kind: "commit-recorded",
        },
      ]
        .map((operation) => JSON.stringify(operation))
        .join("\n")}\n`,
    );
    expect(await loggedRunsOf(cut)).toEqual([
      {
        name: "a-cell/warmup-0",
        measured: false,
        startedAt: new Date(900).toISOString(),
        durationMs: 200,
        status: "committed",
      },
      {
        name: "a-cell/run-0",
        measured: true,
        startedAt: new Date(1_000).toISOString(),
        durationMs: 700,
        status: "incomplete",
      },
    ]);
    appendFileSync(cut, "{not json}\n");
    await expect(loggedRunsOf(cut)).rejects.toThrow(
      /cut\.operations\.jsonl holds a line that is not JSON/,
    );
    const nameless = path.join(reportDir, "nameless.operations.jsonl");
    writeFileSync(
      nameless,
      `${JSON.stringify({ seq: 1, timestamp: 1, kind: "phase-started" })}\n`,
    );
    await expect(loggedRunsOf(nameless)).rejects.toThrow(
      /without its run or its time/,
    );
    const empty = path.join(reportDir, "empty.operations.jsonl");
    writeFileSync(empty, "\n\n");
    expect(await loggedRunsOf(empty)).toEqual([]);
  });

  test("the files of a cell are named after it, and a filter takes the cells whose name holds its text, a whole name taking one cell", () => {
    const cell = experimentOf(1).cells[0] as CampaignCellVariables;
    // The smallest shape of the state: one contract of one holder.
    expect(evalCellName(cell)).toBe("besu-to-fabric-token-H1-K0-C1-N4-Q3");
    expect(evalManifestFileName(cell)).toBe(
      "besu-to-fabric-token-H1-K0-C1-N4-Q3.manifest.json",
    );
    const cells = experimentOf(1).cells.filter(
      (entry) => entry.ledger === "simulated",
    );
    // Every shape of the state runs at the three levels, and the name of a
    // cell at packed is the beginning of the names of the same shape at the
    // other two.
    expect(
      filterByCellName(cells, evalCellName, "token-H1000-K0-C1-N4-Q3"),
    ).toHaveLength(3);
    expect(
      filterByCellName(cells, evalCellName, "token-H10-K0-C1-N4-Q3"),
    ).toHaveLength(3);
    // A text that is the whole name of a cell takes that cell alone.
    expect(
      filterByCellName(
        cells,
        evalCellName,
        "besu-to-fabric-token-H1000-K0-C1-N4-Q3",
      ),
    ).toHaveLength(1);
    expect(
      filterByCellName(
        cells,
        evalCellName,
        "besu-to-fabric-token-H10-K0-C1-N4-Q3",
      ),
    ).toHaveLength(1);
    expect(filterByCellName(cells, evalCellName, "")).toHaveLength(21);
    expect(
      filterByCellName(cells, evalCellName, "no-cell-is-named-so"),
    ).toEqual([]);
  });
});

// ---- The registry -----------------------------------------------------------

describe("The registry of the cells that finished", () => {
  test("the reporter adds the line of a cell once its report is written, and a line written stays as it was when another is appended, by the reporter or by hand", async () => {
    const reportDir = scratchDirectory("registry");
    const first = await runEvalCell(smallCell({ keys: 3 }), {
      runs: 2,
      guardrail: false,
      reportDir,
    });
    const time = "2026-12-04T00:00:00.000Z";
    const registry = registryFileName(reportDir);
    expect(registry).toBe(path.join(reportDir, "registry.jsonl"));

    // The reporter wrote one line for the cell: the line of its result,
    // stamped with the moment and the commit it read then.
    const lineOfTheReporter = readRegistry(reportDir);
    expect(lineOfTheReporter).toHaveLength(1);
    expect({ ...lineOfTheReporter[0], time: "", commit: "" }).toEqual({
      ...registryEntryOf(first),
      time: "",
      commit: "",
    });
    expect(lineOfTheReporter[0]?.commit).toMatch(/^[0-9a-f]{40}$/);

    const entry = appendRegistry(first, { time, commit: COMMIT });

    expect(entry).toEqual({
      schemaVersion: 1,
      time,
      cell: "besu-to-fabric-K3-C1-N1-Q1",
      direction: "besu-to-fabric",
      asset: "oracle",
      ledger: "simulated",
      level: "packed",
      variables: { ...first.variables, runs: 2, warmups: 0 },
      report: "besu-to-fabric-K3-C1-N1-Q1.json",
      operationLog: "besu-to-fabric-K3-C1-N1-Q1.operations.jsonl",
      manifest: "besu-to-fabric-K3-C1-N1-Q1.manifest.json",
      measuredRuns: 2,
      median: first.median,
      commit: COMMIT,
    });
    // Appended to, never rewritten: the line of the reporter stays first.
    const afterTheSecond = readFileSync(registry, "utf8");
    expect(afterTheSecond).toBe(
      `${JSON.stringify(lineOfTheReporter[0])}\n${JSON.stringify(entry)}\n`,
    );

    const second = await runEvalCell(smallCell({ keys: 2 }), {
      runs: 1,
      guardrail: false,
      reportDir,
    });
    const entryOfTheSecond = appendRegistry(second, {
      time,
      commit: null,
      manifest: false,
    });
    expect(entryOfTheSecond).toMatchObject({
      cell: "besu-to-fabric-K2-C1-N1-Q1",
      manifest: null,
      commit: null,
      measuredRuns: 1,
    });
    // The reporter wrote its line for the second cell before the one by hand.
    expect(readFileSync(registry, "utf8")).toBe(
      `${afterTheSecond}${JSON.stringify(readRegistry(reportDir)[2])}\n${JSON.stringify(entryOfTheSecond)}\n`,
    );
    expect(readRegistry(reportDir).map((line) => line.cell)).toEqual([
      "besu-to-fabric-K3-C1-N1-Q1",
      "besu-to-fabric-K3-C1-N1-Q1",
      "besu-to-fabric-K2-C1-N1-Q1",
      "besu-to-fabric-K2-C1-N1-Q1",
    ]);
  });

  test("the line of a cell says its level and its ledger, and the simulated pair and packed when the variables name none; the reporter leaves one line for the cell that wrote its report, and a cell without a report adds nothing", async () => {
    const reportDir = scratchDirectory("registry");
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      reportDir,
    });
    expect(
      registryEntryOf({
        ...cell,
        variables: {
          ...cell.variables,
          migrationGranularity: "digest",
          ledger: "node",
        },
      }),
    ).toMatchObject({ level: "digest", ledger: "node" });
    expect(registryEntryOf(cell)).toMatchObject({
      level: "packed",
      ledger: "simulated",
      asset: "oracle",
    });
    // Exactly one line, the reporter's, for the one cell of the directory.
    expect(
      readRegistry(reportDir).map((line) => [line.cell, line.measuredRuns]),
    ).toEqual([["besu-to-fabric-K3-C1-N1-Q1", 1]]);

    // A cell without a report adds nothing, by hand or through the
    // reporter: given a directory, the reporter writes nothing of it there.
    const elsewhere = scratchDirectory("registry-of-no-report");
    const withoutReport = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
      reportDir: elsewhere,
    });
    expect(appendRegistry(withoutReport)).toBeNull();
    expect(existsSync(registryFileName(elsewhere))).toBe(false);
    expect(readRegistry(elsewhere)).toEqual([]);
    expect(readRegistry(reportDir)).toHaveLength(1);
  });

  test("the commit is read again when the caller gives none; a directory without a registry holds none", async () => {
    const reportDir = scratchDirectory("registry");
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      reportDir,
    });
    expect(appendRegistry(cell, { manifest: false })?.commit).toBe(
      headOfRepository(),
    );
    expect(readRegistry(scratchDirectory("no-registry"))).toEqual([]);
  });
});

// ---- CSV as RFC 4180 --------------------------------------------------------

describe("CSV as RFC 4180", () => {
  test.each([
    ["plain", "plain"],
    ["a,b", '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ["two\nlines", '"two\nlines"'],
    ["a\r\nb", '"a\r\nb"'],
    ["", ""],
    [null, ""],
    [undefined, ""],
    [12, "12"],
    [12.5, "12.5"],
    [31.686833999999862, "31.686833999999862"],
    [true, "true"],
    [false, "false"],
    [Number.NaN, ""],
    [Number.POSITIVE_INFINITY, ""],
    // What is written as JSON holds double quotes, so it is quoted and
    // each of them is written twice.
    [["a", "b"], '"[""a"",""b""]"'],
    [{ x: 1 }, '"{""x"":1}"'],
  ])(`the value %p is written as %p`, (value, expected) => {
    expect(csvField(value)).toBe(expected);
  });

  test("a row is its fields separated by commas and closed by a line feed", () => {
    expect(csvRow(["a", 1, null, "x,y"])).toBe('a,1,,"x,y"\n');
  });

  test("a table writes its header, then its rows; a row with another number of values than the table has columns is refused", () => {
    const file = path.join(scratchDirectory("csv-field"), "table.csv");
    const table = new CsvTable(file, ["a", "b"]);
    table.writeRow([1, "two"]);
    expect(() => table.writeRow([1])).toThrow(
      /2 values, one per column, and got 1/,
    );
    table.writeRow(["x,y", null]);
    table.close();
    expect(readFileSync(file, "utf8")).toBe('a,b\n1,two\n"x,y",\n');
    expect(table.rows).toBe(2);
  });

  test("a block the file takes in pieces reaches it whole, and a table of many blocks too", () => {
    const directory = scratchDirectory("csv-table");
    // Seven bytes at a time: less than a field, than a row, than a character
    // written on several bytes.
    const sevenBytesAtATime: SyncWriter = (fd, buffer, offset, length) =>
      writeSync(fd, buffer, offset, Math.min(7, length));
    const text = `caf\u00e9, "quoted" \u2014 ${"\u00e9".repeat(300)}`;
    const piecemeal = new CsvTable(
      path.join(directory, "piecemeal.csv"),
      ["text"],
      sevenBytesAtATime,
    );
    piecemeal.writeRow([text]);
    piecemeal.close();
    expect(readFileSync(piecemeal.file, "utf8")).toBe(
      `text\n"${text.replace(/"/g, '""')}"\n`,
    );

    const many = new CsvTable(path.join(directory, "many.csv"), ["n"]);
    const rows = 200_000;
    for (let index = 0; index < rows; index += 1) {
      many.writeRow([index]);
    }
    many.close();
    const lines = readFileSync(many.file, "utf8").split("\n");
    expect(lines).toHaveLength(rows + 2);
    expect(lines[rows]).toBe(String(rows - 1));
  });
});

// ---- The six tables --------------------------------------------------------

/** A run as a report holds it. */
type ReportRun = EvalCellResult["runs"][number];

/** The part of a report the tables read. */
interface Report {
  readonly meta: {
    readonly variables: EvalEnvVariables;
    readonly operationLog?: string;
  };
  readonly runs: readonly ReportRun[];
}

/** A cell on the simulated pair at digest, two measured runs after one warm-up. */
const TOKEN_DIGEST_CELL = "besu-to-fabric-token-H4-K0-C1-N1-Q1-digest";

/** A cell that is meant to abort, one measured run. */
const ABORT_CELL = "besu-to-fabric-K3-C1-N1-Q1-abort-agree";

/** The copy of the first cell on the node, under a name of the node. */
const NODE_CELL = `${TOKEN_DIGEST_CELL}-node`;

/** The name of a cell of the exit experiment as the reporter names its report, which is its name in a directory of reports. */
function faultCellName(variables: EvalEnvVariables): string {
  return evalReportFileName(variables).replace(/\.json$/, "");
}

/** A cell of the exit experiment whose member fabricated a value, on the committee of four: the fault-free cell it is measured against is the same one without the fault. */
const FABRICATED = faultCell(
  { id: "fabricated-value", faultyMembers: 1 },
  4,
  3,
);
const FABRICATED_CELL = faultCellName(FABRICATED);

/** The same cell without the fault: the reference of the overhead of the fault. */
const FAULT_FREE_CELL = faultCellName({ ...FABRICATED, fault: undefined });

/** A cell of the exit experiment whose writer delays a transaction past a wait of five seconds, on the node: the delay outlives the wait, and the runs abort. */
const LATE = faultCell(
  { id: "delayed-transaction", faultyMembers: 2, waitSeconds: 5 },
  7,
  5,
  "node",
);
const LATE_CELL = faultCellName(LATE);

/**
 * A cell of the exit experiment whose two members at fault never answer a
 * prepare, on the node.
 *
 * Changed on 2026-12-05: before, the cell ran at a wait of five seconds and
 * both runs aborted as prescribed on the budget of the prepare round; now
 * the round ends once its quorum is in, before the members at fault, the
 * last of the committee, are called: no wait takes a hand in it, and both
 * runs commit as prescribed without them.
 */
const SILENT = faultCell(
  { id: "silent-prepare", faultyMembers: 2 },
  7,
  5,
  "node",
);
const SILENT_CELL = faultCellName(SILENT);

/** A cell of the exit experiment whose writer delays a transaction, at a wait of one second, on the node. */
const DELAYED = faultCell(
  { id: "delayed-transaction", faultyMembers: 1, waitSeconds: 1 },
  7,
  5,
  "node",
);
const DELAYED_CELL = faultCellName(DELAYED);

/** What the copy on the node meters, by entry point of the escrow. */
const NODE_GAS = {
  prepare: 1_000,
  stage: 0,
  stageBatch: 2_000,
  claim: 0,
  approve: 3_000,
  commit: 4_000,
} as const;

/** The gas of each entry point of the escrow, as the columns of runs.csv name it. */
const GAS_COLUMNS = [
  "gasPrepare",
  "gasStage",
  "gasStageBatch",
  "gasClaim",
  "gasApprove",
  "gasCommit",
];

/** What the line of a log of the test says beyond what every line says. */
type Logged = Record<string, unknown>;

/** The lines of the operation log of a cell of the directory of the test. */
function logOf(reportDir: string, cell: string): Logged[] {
  return jsonLinesOf(path.join(reportDir, `${cell}.operations.jsonl`));
}

/** The report of a cell of the directory of the test. */
function reportOf(reportDir: string, cell: string): Report {
  return JSON.parse(
    readFileSync(path.join(reportDir, `${cell}.json`), "utf8"),
  ) as Report;
}

/**
 * A directory of three reports. Two are written by the reporter: a cell on
 * the simulated pair at digest (two measured runs after a warm-up) and a
 * cell meant to abort. The third is made from the first: the same runs
 * under a name of the node, with the gas a node meters and a kind of
 * operation no list knows, and a log with a receipt in gas, a refused call
 * whose refusal asks for quoting, and an event no list knows.
 */
async function reportDirectory(): Promise<string> {
  const reportDir = scratchDirectory("reports");
  await runEvalCell(
    smallCell({
      asset: "token",
      keys: 0,
      holdersPerContract: 4,
      migrationGranularity: "digest",
    }),
    { runs: 2, warmups: 1, seed: 1, guardrail: false, reportDir },
  );
  await runEvalCell(smallCell({ keys: 3, abortAt: "agree" }), {
    runs: 1,
    guardrail: false,
    reportDir,
  });

  const report = reportOf(reportDir, TOKEN_DIGEST_CELL);
  const onTheNode: Report = {
    ...report,
    meta: {
      ...report.meta,
      variables: { ...report.meta.variables, ledger: "node" },
      operationLog: `${NODE_CELL}.operations.jsonl`,
    },
    runs: report.runs.map((run, index) => ({
      ...run,
      costs: {
        ...run.costs,
        targetGasTotal: 10_000 + index,
        targetGasByMethod: { ...NODE_GAS },
      },
      // The single-operator baseline, which a cell on a node takes.
      baseline: {
        latencyMs: 12.5 + index,
        entries: 4,
        txCount: 4,
        gasTotal: 84_000,
        finalStateEqualsScope: true,
      },
      // The claims of the users after the run, apart from its costs: the
      // node meters the gas of their transactions.
      claims: { count: 4, refused: 0, totalMs: 8.6, gasTotal: 815_828 },
      operations: { ...run.operations, "future-kind": 2 },
    })),
  };
  writeFileSync(
    path.join(reportDir, `${NODE_CELL}.json`),
    JSON.stringify(onTheNode, null, 2),
  );
  const log = readFileSync(
    path.join(reportDir, `${TOKEN_DIGEST_CELL}.operations.jsonl`),
    "utf8",
  );
  const run = `${NODE_CELL}/run-0`;
  const appended: Logged[] = [
    {
      seq: 900_001,
      timestamp: 1_794_000_000_000,
      run,
      kind: "escrow-receipt",
      entryPoint: "stageBatch",
      transactionHash: "0xabc",
      status: "mined",
      gasUsed: 21_000,
      receiptMs: 12.5,
    },
    {
      seq: 900_002,
      timestamp: 1_794_000_000_001,
      run,
      kind: "escrow-call",
      method: "stage",
      member: null,
      durationMs: 3.5,
      outcome: "refused",
      refusal: 'not before 1,000 blocks: "final"',
    },
    {
      seq: 900_003,
      timestamp: 1_794_000_000_002,
      run,
      kind: "future-kind",
      memberId: "M9",
      note: 'a, "b"',
    },
    {
      seq: 900_004,
      timestamp: 1_794_000_000_003,
      run,
      kind: "future-kind",
      memberId: "M9",
    },
    {
      seq: 900_005,
      timestamp: 1_794_000_000_004,
      run,
      kind: "view-rejected",
      reason: "stale",
      members: ["M1", "M2"],
    },
  ];
  writeFileSync(
    path.join(reportDir, `${NODE_CELL}.operations.jsonl`),
    `${log.split(`${TOKEN_DIGEST_CELL}/`).join(`${NODE_CELL}/`)}${appended
      .map((line) => JSON.stringify(line))
      .join("\n")}\n`,
  );
  return reportDir;
}

/** A line of the log of a run of the fault cells of the tests: when the run logged it, and what it says beyond what every line says. */
interface TimedLine {
  /** In milliseconds after the run began to log. */
  readonly at: number;
  readonly line: Logged;
}

/** What a run of a fault cell of the tests cost, for its result in the report. */
interface RunFigures {
  readonly txCount: number;
  readonly writtenBytes: number;
  /** The gas of the run; that of a run the reporter wrote when omitted. */
  readonly gasTotal?: number;
  /** The reason of the abort of a run that aborted; that of a run the reporter wrote when omitted. */
  readonly abortReason?: string;
}

/** What the reporter measured of the fault of a run as the run ran: what the exit table reads under `fault` of the run. */
interface FaultSeen {
  /** Whether the run ended as the catalogue prescribes. */
  readonly asPrescribed: boolean;
  /** From the arrival of the fault to the first reaction of the run that marks it; null when the fault left no mark. */
  readonly detectionMs: number | null;
  /** From the arrival of the fault to the outcome; null when nothing of the fault arrived before the run was over. */
  readonly exitMs: number | null;
  /** What the members at fault spent in their own name on the escrow; null where the escrow hands over no receipt of theirs. */
  readonly faultyMemberTxCount: number | null;
  readonly faultyMemberGasTotal: number | null;
  /** The members the verifier named, in its order. */
  readonly blame: readonly string[];
  /** Whether they are exactly the members the catalogue says the verifier must name, and nobody else. */
  readonly blameExact: boolean;
  /** Whether the exit of the run is clean. */
  readonly cleanExit: boolean;
  /** For a call that never answers: whether the call of the member at fault was made at all. */
  readonly silentMemberCalled?: boolean;
}

/** One measured run of a fault cell of the tests: its outcome, the time of the whole run, what it cost, what the reporter saw of its fault, and the lines of its log. */
interface FaultRun {
  readonly outcome: "committed" | "aborted";
  /** The time of the whole run, in milliseconds. */
  readonly totalMs: number;
  readonly figures: RunFigures;
  readonly shown: FaultSeen;
  /** The lines of the run after its first, which says that it began; none when omitted. */
  readonly lines?: readonly TimedLine[];
}

/** When the runs of the fault cells of the tests began to log, in milliseconds since the epoch. */
const LOG_START_MS = 1_794_000_000_000;

/** The variables of a cell of the exit experiment as the campaign writes them: the shape of the reference cell at packed, on the committee given, with its fault. */
function faultCell(
  fault: FaultOfACell,
  committeeSize: number,
  quorumSize: number,
  ledger: "simulated" | "node" = "simulated",
): EvalEnvVariables & { readonly fault: FaultOfACell } {
  return {
    ...smallCell({
      asset: "token",
      keys: 0,
      contracts: 10,
      holdersPerContract: 100,
      committeeSize,
      quorumSize,
      runs: 3,
      ledger,
    }),
    fault,
  };
}

/**
 * Writes the report of a cell that ran with a fault, and the log of its
 * measured runs, into a directory of the test. The result of each run is
 * that of a run the reporter wrote with the same outcome, with the figures
 * of the test and with what the reporter is said to have measured of the
 * fault under `fault`: an aborted run left the escrow as it found it, and
 * a committed one holds the post-conditions of its level. Every run logs
 * that it began at its first millisecond.
 */
function writeFaultReport(
  reportDir: string,
  name: string,
  variables: EvalEnvVariables & { readonly fault: FaultOfACell },
  runs: readonly FaultRun[],
  templates: { readonly committed: ReportRun; readonly aborted: ReportRun },
): void {
  const results = runs.map(({ outcome, totalMs, figures, shown }) => {
    const template = templates[outcome];
    return {
      ...template,
      ...(outcome === "aborted"
        ? {
            abort: {
              phase: template.abort?.phase ?? "stage",
              reason: figures.abortReason ?? template.abort?.reason ?? "",
            },
          }
        : { abort: undefined }),
      postConditionsOfLevelHold: outcome === "committed",
      // An aborted run activated and committed nothing.
      transcript:
        outcome === "committed"
          ? template.transcript
          : { ...template.transcript, activationCount: 0, commitTxId: null },
      phaseLatencyMs: { ...template.phaseLatencyMs, total: totalMs },
      costs: {
        ...template.costs,
        targetTxCount: figures.txCount,
        targetWrittenBytes: figures.writtenBytes,
        targetGasTotal: figures.gasTotal ?? template.costs.targetGasTotal,
      },
      fault: {
        id: variables.fault.id,
        faultyMembers: variables.fault.faultyMembers,
        waitMs: (variables.fault.waitSeconds ?? 600) * 1_000,
        outcome,
        asPrescribed: shown.asPrescribed,
        ...(shown.silentMemberCalled === undefined
          ? {}
          : { silentMemberCalled: shown.silentMemberCalled }),
        detectionMs: shown.detectionMs,
        exitMs: shown.exitMs,
        txCount: figures.txCount,
        gasTotal: figures.gasTotal ?? template.costs.targetGasTotal,
        faultyMemberTxCount: shown.faultyMemberTxCount,
        faultyMemberGasTotal: shown.faultyMemberGasTotal,
        integrityPreserved: outcome === "committed",
        blame: shown.blame,
        blameExact: shown.blameExact,
        cleanExit: shown.cleanExit,
      },
    };
  });
  writeFileSync(
    path.join(reportDir, `${name}.json`),
    JSON.stringify({
      meta: {
        variables,
        operationLog: `${name}.operations.jsonl`,
        runs: runs.length,
        warmups: 0,
      },
      runs: results,
      guardrail: { skipped: true, reason: "the test turned it off" },
    }),
  );
  const lines = runs.flatMap(({ lines = [] }, index) =>
    [{ at: 0, line: { kind: "phase-started", phase: "agree" } }, ...lines].map(
      ({ at, line }, seq) =>
        JSON.stringify({
          seq: seq + 1,
          timestamp: LOG_START_MS + at,
          run: `${name}/run-${index}`,
          ...line,
        }),
    ),
  );
  writeFileSync(
    path.join(reportDir, `${name}.operations.jsonl`),
    `${lines.join("\n")}\n`,
  );
}

/**
 * Writes the report of a cell without a fault whose runs took the times
 * given, in milliseconds: the reference the runs of a fault are read
 * against. Each run is a run the reporter wrote that committed.
 */
function writeFaultFreeReport(
  reportDir: string,
  name: string,
  variables: EvalEnvVariables,
  totals: readonly number[],
  template: ReportRun,
): void {
  writeFileSync(
    path.join(reportDir, `${name}.json`),
    JSON.stringify({
      meta: {
        variables: { ...variables, runs: totals.length },
        operationLog: `${name}.operations.jsonl`,
        runs: totals.length,
        warmups: 0,
      },
      runs: totals.map((total, index) => ({
        ...template,
        runIndex: index,
        phaseLatencyMs: { ...template.phaseLatencyMs, total },
      })),
      guardrail: { skipped: true, reason: "the test turned it off" },
    }),
  );
  writeFileSync(
    path.join(reportDir, `${name}.operations.jsonl`),
    `${totals
      .map((_, index) =>
        JSON.stringify({
          seq: index + 1,
          timestamp: LOG_START_MS + index,
          run: `${name}/run-${index}`,
          kind: "phase-started",
          phase: "agree",
        }),
      )
      .join("\n")}\n`,
  );
}

/**
 * The directory of `reportDirectory`, with four cells of the exit
 * experiment beside its three, and the first without its fault: a member
 * that fabricated a value on the committee of four (two runs commit as
 * prescribed and one aborts); a writer that delays a transaction at a wait
 * of one second (one run commits under the delay and one aborts); a writer
 * that delays it past a wait of five seconds (both runs abort as
 * prescribed); and two members whose prepare never answers (both runs
 * commit as prescribed, without them: the rounds of the escrow end at their
 * quorum before the members at fault are called), the last three on the
 * node, where the runs cost gas. The cell without its fault took 800, 820
 * and 840 milliseconds: the reference of the overhead of the fault.
 *
 * Changed on 2026-12-05: before, the cell of the silent prepare ran at a
 * wait of five seconds and both its runs aborted as prescribed on the
 * budget of the prepare round; the cell of the delay past the wait of five
 * seconds stands where it did for a cell whose runs all abort at a wait.
 */
async function exitDirectory(): Promise<string> {
  const reportDir = await reportDirectory();
  const templates = {
    committed: reportOf(reportDir, TOKEN_DIGEST_CELL).runs[0] as ReportRun,
    aborted: reportOf(reportDir, ABORT_CELL).runs[0] as ReportRun,
  };
  writeFaultFreeReport(
    reportDir,
    FAULT_FREE_CELL,
    { ...FABRICATED, fault: undefined },
    [800, 820, 840],
    templates.committed,
  );
  writeFaultReport(
    reportDir,
    FABRICATED_CELL,
    FABRICATED,
    [
      {
        outcome: "committed",
        totalMs: 900,
        figures: { txCount: 12, writtenBytes: 4_800 },
        shown: {
          asPrescribed: true,
          detectionMs: 120,
          exitMs: 700,
          faultyMemberTxCount: 3,
          // The simulated pair hands over no receipt with its gas.
          faultyMemberGasTotal: null,
          blame: ["M4"],
          blameExact: true,
          cleanExit: true,
        },
        lines: [
          // The log says the fault was seen at another time than the
          // reporter did: the table holds what the reporter measured, and
          // reads no time off a log.
          {
            at: 50,
            line: {
              kind: "view-rejected",
              readerId: "M4",
              reason: "view-root-mismatch",
            },
          },
        ],
      },
      {
        // The verifier named nobody: the blame is not as prescribed.
        outcome: "committed",
        totalMs: 950,
        figures: { txCount: 12, writtenBytes: 4_800 },
        shown: {
          asPrescribed: true,
          detectionMs: 150,
          exitMs: 750,
          faultyMemberTxCount: 3,
          faultyMemberGasTotal: null,
          blame: [],
          blameExact: false,
          cleanExit: true,
        },
      },
      {
        // A run that aborts, where the fault prescribes a commit, and
        // leaves the escrow otherwise than an abort must.
        outcome: "aborted",
        totalMs: 400,
        figures: {
          txCount: 5,
          writtenBytes: 2_000,
          abortReason: "budget-exhausted",
        },
        shown: {
          asPrescribed: false,
          detectionMs: 100,
          exitMs: 300,
          faultyMemberTxCount: 1,
          faultyMemberGasTotal: null,
          blame: ["M4"],
          blameExact: true,
          cleanExit: false,
        },
      },
    ],
    templates,
  );
  writeFaultReport(
    reportDir,
    LATE_CELL,
    LATE,
    [
      {
        outcome: "aborted",
        totalMs: 5_100,
        figures: {
          txCount: 4,
          writtenBytes: 700,
          gasTotal: 90_000,
          abortReason: "budget-exhausted",
        },
        shown: {
          asPrescribed: true,
          detectionMs: 5_010,
          exitMs: 5_090,
          // A receipt the escrow handed over in the name of a member at
          // fault: the table's median is read over the runs that have one.
          faultyMemberTxCount: 2,
          faultyMemberGasTotal: 12_000,
          blame: [],
          blameExact: true,
          cleanExit: true,
        },
        lines: [
          {
            at: 5_010,
            line: {
              kind: "escrow-call",
              method: "stage",
              member: null,
              durationMs: 5_010,
              outcome: "expired",
            },
          },
          {
            at: 5_012,
            line: { kind: "aborted", reason: "budget-exhausted" },
          },
        ],
      },
      {
        // A run whose members at fault spent nothing the escrow handed a
        // receipt of.
        outcome: "aborted",
        totalMs: 5_000,
        figures: {
          txCount: 4,
          writtenBytes: 700,
          gasTotal: 91_000,
          abortReason: "budget-exhausted",
        },
        shown: {
          asPrescribed: true,
          detectionMs: 4_990,
          exitMs: 4_980,
          faultyMemberTxCount: null,
          faultyMemberGasTotal: null,
          blame: [],
          blameExact: true,
          cleanExit: true,
        },
      },
    ],
    templates,
  );
  writeFaultReport(
    reportDir,
    SILENT_CELL,
    SILENT,
    [
      {
        outcome: "committed",
        totalMs: 700,
        figures: {
          txCount: 12,
          writtenBytes: 4_800,
          gasTotal: 90_000,
        },
        shown: {
          asPrescribed: true,
          silentMemberCalled: false,
          // The fault entered no run: it is dated by nothing.
          detectionMs: null,
          exitMs: null,
          // The members at fault were not asked: they spent nothing.
          faultyMemberTxCount: 0,
          faultyMemberGasTotal: 0,
          blame: [],
          blameExact: true,
          cleanExit: true,
        },
        lines: [
          // The prepare round ended at its quorum, without the members at
          // fault: no prepare of theirs is in the log.
          {
            at: 300,
            line: {
              kind: "escrow-prepared",
              cStarDigest: `0x${"aa".repeat(32)}`,
              dStarDigest: `0x${"bb".repeat(32)}`,
              leafCount: 1_000,
              depth: 10,
            },
          },
        ],
      },
      {
        outcome: "committed",
        totalMs: 720,
        figures: {
          txCount: 12,
          writtenBytes: 4_800,
          gasTotal: 91_000,
        },
        shown: {
          asPrescribed: true,
          silentMemberCalled: false,
          detectionMs: null,
          exitMs: null,
          faultyMemberTxCount: 0,
          faultyMemberGasTotal: 0,
          blame: [],
          blameExact: true,
          cleanExit: true,
        },
      },
    ],
    templates,
  );
  writeFaultReport(
    reportDir,
    DELAYED_CELL,
    DELAYED,
    [
      {
        outcome: "committed",
        totalMs: 800,
        figures: {
          txCount: 1_004,
          writtenBytes: 400_000,
          gasTotal: 2_000_000,
        },
        shown: {
          // Either outcome is as prescribed for a fault the wait decides.
          asPrescribed: true,
          // The delay leaves no mark when the run commits under it.
          detectionMs: null,
          exitMs: 500,
          faultyMemberTxCount: 1,
          faultyMemberGasTotal: 20_000,
          blame: [],
          blameExact: true,
          cleanExit: true,
        },
        lines: [
          // A line of the staging call the writer delayed, at a time the
          // reporter did not measure: the run was not seen to detect the
          // fault, and the table says so.
          {
            at: 600,
            line: {
              kind: "escrow-call",
              method: "stage",
              member: null,
              durationMs: 600,
              outcome: "answered",
            },
          },
        ],
      },
      {
        outcome: "aborted",
        totalMs: 1_010,
        figures: {
          txCount: 500,
          writtenBytes: 200_000,
          gasTotal: 1_000_000,
          abortReason: "budget-exhausted",
        },
        shown: {
          asPrescribed: true,
          detectionMs: 1_005,
          exitMs: 1_000,
          faultyMemberTxCount: 1,
          faultyMemberGasTotal: 30_000,
          blame: [],
          blameExact: true,
          cleanExit: true,
        },
      },
    ],
    templates,
  );
  return reportDir;
}

/** A report of a cell with a fault, read as a table of the test: its header and a row per line. */
function exitTable(reportDir: string): ReturnType<typeof readTable> {
  return readTable(path.join(reportDir, CSV_DIRECTORY_NAME, EXIT_TABLE));
}

describe("The six tables of a directory of reports", () => {
  test("the reports and their logs become six tables under csv/, with their columns in a fixed order and a header, and nothing else in the directory", async () => {
    const reportDir = await reportDirectory();

    const tables = await writeCsvTables({ reportDir });

    const directory = path.join(reportDir, CSV_DIRECTORY_NAME);
    expect(tables.directory).toBe(directory);
    expect(readdirSync(directory).sort()).toEqual([
      "calls.csv",
      "cells.csv",
      "events.csv",
      "exit.csv",
      "receipts.csv",
      "runs.csv",
    ]);
    // The reports are taken by name.
    expect(tables.cells.map((cell) => cell.cell)).toEqual([
      ABORT_CELL,
      TOKEN_DIGEST_CELL,
      NODE_CELL,
    ]);
    expect(tables.cells.map((cell) => [cell.ledger, cell.exit])).toEqual([
      ["simulated", 0],
      ["simulated", 0],
      ["node", 0],
    ]);
    const runs = readTable(path.join(directory, RUNS_TABLE));
    expect(runs.header).toEqual(runsColumns(["future-kind"]));
    expect(readTable(path.join(directory, CALLS_TABLE)).header).toEqual([
      ...CALLS_COLUMNS,
    ]);
    expect(readTable(path.join(directory, RECEIPTS_TABLE)).header).toEqual([
      ...RECEIPTS_COLUMNS,
    ]);
    expect(readTable(path.join(directory, EVENTS_TABLE)).header).toEqual([
      ...EVENTS_COLUMNS,
    ]);
    expect(readTable(path.join(directory, CELLS_TABLE)).header).toEqual([
      ...CELLS_COLUMNS,
    ]);
    // A directory without a fault holds the header of the exit table alone.
    expect(exitTable(reportDir)).toEqual({
      header: [...EXIT_COLUMNS],
      rows: [],
    });
    // A raw file: a header, one row per line, a line feed at the end of each.
    expect(readFileSync(path.join(directory, RECEIPTS_TABLE), "utf8")).toMatch(
      /^[^\r\n]+\n([^\r\n]*\n)+$/,
    );
  });

  test("every line of every log is one row of one table: a call, a receipt, or an event; and the counts returned are those of the tables", async () => {
    const reportDir = await reportDirectory();
    const directory = path.join(reportDir, CSV_DIRECTORY_NAME);

    const tables = await writeCsvTables({ reportDir });

    const calls = readTable(path.join(directory, CALLS_TABLE)).rows;
    const receipts = readTable(path.join(directory, RECEIPTS_TABLE)).rows;
    const events = readTable(path.join(directory, EVENTS_TABLE)).rows;
    const runs = readTable(path.join(directory, RUNS_TABLE)).rows;
    const callKinds: readonly string[] = [
      "escrow-call",
      "reader-call",
      "anchor-call",
    ];
    for (const cell of [ABORT_CELL, TOKEN_DIGEST_CELL, NODE_CELL]) {
      const lines = logOf(reportDir, cell);
      const isA = (kinds: readonly string[]): number =>
        lines.filter((line) => kinds.includes(line.kind as string)).length;
      const expected = {
        cell,
        ledger: cell === NODE_CELL ? "node" : "simulated",
        runs: reportOf(reportDir, cell).runs.length,
        calls: isA(callKinds),
        receipts: isA(["escrow-receipt"]),
        events: lines.length - isA(callKinds) - isA(["escrow-receipt"]),
        exit: 0,
      };
      expect(tables.cells.find((entry) => entry.cell === cell)).toEqual(
        expected,
      );
      // Counted off the tables themselves: a cell without a fault has no
      // row in the exit table.
      expect({
        cell,
        ledger: cell === NODE_CELL ? "node" : "simulated",
        runs: runs.filter((row) => row.cell === cell).length,
        calls: calls.filter((row) => row.cell === cell).length,
        receipts: receipts.filter((row) => row.cell === cell).length,
        events: events.filter((row) => row.cell === cell).length,
        exit: 0,
      }).toEqual(expected);
      // Every row names its run under the name of its cell.
      for (const row of [...calls, ...receipts, ...events]) {
        if (row.cell === cell) {
          expect(row.run.startsWith(`${cell}/`)).toBe(true);
        }
      }
    }
    // The count of a kind in a report is the number of the lines of that
    // kind under the names of the measured runs; the warm-up runs are in
    // the log, with as many lines as a measured run, and in no report.
    for (const cell of [ABORT_CELL, TOKEN_DIGEST_CELL]) {
      const report = reportOf(reportDir, cell);
      const measured = new Set(
        report.runs.map((_, index) => `${cell}/run-${index}`),
      );
      const lines = logOf(reportDir, cell);
      for (const kind of OPERATION_KINDS) {
        const counted = report.runs.reduce(
          (sum, run) => sum + (run.operations[kind] ?? 0),
          0,
        );
        expect(
          lines.filter(
            (line) => line.kind === kind && measured.has(String(line.run)),
          ).length,
        ).toBe(counted);
      }
      const warmupLines = lines.filter((line) =>
        /\/warmup-\d+$/.test(String(line.run)),
      );
      const ofRunZero = lines.filter(
        (line) => line.run === `${cell}/run-0`,
      ).length;
      expect(warmupLines.length).toBe(
        cell === TOKEN_DIGEST_CELL ? ofRunZero : 0,
      );
    }
  });

  test("a row of runs.csv is one measured run: its cell, its run, its variables, its figures, and the count of its operations by kind; a warm-up run has none", async () => {
    const reportDir = await reportDirectory();
    await writeCsvTables({ reportDir });
    const directory = path.join(reportDir, CSV_DIRECTORY_NAME);
    const runs = readTable(path.join(directory, RUNS_TABLE));

    // Three cells, five measured runs; no warm-up among them.
    expect(runs.rows.map((row) => row.run)).toEqual([
      `${ABORT_CELL}/run-0`,
      `${TOKEN_DIGEST_CELL}/run-0`,
      `${TOKEN_DIGEST_CELL}/run-1`,
      `${NODE_CELL}/run-0`,
      `${NODE_CELL}/run-1`,
    ]);
    const report = reportOf(reportDir, TOKEN_DIGEST_CELL);
    report.runs.forEach((run, index) => {
      const row = runs.rows.find(
        (entry) => entry.run === `${TOKEN_DIGEST_CELL}/run-${index}`,
      ) as Record<string, string>;
      expect(row).toMatchObject({
        cell: TOKEN_DIGEST_CELL,
        runIndex: String(index),
        status: "committed",
        direction: "besu-to-fabric",
        asset: "token",
        keys: "0",
        contracts: "1",
        holdersPerContract: "4",
        committeeSize: "1",
        quorumSize: "1",
        migrationGranularity: "digest",
        runs: "2",
        warmups: "1",
        seed: "1",
        conflicts: "0",
        abortAt: "",
        // A cell that runs without a fault leaves the three columns empty.
        fault: "",
        faultyMembers: "",
        waitSeconds: "",
        ledger: "simulated",
        keyCount: String(run.throughputs.keyCount),
        stagedTxCount: String(run.throughputs.stagedTxCount),
        keysPerSecond: String(run.throughputs.keysPerSecond),
        targetTxCount: String(run.costs.targetTxCount),
        targetWrittenBytes: String(run.costs.targetWrittenBytes),
        sourceSeedTxCount: String(run.costs.sourceSeedTxCount),
        // The simulated pair meters no gas: its cells leave the gas empty,
        // and the price of it with the gas.
        targetGasTotal: "",
        targetGasTotalUsd: "",
        // A cell at digest claims nothing: the claims are those of packed
        // digest alone, and their gas is metered on the node alone.
        claimCount: String(run.claims.count),
        claimRefused: String(run.claims.refused),
        claimTotalMs: String(run.claims.totalMs),
        claimGasTotal: "",
        claimGasTotalUsd: "",
        judgeVerificationMs: String(run.judge.verificationMs),
        judgeBlameMs: String(run.judge.blameMs),
        viewJsonBytes: String(run.artifactSizes.viewJsonBytes),
        perKeyProofBytesAvg: String(run.artifactSizes.perKeyProofBytesAvg),
        perKeyProofBytesMax: String(run.artifactSizes.perKeyProofBytesMax),
        evidenceJsonBytes: String(run.artifactSizes.evidenceJsonBytes),
        opsPhaseStarted: String(run.operations["phase-started"]),
        opsEscrowCall: String(run.operations["escrow-call"]),
        opsEscrowReceipt: String(run.operations["escrow-receipt"]),
      });
      for (const column of GAS_COLUMNS) {
        expect(row[column]).toBe("");
      }
      for (const [phase, ms] of Object.entries(run.phaseLatencyMs)) {
        expect(row[`${phase}Ms`]).toBe(String(ms));
      }
      for (const kind of OPERATION_KINDS) {
        expect(row[operationsColumn(kind)]).toBe(
          String(run.operations[kind] ?? 0),
        );
      }
    });
    expect(runs.rows[0]).toMatchObject({
      cell: ABORT_CELL,
      run: `${ABORT_CELL}/run-0`,
      status: "aborted",
      abortAt: "agree",
      asset: "oracle",
      migrationGranularity: "packed",
      ledger: "simulated",
    });
  });

  test("a cell on the node carries its gas by entry point, the price in USD beside each gas, its claims, its ledger, and a kind of operation no list knows as a column after the known ones", async () => {
    const reportDir = await reportDirectory();
    await writeCsvTables({ reportDir });
    const runs = readTable(
      path.join(reportDir, CSV_DIRECTORY_NAME, RUNS_TABLE),
    );

    const known = runsColumns();
    expect(runs.header.slice(0, known.length)).toEqual(known);
    expect(runs.header).toHaveLength(known.length + 1);
    expect(runs.header.at(-1)).toBe("opsFutureKind");
    runs.rows
      .filter((row) => row.cell === NODE_CELL)
      .forEach((row, index) => {
        expect(row).toMatchObject({
          ledger: "node",
          targetGasTotal: String(10_000 + index),
          targetGasTotalUsd: String(usdOf(10_000 + index)),
          gasPrepare: "1000",
          gasStage: "0",
          gasStageBatch: "2000",
          gasClaim: "0",
          gasApprove: "3000",
          gasCommit: "4000",
          claimCount: "4",
          claimRefused: "0",
          claimTotalMs: "8.6",
          claimGasTotal: "815828",
          claimGasTotalUsd: String(usdOf(815_828)),
          baselineLatencyMs: String(12.5 + index),
          baselineEntries: "4",
          baselineTxCount: "4",
          baselineGasTotal: "84000",
          baselineGasTotalUsd: String(usdOf(84_000)),
          baselineFinalStateEqualsScope: "true",
          opsFutureKind: "2",
        });
      });
    // The other cells leave the column empty, as a count they do not have,
    // and the columns of the baseline too: a run on the simulated pair
    // takes none.
    for (const row of runs.rows.filter((entry) => entry.cell !== NODE_CELL)) {
      expect(row.opsFutureKind).toBe("0");
      expect(row.baselineLatencyMs).toBe("");
      expect(row.baselineFinalStateEqualsScope).toBe("");
      expect(row.baselineGasTotalUsd).toBe("");
    }
    // Each gas is followed by its price, and the claims stand after the
    // entry points of the escrow and before the verifier; the baseline
    // comes after the artifacts and before the operations.
    expect(runsColumns()).toEqual(
      expect.arrayContaining([
        "targetGasTotal",
        "targetGasTotalUsd",
        "sourceSeedTxCount",
        "gasCommit",
        "claimCount",
        "claimRefused",
        "claimTotalMs",
        "claimGasTotal",
        "claimGasTotalUsd",
        "judgeVerificationMs",
        "evidenceJsonBytes",
        "baselineLatencyMs",
        "baselineEntries",
        "baselineTxCount",
        "baselineGasTotal",
        "baselineGasTotalUsd",
        "baselineFinalStateEqualsScope",
        "opsPhaseStarted",
      ]),
    );
  });

  test("a cost in USD is the gas at the two prices of the evaluation, a million gas at 7.05 cents, and empty for no gas; the figures of a run are each beside the gas they price", () => {
    expect([GAS_PRICE_GWEI, ETH_USD]).toEqual([0.047, 1_500]);
    // A million gas at 0.047 gwei is 0.000047 ether, 7.05 cents at 1,500
    // dollars an ether; no digit of the noise of the product reaches the
    // table.
    expect([
      usdOf(1_000_000),
      usdOf(1_000_000_000),
      usdOf(84_000),
      usdOf(0),
      usdOf(null),
      usdOf(undefined),
      usdOf(Number.NaN),
    ]).toEqual([0.0705, 70.5, 0.005922, 0, null, null, null]);
    const header = runsColumns();
    const at = (column: string): number => header.indexOf(column);
    expect(at("targetGasTotalUsd")).toBe(at("targetGasTotal") + 1);
    expect(at("claimGasTotalUsd")).toBe(at("claimGasTotal") + 1);
    expect(at("baselineGasTotalUsd")).toBe(at("baselineGasTotal") + 1);
    // The gas by entry point of the escrow has no price of its own: the
    // run has one.
    expect(header.filter((column) => column.endsWith("Usd"))).toEqual([
      "targetGasTotalUsd",
      "claimGasTotalUsd",
      "baselineGasTotalUsd",
    ]);
  });

  test("a row of calls.csv is one call to a ledger port, quoted as RFC 4180 asks when its refusal holds a comma and a double quote; a warm-up call is a row", async () => {
    const reportDir = await reportDirectory();
    await writeCsvTables({ reportDir });
    const directory = path.join(reportDir, CSV_DIRECTORY_NAME);
    const calls = readTable(path.join(directory, CALLS_TABLE));

    const refused = calls.rows.find(
      (row) => row.outcome === "refused",
    ) as Record<string, string>;
    expect(refused).toEqual({
      cell: NODE_CELL,
      run: `${NODE_CELL}/run-0`,
      kind: "escrow-call",
      method: "stage",
      member: "",
      durationMs: "3.5",
      outcome: "refused",
      refusal: 'not before 1,000 blocks: "final"',
      failure: "",
      evidence: "",
    });
    // In the file: quoted, the double quote written twice.
    expect(readFileSync(path.join(directory, CALLS_TABLE), "utf8")).toContain(
      ',"not before 1,000 blocks: ""final""",,\n',
    );
    for (const row of calls.rows) {
      expect(["escrow-call", "reader-call", "anchor-call"]).toContain(row.kind);
      expect(row.durationMs).toMatch(/^\d/);
    }
    // The calls of the warm-up run are rows, under its own name.
    expect(
      calls.rows.some((row) => row.run === `${TOKEN_DIGEST_CELL}/warmup-0`),
    ).toBe(true);
    const read = calls.rows.find((row) => row.kind === "reader-call") as Record<
      string,
      string
    >;
    expect(read.member).toBe("M1");
    expect(read.method).toBe("extractView");
    expect(read.outcome).toBe("answered");
  });

  test("a row of receipts.csv is one transaction of the escrow: its gas where the ledger meters one, empty on the simulated pair", async () => {
    const reportDir = await reportDirectory();
    await writeCsvTables({ reportDir });
    const receipts = readTable(
      path.join(reportDir, CSV_DIRECTORY_NAME, RECEIPTS_TABLE),
    );

    const inGas = receipts.rows.find(
      (row) => row.transactionHash === "0xabc",
    ) as Record<string, string>;
    expect(inGas).toEqual({
      cell: NODE_CELL,
      run: `${NODE_CELL}/run-0`,
      entryPoint: "stageBatch",
      transactionHash: "0xabc",
      status: "mined",
      gasUsed: "21000",
      receiptMs: "12.5",
    });
    const simulated = receipts.rows.filter(
      (row) => row.cell === TOKEN_DIGEST_CELL,
    );
    expect(simulated.length).toBeGreaterThan(0);
    for (const row of simulated) {
      expect(row.gasUsed).toBe("");
      expect(row.receiptMs).toBe("");
      expect(row.status).toBe("mined");
      expect(row.transactionHash).toMatch(/^tx-/);
    }
  });

  test("a row of events.csv is one event: the fields of its kind in their columns, the rest as JSON in `extra`; an event of a kind no list knows is a row like another", async () => {
    const reportDir = await reportDirectory();
    await writeCsvTables({ reportDir });
    const events = readTable(
      path.join(reportDir, CSV_DIRECTORY_NAME, EVENTS_TABLE),
    );

    const accepted = events.rows.find(
      (row) =>
        row.kind === "view-accepted" &&
        row.run === `${TOKEN_DIGEST_CELL}/warmup-0`,
    ) as Record<string, string>;
    expect(accepted).toMatchObject({
      cell: TOKEN_DIGEST_CELL,
      run: `${TOKEN_DIGEST_CELL}/warmup-0`,
      kind: "view-accepted",
      readerId: "M1",
      entryCount: "4",
      extra: "",
    });
    expect(accepted.viewRoot).toMatch(/^[0-9a-f]{64}$/);
    // A field that is not a column goes whole into `extra`.
    const unknown = events.rows.filter((row) => row.kind === "future-kind");
    expect(unknown).toHaveLength(2);
    expect(unknown[0]).toMatchObject({
      cell: NODE_CELL,
      seq: "900003",
      memberId: "M9",
      extra: JSON.stringify({ note: 'a, "b"' }),
    });
    expect(unknown[1]?.extra).toBe("");
    // A field that holds a list is written as JSON.
    const rejected = events.rows.find(
      (row) => row.kind === "view-rejected",
    ) as Record<string, string>;
    expect(rejected.members).toBe('["M1","M2"]');
    expect(rejected.reason).toBe("stale");
    expect(rejected.extra).toBe("");
    // The events of a run are its lines in their order.
    const lines = logOf(reportDir, TOKEN_DIGEST_CELL).filter(
      (line) =>
        line.kind !== "escrow-call" &&
        line.kind !== "reader-call" &&
        line.kind !== "anchor-call" &&
        line.kind !== "escrow-receipt",
    );
    const rows = events.rows.filter((row) => row.cell === TOKEN_DIGEST_CELL);
    expect(rows.map((row) => [row.run, row.seq, row.kind])).toEqual(
      lines.map((line) => [line.run, String(line.seq), line.kind]),
    );
  });

  test("the filter takes the cells whose name holds its text; a text that is a whole name takes that cell alone; no cell, and nothing is written", async () => {
    const reportDir = await reportDirectory();
    const directory = path.join(reportDir, CSV_DIRECTORY_NAME);
    await writeCsvTables({ reportDir, only: ABORT_CELL });

    const both = await writeCsvTables({ reportDir, only: "token-H4" });

    expect(both.cells.map((cell) => cell.cell)).toEqual([
      TOKEN_DIGEST_CELL,
      NODE_CELL,
    ]);
    expect(
      readTable(path.join(directory, RUNS_TABLE)).rows.map((row) => row.cell),
    ).toEqual([TOKEN_DIGEST_CELL, TOKEN_DIGEST_CELL, NODE_CELL, NODE_CELL]);

    const alone = await writeCsvTables({
      reportDir,
      only: TOKEN_DIGEST_CELL,
    });
    expect(alone.cells.map((cell) => cell.cell)).toEqual([TOKEN_DIGEST_CELL]);
    expect(readTable(path.join(directory, RUNS_TABLE)).rows).toHaveLength(2);

    await expect(
      writeCsvTables({ reportDir, only: "no-cell-is-named-so" }),
    ).rejects.toThrow(/no report in .* is named with "no-cell-is-named-so"/);
  });

  test("a pass that fails midway leaves the tables of the pass before whole and no partial table: a report without its log, and a log with a line that is not JSON", async () => {
    const reportDir = await reportDirectory();
    const directory = path.join(reportDir, CSV_DIRECTORY_NAME);
    await writeCsvTables({ reportDir });
    const before = [
      RUNS_TABLE,
      CALLS_TABLE,
      RECEIPTS_TABLE,
      EVENTS_TABLE,
      CELLS_TABLE,
      EXIT_TABLE,
    ].map((table) => readFileSync(path.join(directory, table), "utf8"));
    const abortReport = readFileSync(
      path.join(reportDir, `${ABORT_CELL}.json`),
      "utf8",
    );

    // Two more reports, which name no log of their own: the one beside
    // each, under the name of its cell, is read.
    const { operationLog, ...meta } = JSON.parse(abortReport).meta;
    expect(operationLog).toBe(`${ABORT_CELL}.operations.jsonl`);
    const withoutLog = JSON.stringify({ ...JSON.parse(abortReport), meta });
    // A report whose operation log is not there.
    const orphan = "besu-to-fabric-K5-C1-N1-Q1";
    writeFileSync(path.join(reportDir, `${orphan}.json`), withoutLog);
    await expect(
      writeCsvTables({ reportDir, only: "K5-C1-N1-Q1" }),
    ).rejects.toThrow(/ENOENT/);
    expect(readdirSync(directory).sort()).toEqual([
      "calls.csv",
      "cells.csv",
      "events.csv",
      "exit.csv",
      "receipts.csv",
      "runs.csv",
    ]);
    expect(
      [
        RUNS_TABLE,
        CALLS_TABLE,
        RECEIPTS_TABLE,
        EVENTS_TABLE,
        CELLS_TABLE,
        EXIT_TABLE,
      ].map((table) => readFileSync(path.join(directory, table), "utf8")),
    ).toEqual(before);

    // A log that holds a line that is not JSON.
    const broken = "besu-to-fabric-K6-C1-N1-Q1";
    writeFileSync(path.join(reportDir, `${broken}.json`), withoutLog);
    writeFileSync(
      path.join(reportDir, `${broken}.operations.jsonl`),
      `${JSON.stringify({ seq: 1, timestamp: 1, run: `${broken}/run-0`, kind: "phase-started" })}\n{not json}\n`,
    );
    await expect(
      writeCsvTables({ reportDir, only: "K6-C1-N1-Q1" }),
    ).rejects.toThrow(
      new RegExp(
        `${broken}\\.operations\\.jsonl holds a line that is not JSON`,
      ),
    );
    expect(
      readdirSync(directory).filter((name) => name.includes(".partial")),
    ).toEqual([]);
    expect(
      [
        RUNS_TABLE,
        CALLS_TABLE,
        RECEIPTS_TABLE,
        EVENTS_TABLE,
        CELLS_TABLE,
        EXIT_TABLE,
      ].map((table) => readFileSync(path.join(directory, table), "utf8")),
    ).toEqual(before);
  });

  test("the reports of a directory are its JSON files that hold a report, by name, and none of its manifests, states or other files; one that names no log has it beside it", () => {
    const reportDir = scratchDirectory("list");
    const variables = smallCell();
    const writeJson = (name: string, value: unknown): void =>
      writeFileSync(path.join(reportDir, name), JSON.stringify(value));
    writeJson("b.json", { meta: { variables }, runs: [] });
    // The report says the runs and the warm-ups it was given, which its
    // options may have made other than those its variables name.
    writeJson("a.json", {
      meta: {
        variables,
        operationLog: "elsewhere.operations.jsonl",
        runs: 7,
        warmups: 3,
      },
      runs: [],
    });
    writeJson("a.manifest.json", { schemaVersion: 1, variables, runs: [] });
    writeJson("experiment-1-state.json", {
      schemaVersion: 1,
      experiment: 1,
      cells: [],
    });
    writeJson("notes.json", { meta: { variables } });
    writeJson("shapeless.json", { meta: {}, runs: [] });
    writeFileSync(path.join(reportDir, "registry.jsonl"), "{}\n");
    mkdirSync(path.join(reportDir, "a-directory.json"));

    const reports = listCellReports(reportDir);

    expect(reports.map((report) => report.cell)).toEqual(["a", "b"]);
    expect(reports[0]?.file).toBe(path.join(reportDir, "a.json"));
    expect(reports[0]?.operationLogFile).toBe(
      path.join(reportDir, "elsewhere.operations.jsonl"),
    );
    expect(reports[1]?.operationLogFile).toBe(
      path.join(reportDir, "b.operations.jsonl"),
    );
    expect(reports[0]?.variables).toEqual({
      ...variables,
      runs: 7,
      warmups: 3,
    });
    expect(reports[1]?.variables).toEqual(variables);
    expect(listCellReports(scratchDirectory("empty"))).toEqual([]);
  });

  test("the arguments of the script of the tables: a directory and a filter, an error that shows how the script is called otherwise; and its summary names every table and every cell", async () => {
    expect(parsePostProcessArguments([], { reportDir: "d" })).toEqual({
      reportDir: "d",
      only: "",
    });
    expect(
      parsePostProcessArguments(["--report-dir", "x", "--only", "token"], {
        reportDir: "d",
      }),
    ).toEqual({ reportDir: "x", only: "token" });
    expect(() =>
      parsePostProcessArguments(["--only"], { reportDir: "d" }),
    ).toThrow(
      /usage: post-process\.ts \[--report-dir <dir>\] \[--only <text>\]\n\n--only needs a value/,
    );
    expect(() =>
      parsePostProcessArguments(["--bogus", "1"], { reportDir: "d" }),
    ).toThrow(/usage: post-process\.ts.*\n\nunknown argument --bogus/);

    const reportDir = await exitDirectory();
    const tables = await writeCsvTables({ reportDir });
    const summary = formatTablesSummary(tables);
    const total = (of: "runs" | "calls" | "receipts" | "events"): number =>
      tables.cells.reduce((sum, cell) => sum + cell[of], 0);
    expect(summary).toContain(
      [
        "| Table | Rows |",
        "|---|---|",
        `| runs.csv | ${total("runs")} |`,
        `| calls.csv | ${total("calls")} |`,
        `| receipts.csv | ${total("receipts")} |`,
        `| events.csv | ${total("events")} |`,
        "| cells.csv | 8 |",
        "| exit.csv | 4 |",
        "",
      ].join("\n"),
    );
    const byName = (cell: string) =>
      tables.cells.find((entry) => entry.cell === cell);
    const fabricated = byName(FABRICATED_CELL);
    expect(summary).toContain(
      [
        "| Table | Rows |",
        "|---|---|",
        `| runs.csv | ${total("runs")} |`,
        `| calls.csv | ${total("calls")} |`,
        `| receipts.csv | ${total("receipts")} |`,
        `| events.csv | ${total("events")} |`,
        "| cells.csv | 8 |",
        "| exit.csv | 4 |",
        "",
      ].join("\n"),
    );
    const abort = tables.cells[0];
    expect(summary).toContain(
      [
        "| Cell | Ledger | Runs | Calls | Receipts | Events | Exit |",
        "|---|---|---|---|---|---|---|",
        `| ${ABORT_CELL} | simulated | 1 | ${abort?.calls} | ${abort?.receipts} | ${abort?.events} | 0 |`,
        `| ${FAULT_FREE_CELL} | simulated | 3 | ${byName(FAULT_FREE_CELL)?.calls} | ${byName(FAULT_FREE_CELL)?.receipts} | ${byName(FAULT_FREE_CELL)?.events} | 0 |`,
        `| ${FABRICATED_CELL} | simulated | 3 | ${fabricated?.calls} | ${fabricated?.receipts} | ${fabricated?.events} | 1 |`,
        "",
      ].join("\n"),
    );
    expect(summary.endsWith(`The tables are in ${tables.directory}.\n`)).toBe(
      true,
    );
  });

  test("a row of cells.csv is one cell: its ledger, its level, its size, its committee, its fault, how its runs ended, how many of them hold the post-conditions of their level, and whether a twin run checked its invariants", async () => {
    const reportDir = await exitDirectory();
    // A cell the reporter measured with the guardrail on.
    const guarded = "besu-to-fabric-K2-C1-N1-Q1";
    await runEvalCell(smallCell({ keys: 2 }), { runs: 1, reportDir });
    await writeCsvTables({ reportDir });

    const cells = readTable(
      path.join(reportDir, CSV_DIRECTORY_NAME, CELLS_TABLE),
    );
    expect(cells.header).toEqual([...CELLS_COLUMNS]);
    expect(cells.rows.map((row) => row.cell)).toEqual([
      guarded,
      ABORT_CELL,
      FAULT_FREE_CELL,
      FABRICATED_CELL,
      DELAYED_CELL,
      LATE_CELL,
      SILENT_CELL,
      TOKEN_DIGEST_CELL,
      NODE_CELL,
    ]);
    const rowOf = (cell: string): Record<string, string> =>
      cells.rows.find((row) => row.cell === cell) as Record<string, string>;
    expect(rowOf(guarded)).toEqual({
      cell: guarded,
      ledger: "simulated",
      level: "packed",
      entries: String(scopeEntriesOf(smallCell({ keys: 2 }))),
      committeeSize: "1",
      quorumSize: "1",
      fault: "",
      runs: "1",
      committedRuns: "1",
      abortedRuns: "0",
      postConditionsHoldRuns: String(
        reportOf(reportDir, guarded).runs.filter(
          (run) => run.postConditionsOfLevelHold,
        ).length,
      ),
      postConditionsShare: "1",
      guardrail: "checked",
    });
    // A cell that is meant to abort holds none of the post-conditions: its
    // share is 0, by the semantics of the table.
    expect(rowOf(ABORT_CELL)).toEqual({
      cell: ABORT_CELL,
      ledger: "simulated",
      level: "packed",
      entries: String(
        scopeEntriesOf(reportOf(reportDir, ABORT_CELL).meta.variables),
      ),
      committeeSize: "1",
      quorumSize: "1",
      fault: "",
      runs: "1",
      committedRuns: "0",
      abortedRuns: "1",
      postConditionsHoldRuns: "0",
      postConditionsShare: "0",
      guardrail: "skipped",
    });
    const digestHeld = reportOf(reportDir, TOKEN_DIGEST_CELL).runs.filter(
      (run) => run.postConditionsOfLevelHold,
    ).length;
    expect(rowOf(TOKEN_DIGEST_CELL)).toEqual({
      cell: TOKEN_DIGEST_CELL,
      ledger: "simulated",
      level: "digest",
      entries: "4",
      committeeSize: "1",
      quorumSize: "1",
      fault: "",
      runs: "2",
      committedRuns: "2",
      abortedRuns: "0",
      postConditionsHoldRuns: String(digestHeld),
      postConditionsShare: String(Number((digestHeld / 2).toFixed(4))),
      guardrail: "skipped",
    });
    expect(rowOf(NODE_CELL)).toMatchObject({
      cell: NODE_CELL,
      ledger: "node",
      level: "digest",
      guardrail: "skipped",
    });
    // A cell with a fault names it, and the share counts the runs that
    // committed as their fault prescribes: two of three, to four decimals.
    expect(rowOf(FABRICATED_CELL)).toMatchObject({
      level: "packed",
      entries: "1000",
      committeeSize: "4",
      quorumSize: "3",
      fault: "fabricated-value",
      runs: "3",
      committedRuns: "2",
      abortedRuns: "1",
      postConditionsHoldRuns: "2",
      postConditionsShare: "0.6667",
    });
    expect(rowOf(LATE_CELL)).toMatchObject({
      fault: "delayed-transaction",
      committedRuns: "0",
      abortedRuns: "2",
      postConditionsShare: "0",
    });
    // Changed on 2026-12-05: before, the cell of the silent prepare held
    // two aborted runs and its share was 0; now the prepare round ends at
    // its quorum before the members at fault are called, and both runs
    // commit and hold the post-conditions of their level.
    expect(rowOf(SILENT_CELL)).toMatchObject({
      fault: "silent-prepare",
      committedRuns: "2",
      abortedRuns: "0",
      postConditionsShare: "1",
    });
    // What a report says of its guardrail.
    expect([
      guardrailOfReport({ skipped: true, reason: "the caller" }),
      guardrailOfReport({ status: "committed", checkedTransitions: 3 }),
      guardrailOfReport(undefined),
    ]).toEqual(["skipped", "checked", ""]);
  });

  test("a row of exit.csv is one cell that ran with a fault: its fault on its committee, what the catalogue prescribes, and what the reporter measured of each of its runs as it ran; the cell without the fault beside it is the reference of the overhead", async () => {
    const reportDir = await exitDirectory();

    const tables = await writeCsvTables({ reportDir });

    const exit = exitTable(reportDir);
    expect(exit.header).toEqual([...EXIT_COLUMNS]);
    expect(exit.rows).toEqual([
      {
        cell: FABRICATED_CELL,
        ledger: "simulated",
        fault: "fabricated-value",
        faultyMembers: "1",
        waitSeconds: "",
        committeeSize: "4",
        quorumSize: "3",
        level: "packed",
        entries: "1000",
        detection: "view-rejected",
        prescribed: "committed",
        runs: "3",
        committedRuns: "2",
        abortedRuns: "1",
        abortReason: "budget-exhausted",
        outcomeAsPrescribedRuns: "2",
        detectedRuns: "3",
        detectionMsMedian: "120",
        // Three runs hold no interval of the median that reaches 95 percent.
        detectionMsLow: "",
        detectionMsHigh: "",
        detectionMsP95: "150",
        exitMsMedian: "700",
        exitMsLow: "",
        exitMsHigh: "",
        exitMsP95: "750",
        runMsMedian: "900",
        runMsLow: "",
        runMsHigh: "",
        // The same cell without its fault, 800, 820 and 840 ms.
        faultFreeMsMedian: "820",
        faultFreeMsLow: "",
        faultFreeMsHigh: "",
        overheadMs: "80",
        txBeforeOutcomeMedian: "12",
        // The simulated pair meters no gas.
        gasBeforeOutcomeMedian: "",
        faultyMemberTxMedian: "3",
        faultyMemberGasMedian: "",
        writtenBytesBeforeOutcomeMedian: "4800",
        cleanExitRuns: "2",
        blame: "deviators",
        blameAsPrescribedRuns: "2",
        // Two runs named the member at fault, and one named nobody.
        blamedMembers: "M4 (2) | nobody (1)",
        blamedMembersMedian: "1",
      },
      {
        cell: DELAYED_CELL,
        ledger: "node",
        fault: "delayed-transaction",
        faultyMembers: "1",
        waitSeconds: "1",
        committeeSize: "7",
        quorumSize: "5",
        level: "packed",
        entries: "1000",
        detection: "ledger-silent",
        prescribed: "by-the-wait",
        runs: "2",
        committedRuns: "1",
        abortedRuns: "1",
        abortReason: "budget-exhausted",
        outcomeAsPrescribedRuns: "2",
        // The delay leaves no mark when the run commits under it.
        detectedRuns: "1",
        detectionMsMedian: "1005",
        detectionMsLow: "",
        detectionMsHigh: "",
        detectionMsP95: "1005",
        exitMsMedian: "750",
        exitMsLow: "",
        exitMsHigh: "",
        exitMsP95: "1000",
        runMsMedian: "905",
        runMsLow: "",
        runMsHigh: "",
        // The directory holds no cell of this committee without the fault.
        faultFreeMsMedian: "",
        faultFreeMsLow: "",
        faultFreeMsHigh: "",
        overheadMs: "",
        txBeforeOutcomeMedian: "752",
        gasBeforeOutcomeMedian: "1500000",
        faultyMemberTxMedian: "1",
        faultyMemberGasMedian: "25000",
        writtenBytesBeforeOutcomeMedian: "300000",
        cleanExitRuns: "2",
        blame: "nobody",
        blameAsPrescribedRuns: "2",
        blamedMembers: "nobody (2)",
        blamedMembersMedian: "0",
      },
      {
        cell: LATE_CELL,
        ledger: "node",
        fault: "delayed-transaction",
        faultyMembers: "2",
        waitSeconds: "5",
        committeeSize: "7",
        quorumSize: "5",
        level: "packed",
        entries: "1000",
        detection: "ledger-silent",
        prescribed: "by-the-wait",
        runs: "2",
        committedRuns: "0",
        abortedRuns: "2",
        abortReason: "budget-exhausted",
        outcomeAsPrescribedRuns: "2",
        detectedRuns: "2",
        detectionMsMedian: "5000",
        detectionMsLow: "",
        detectionMsHigh: "",
        detectionMsP95: "5010",
        exitMsMedian: "5035",
        exitMsLow: "",
        exitMsHigh: "",
        exitMsP95: "5090",
        runMsMedian: "5050",
        runMsLow: "",
        runMsHigh: "",
        faultFreeMsMedian: "",
        faultFreeMsLow: "",
        faultFreeMsHigh: "",
        overheadMs: "",
        txBeforeOutcomeMedian: "4",
        gasBeforeOutcomeMedian: "90500",
        // One run alone has a receipt of the members at fault: the median
        // is over the runs that have one.
        faultyMemberTxMedian: "2",
        faultyMemberGasMedian: "12000",
        writtenBytesBeforeOutcomeMedian: "700",
        cleanExitRuns: "2",
        blame: "nobody",
        blameAsPrescribedRuns: "2",
        blamedMembers: "nobody (2)",
        blamedMembersMedian: "0",
      },
      // Changed on 2026-12-05: before, the cell of the silent prepare ran
      // at a wait of five seconds, and its row read two aborted runs on
      // "budget-exhausted", two detected runs and the times of the wait;
      // now the prepare round ends at its quorum before the members at
      // fault are called: both runs commit as prescribed, nothing of the
      // fault arrives to be detected or dated, and the times are empty
      // fields, not zeros.
      {
        cell: SILENT_CELL,
        ledger: "node",
        fault: "silent-prepare",
        faultyMembers: "2",
        waitSeconds: "",
        committeeSize: "7",
        quorumSize: "5",
        level: "packed",
        entries: "1000",
        detection: "round-without-the-member",
        prescribed: "without-the-member",
        runs: "2",
        committedRuns: "2",
        abortedRuns: "0",
        abortReason: "",
        outcomeAsPrescribedRuns: "2",
        detectedRuns: "0",
        detectionMsMedian: "",
        detectionMsLow: "",
        detectionMsHigh: "",
        detectionMsP95: "",
        exitMsMedian: "",
        exitMsLow: "",
        exitMsHigh: "",
        exitMsP95: "",
        runMsMedian: "710",
        runMsLow: "",
        runMsHigh: "",
        faultFreeMsMedian: "",
        faultFreeMsLow: "",
        faultFreeMsHigh: "",
        overheadMs: "",
        txBeforeOutcomeMedian: "12",
        gasBeforeOutcomeMedian: "90500",
        faultyMemberTxMedian: "0",
        faultyMemberGasMedian: "0",
        writtenBytesBeforeOutcomeMedian: "4800",
        cleanExitRuns: "2",
        blame: "nobody",
        blameAsPrescribedRuns: "2",
        blamedMembers: "nobody (2)",
        blamedMembersMedian: "0",
      },
    ]);
    // The cells with a fault are the ones with a row there, and the count
    // of each says so.
    expect(
      tables.cells.filter((cell) => cell.exit === 1).map((cell) => cell.cell),
    ).toEqual([FABRICATED_CELL, DELAYED_CELL, LATE_CELL, SILENT_CELL]);
    // runs.csv names the fault of the runs of those cells.
    const runs = readTable(
      path.join(reportDir, CSV_DIRECTORY_NAME, RUNS_TABLE),
    ).rows;
    expect(runs.filter((row) => row.cell === SILENT_CELL)).toHaveLength(2);
    for (const row of runs.filter((entry) => entry.cell === SILENT_CELL)) {
      expect(row).toMatchObject({
        fault: "silent-prepare",
        faultyMembers: "2",
        waitSeconds: "",
        ledger: "node",
      });
    }
    // The fault of the variables of a report, or none.
    expect(faultOfVariables(smallCell())).toBeNull();
    expect(
      faultOfVariables(
        faultCell({ id: "forged-view", faultyMembers: 1 }, 7, 5),
      ),
    ).toEqual({ id: "forged-view", faultyMembers: 1 });
  });

  test("what marks the detection is the catalogue's, read against the committee: a view forged in a correct member's name, an approval that completes the quorum without the member, the abort of a plan not fully staged, and a staging call the escrow refused; the time is the reporter's", async () => {
    const reportDir = await reportDirectory();
    const templates = {
      committed: reportOf(reportDir, TOKEN_DIGEST_CELL).runs[0] as ReportRun,
      aborted: reportOf(reportDir, ABORT_CELL).runs[0] as ReportRun,
    };
    const base = "besu-to-fabric-token-H100-K0-C10";
    const nothing: FaultSeen = {
      asPrescribed: true,
      detectionMs: 40,
      exitMs: 30,
      faultyMemberTxCount: null,
      faultyMemberGasTotal: null,
      blame: [],
      blameExact: true,
      cleanExit: true,
    };
    const one = (
      variables: EvalEnvVariables & { readonly fault: FaultOfACell },
      run: FaultRun,
    ): string => {
      const name = faultCellName(variables);
      writeFaultReport(reportDir, name, variables, [run], templates);
      return name;
    };
    const forged = one(
      faultCell({ id: "forged-view", faultyMembers: 2 }, 7, 5),
      {
        outcome: "committed",
        totalMs: 700,
        figures: { txCount: 10, writtenBytes: 1_000 },
        shown: { ...nothing, blame: ["M6", "M7"] },
      },
    );
    const withheld = one(
      faultCell({ id: "withheld-approval", faultyMembers: 1 }, 7, 5),
      {
        outcome: "committed",
        totalMs: 500,
        figures: { txCount: 10, writtenBytes: 1_000 },
        shown: nothing,
      },
    );
    const omitted = one(
      faultCell({ id: "omitted-transaction", faultyMembers: 2 }, 7, 5),
      {
        outcome: "aborted",
        totalMs: 300,
        figures: {
          txCount: 40,
          writtenBytes: 8_000,
          abortReason: "plan-not-fully-staged",
        },
        shown: nothing,
      },
    );
    const offPlan = one(
      faultCell({ id: "off-plan-staging", faultyMembers: 1 }, 4, 3),
      {
        outcome: "aborted",
        totalMs: 250,
        figures: {
          txCount: 3,
          writtenBytes: 600,
          abortReason: "staging-refused:proof-invalid",
        },
        shown: nothing,
      },
    );
    expect(forged).toBe(`${base}-N7-Q5-forged-view-F2`);
    expect(withheld).toBe(`${base}-N7-Q5-withheld-approval-F1`);
    expect(omitted).toBe(`${base}-N7-Q5-omitted-transaction-F2`);
    expect(offPlan).toBe(`${base}-N4-Q3-off-plan-staging-F1`);

    await writeCsvTables({ reportDir, only: "token-H100" });

    const exit = exitTable(reportDir);
    expect(
      exit.rows.map((row) =>
        [
          "cell",
          "fault",
          "faultyMembers",
          "detection",
          "prescribed",
          "abortReason",
          "detectedRuns",
          "detectionMsMedian",
          "exitMsMedian",
          "cleanExitRuns",
          "blame",
          "blameAsPrescribedRuns",
          "blamedMembers",
        ].map((column) => row[column]),
      ),
    ).toEqual([
      [
        offPlan,
        "off-plan-staging",
        "1",
        "escrow-refused",
        "aborted",
        "staging-refused:proof-invalid",
        "1",
        "40",
        "30",
        "1",
        "nobody",
        "1",
        "nobody (1)",
      ],
      [
        forged,
        "forged-view",
        "2",
        "view-rejected",
        "committed",
        "",
        "1",
        "40",
        "30",
        "1",
        "deviators",
        "1",
        "M6;M7 (1)",
      ],
      [
        omitted,
        "omitted-transaction",
        "2",
        "abort",
        "aborted",
        "plan-not-fully-staged",
        "1",
        "40",
        "30",
        "1",
        "nobody",
        "1",
        "nobody (1)",
      ],
      [
        withheld,
        "withheld-approval",
        "1",
        "approval-quorum",
        "committed",
        "",
        "1",
        "40",
        "30",
        "1",
        "nobody",
        "1",
        "nobody (1)",
      ],
    ]);
  });

  test("the interval of the median of each time is that of twenty runs, the sixth and the fifteenth; the cell without the fault is found among every report of the directory, kept by the filter or not", async () => {
    const reportDir = await reportDirectory();
    const templates = {
      committed: reportOf(reportDir, TOKEN_DIGEST_CELL).runs[0] as ReportRun,
      aborted: reportOf(reportDir, ABORT_CELL).runs[0] as ReportRun,
    };
    const forged = faultCell({ id: "forged-view", faultyMembers: 2 }, 7, 5);
    const name = faultCellName(forged);
    // Twenty runs whose fault arrived ever later: the first saw it a
    // millisecond after its arrival, the last twenty.
    const runs: FaultRun[] = Array.from({ length: 20 }, (_, index) => ({
      outcome: "committed",
      totalMs: 500 + index,
      figures: { txCount: 10, writtenBytes: 1_000 },
      shown: {
        asPrescribed: true,
        detectionMs: index + 1,
        exitMs: 100 + index,
        faultyMemberTxCount: 2,
        faultyMemberGasTotal: null,
        // Half the runs name the two members at fault and half name one.
        blame: index % 2 === 0 ? ["M6", "M7"] : ["M7"],
        blameExact: index % 2 === 0,
        cleanExit: true,
      },
    }));
    writeFaultReport(reportDir, name, forged, runs, templates);
    writeFaultFreeReport(
      reportDir,
      faultCellName({ ...forged, fault: undefined }),
      { ...forged, fault: undefined },
      Array.from({ length: 20 }, (_, index) => 1_000 + index),
      templates.committed,
    );

    // The filter keeps the cell with the fault alone.
    const tables = await writeCsvTables({ reportDir, only: "forged-view-F2" });
    expect(tables.cells.map((cell) => cell.cell)).toEqual([name]);

    const [row] = exitTable(reportDir).rows;
    expect(row).toMatchObject({
      cell: name,
      runs: "20",
      detectedRuns: "20",
      detectionMsMedian: "10.5",
      detectionMsLow: "6",
      detectionMsHigh: "15",
      detectionMsP95: "19",
      exitMsMedian: "109.5",
      exitMsLow: "105",
      exitMsHigh: "114",
      exitMsP95: "118",
      runMsMedian: "509.5",
      runMsLow: "505",
      runMsHigh: "514",
      // The runs without the fault took longer than the runs with it.
      faultFreeMsMedian: "1009.5",
      faultFreeMsLow: "1005",
      faultFreeMsHigh: "1014",
      overheadMs: "-500",
      faultyMemberTxMedian: "2",
      blameAsPrescribedRuns: "10",
      blamedMembers: "M6;M7 (10) | M7 (10)",
      blamedMembersMedian: "1.5",
    });
  });

  test("a cell that ran with a fault through the reporter has a row in exit.csv that says what the reporter measured of its runs, under the name the reporter gave it", async () => {
    const reportDir = scratchDirectory("exit-through-the-reporter");
    const variables = smallCell({
      committeeSize: 4,
      quorumSize: 3,
      fault: { id: "fabricated-value", faultyMembers: 1 },
    });
    await runEvalCell(variables, { runs: 2, guardrail: false, reportDir });
    const name = evalReportFileName(variables).replace(/\.json$/, "");
    expect(name).toBe("besu-to-fabric-K3-C1-N4-Q3-fabricated-value-F1");
    const report = reportOf(reportDir, name);
    type Seen = NonNullable<ReportRun["fault"]>;
    const seen = report.runs.map((run) => run.fault as Seen);
    expect(seen.map((entry) => entry.id)).toEqual([
      "fabricated-value",
      "fabricated-value",
    ]);
    expect(seen.map((entry) => entry.faultyMembers)).toEqual([1, 1]);

    await writeCsvTables({ reportDir });

    // The table counts and takes the median of what the reporter measured,
    // and measures nothing of its own: each field is read off the report.
    const count = (holds: (entry: Seen) => boolean): string =>
      String(seen.filter(holds).length);
    const medianOrEmpty = (values: readonly (number | null)[]): string => {
      const some = values.filter((value): value is number => value !== null);
      return some.length === 0 ? "" : String(medianOf(some));
    };
    const percentileOrEmpty = (values: readonly (number | null)[]): string => {
      const some = values.filter((value): value is number => value !== null);
      const at = percentileOf(some, 0.95);
      return at === null ? "" : String(at);
    };
    const sets = [...new Set(seen.map((entry) => entry.blame.join(";")))];
    const [row] = exitTable(reportDir).rows;
    expect(row).toEqual({
      cell: name,
      ledger: "simulated",
      fault: "fabricated-value",
      faultyMembers: "1",
      waitSeconds: "",
      committeeSize: "4",
      quorumSize: "3",
      level: "packed",
      entries: "4",
      detection: "view-rejected",
      prescribed: "committed",
      runs: "2",
      committedRuns: count((entry) => entry.outcome === "committed"),
      abortedRuns: count((entry) => entry.outcome === "aborted"),
      abortReason:
        report.runs.find((run) => run.status === "aborted")?.abort?.reason ??
        "",
      outcomeAsPrescribedRuns: count((entry) => entry.asPrescribed),
      detectedRuns: count((entry) => entry.detectionMs !== null),
      detectionMsMedian: medianOrEmpty(seen.map((entry) => entry.detectionMs)),
      detectionMsLow: "",
      detectionMsHigh: "",
      detectionMsP95: percentileOrEmpty(seen.map((entry) => entry.detectionMs)),
      exitMsMedian: medianOrEmpty(seen.map((entry) => entry.exitMs)),
      exitMsLow: "",
      exitMsHigh: "",
      exitMsP95: percentileOrEmpty(seen.map((entry) => entry.exitMs)),
      runMsMedian: medianOrEmpty(
        report.runs.map((run) => run.phaseLatencyMs.total),
      ),
      runMsLow: "",
      runMsHigh: "",
      // No cell without the fault is in the directory.
      faultFreeMsMedian: "",
      faultFreeMsLow: "",
      faultFreeMsHigh: "",
      overheadMs: "",
      txBeforeOutcomeMedian: medianOrEmpty(seen.map((entry) => entry.txCount)),
      // The simulated pair meters no gas.
      gasBeforeOutcomeMedian: "",
      faultyMemberTxMedian: medianOrEmpty(
        seen.map((entry) => entry.faultyMemberTxCount),
      ),
      faultyMemberGasMedian: "",
      writtenBytesBeforeOutcomeMedian: String(
        medianOf(report.runs.map((run) => run.costs.targetWrittenBytes)),
      ),
      cleanExitRuns: count((entry) => entry.cleanExit),
      blame: "deviators",
      blameAsPrescribedRuns: count((entry) => entry.blameExact),
      blamedMembers: sets
        .map(
          (set) =>
            `${set === "" ? "nobody" : set} (${count((entry) => entry.blame.join(";") === set)})`,
        )
        .join(" | "),
      blamedMembersMedian: String(
        medianOf(seen.map((entry) => entry.blame.length)),
      ),
    });
  }, 60_000);

  test("a report whose fault the exit table cannot read is refused by its name, and the tables of the pass before stay: a fault that is not of the catalogue, a fault that is not an object with an id, more members at fault than the committee tolerates, and a run that says nothing of its fault", async () => {
    const reportDir = await reportDirectory();
    const templates = {
      committed: reportOf(reportDir, TOKEN_DIGEST_CELL).runs[0] as ReportRun,
      aborted: reportOf(reportDir, ABORT_CELL).runs[0] as ReportRun,
    };
    await writeCsvTables({ reportDir });
    const directory = path.join(reportDir, CSV_DIRECTORY_NAME);
    const before = readdirSync(directory)
      .sort()
      .map((name) => readFileSync(path.join(directory, name), "utf8"));

    const name = "besu-to-fabric-token-H100-K0-C10-N4-Q3-one";
    const cell = faultCell({ id: "fabricated-value", faultyMembers: 1 }, 4, 3);
    const run: FaultRun = {
      outcome: "committed",
      totalMs: 900,
      figures: { txCount: 12, writtenBytes: 4_800 },
      shown: {
        asPrescribed: true,
        detectionMs: 120,
        exitMs: 700,
        faultyMemberTxCount: 3,
        faultyMemberGasTotal: null,
        blame: ["M4"],
        blameExact: true,
        cleanExit: true,
      },
    };
    const refused = (fault: unknown, message: RegExp): Promise<void> => {
      writeFaultReport(
        reportDir,
        name,
        { ...cell, fault } as EvalEnvVariables & {
          readonly fault: FaultOfACell;
        },
        [run, run, run],
        templates,
      );
      return expect(writeCsvTables({ reportDir })).rejects.toThrow(message);
    };

    await refused(
      { id: "no-such-fault", faultyMembers: 1 },
      /N4-Q3-one\.json: no fault of the catalogue is named "no-such-fault"/,
    );
    await refused(
      "fabricated-value",
      /N4-Q3-one\.json: its fault is "fabricated-value", and not an object with an id$/,
    );
    await refused(
      { id: "fabricated-value", faultyMembers: 2 },
      /N4-Q3-one\.json: its fault fabricated-value names 2 members at fault, and the committee of 4 with a quorum of 3 tolerates 1 at most$/,
    );
    // A report of a reporter that measured no fault: its second run says
    // nothing of the fault of the cell, and nothing else can say what the
    // run showed of it.
    writeFaultReport(reportDir, name, cell, [run, run, run], templates);
    const file = path.join(reportDir, `${name}.json`);
    const mute = JSON.parse(readFileSync(file, "utf8")) as {
      runs: { fault?: unknown }[];
    };
    delete mute.runs[1]?.fault;
    writeFileSync(file, JSON.stringify(mute));
    await expect(writeCsvTables({ reportDir })).rejects.toThrow(
      /N4-Q3-one\.json: its measured run 2 of 3 says nothing of the fault of its cell/,
    );
    // The fault is read before a table is opened: nothing was touched.
    expect(
      readdirSync(directory)
        .sort()
        .map((entry) => readFileSync(path.join(directory, entry), "utf8")),
    ).toEqual(before);
  });
});

// ---- The experiments as data ------------------------------------------------

/** An experiment of the tests: a grid of its own, expanded into cells, under a number no experiment of the campaign has. */
function definitionOf(
  number: number,
  title: string,
  grid: readonly GridCell[],
): ExperimentDefinition {
  return { number, title, grid, cells: cellsOfGrid(grid) };
}

/** A cell of the tests: what a grid states of a cell, on one ledger (the simulated pair unless said otherwise). */
function aCell(
  spec: GridCell,
  ledger: "simulated" | "node" = "simulated",
): CampaignCellVariables {
  const [cell] = cellsOfGrid([{ ...spec, ledgers: [ledger] }]);
  if (cell === undefined) {
    throw new Error("a grid of one line gives one cell on one ledger");
  }
  return cell;
}

/** The keys every cell of the campaign carries, beside the three that only some do (the holders of the token, the level that is not packed, the fault of a cell of the exit experiment). */
const KEYS_OF_EVERY_CELL = [
  "abortAt",
  "asset",
  "band",
  "committeeSize",
  "conflicts",
  "contracts",
  "direction",
  "keys",
  "ledger",
  "quorumSize",
  "runs",
  "seed",
  "warmups",
];

/** The cells of an experiment of the campaign on one ledger, in the order of its grid. */
function cellsOn(
  number: number,
  ledger: "simulated" | "node",
): readonly CampaignCellVariables[] {
  return experimentOf(number).cells.filter((cell) => cell.ledger === ledger);
}

/** The faults whose bounded wait takes a hand, by the catalogue's own word, in its order. */
const WAIT_SWEPT_BY_THE_CATALOGUE: readonly string[] = EVAL_FAULTS.filter(
  (fault) => fault.variants[0]?.waitApplies === true,
).map((fault) => fault.id);

describe("The experiments as data", () => {
  test("each experiment of the campaign is one constant of plain data, its grid; the runner is given the cells of that grid, expanded over its ledgers", () => {
    expect(
      EXPERIMENTS.map((experiment) => [experiment.number, experiment.grid]),
    ).toEqual([
      [1, EXPERIMENT_1],
      [2, EXPERIMENT_2],
      [3, EXPERIMENT_3],
      [4, ORACLE_TRACK],
    ]);
    expect(EXPERIMENTS.map((experiment) => experiment.title)).toEqual([
      "Cost by state size and by level",
      "Cost by committee size",
      "Exit under violations",
      "Cost of the oracle by level",
    ]);
    for (const experiment of EXPERIMENTS) {
      expect(experiment.cells).toEqual(cellsOfGrid(experiment.grid));
      // Every cell on both ledgers.
      expect(cellsOn(experiment.number, "simulated").length).toBeGreaterThan(0);
      expect(cellsOn(experiment.number, "node").length).toBe(
        cellsOn(experiment.number, "simulated").length,
      );
    }
    // No two cells of an experiment without faults write the same report.
    for (const number of [1, 2, 4]) {
      const { cells } = experimentOf(number);
      expect(new Set(cells.map(cellName)).size).toBe(cells.length);
      expect(() => assertDistinctNames(cells)).not.toThrow();
    }
  });

  test("what a grid states of a cell becomes a cell of the campaign on each ledger it names; what it leaves out is that of the campaign: the token from Besu to Fabric, ten holders, a committee of four with a quorum of three, packed, both ledgers, and the band of its number of entries", () => {
    const [onThePair, onTheNode] = cellsOfGrid([{ contracts: 4 }]);

    expect(onThePair).toEqual({
      direction: "besu-to-fabric",
      asset: "token",
      keys: 0,
      contracts: 4,
      holdersPerContract: 10,
      committeeSize: 4,
      quorumSize: 3,
      runs: CAMPAIGN.runs,
      warmups: CAMPAIGN.warmups,
      seed: CAMPAIGN.seed,
      conflicts: 0,
      abortAt: undefined,
      ledger: "simulated",
      band: "40 entries",
    });
    expect(onTheNode).toEqual({ ...onThePair, ledger: "node" });
    expect(cellName(onTheNode)).toBe(
      "besu-to-fabric-token-H10-K0-C4-N4-Q3-node",
    );

    // The level at packed is left out of the variables, as the environment
    // leaves it out; the other levels are named.
    expect("migrationGranularity" in onThePair).toBe(false);
    expect(aCell({ contracts: 1, level: "digest" }).migrationGranularity).toBe(
      "digest",
    );
    expect(
      aCell({ contracts: 1, level: "packed" }).migrationGranularity,
    ).toBeUndefined();

    // The oracle: no holders, its records in KEYS, and its entries are its
    // records and one nonce per contract.
    const oracle = aCell({
      asset: "oracle",
      keys: 7,
      contracts: 2,
      committeeSize: 7,
    });
    expect(oracle).toMatchObject({
      asset: "oracle",
      keys: 7,
      contracts: 2,
      committeeSize: 7,
      quorumSize: 5,
      band: "9 entries",
    });
    expect("holdersPerContract" in oracle).toBe(false);
    expect(cellName(oracle)).toBe("besu-to-fabric-K7-C2-N7-Q5");

    // A band and a quorum of its own.
    expect(
      aCell({
        contracts: 1,
        committeeSize: 4,
        quorumSize: 3,
        band: "a band of the test",
      }),
    ).toMatchObject({
      committeeSize: 4,
      quorumSize: 3,
      band: "a band of the test",
    });
    // A committee with no setting in the design needs its quorum stated.
    expect(() => cellsOfGrid([{ contracts: 1, committeeSize: 5 }])).toThrow(
      /state the quorum of the cell in its grid/,
    );

    // A cell on each ledger its line names; every line runs on the
    // simulated pair before any runs on the node.
    expect(
      cellsOfGrid([
        { contracts: 1 },
        { contracts: 2, ledgers: ["node"] },
        { contracts: 3, ledgers: ["node", "simulated"] },
      ]).map((cell) => [cell.contracts, cell.ledger]),
    ).toEqual([
      [1, "simulated"],
      [3, "simulated"],
      [1, "node"],
      [2, "node"],
      [3, "node"],
    ]);
  });

  test("every cell of every grid is a cell of the campaign: on one of the two ledgers, in a band, with the runs, the warm-ups and the seed of the campaign, at a level an escrow stores, and without a conflict or an abort", () => {
    for (const cell of EXPERIMENTS.flatMap((experiment) => experiment.cells)) {
      expect(
        Object.keys(cell)
          .filter(
            (key) =>
              !["holdersPerContract", "migrationGranularity", "fault"].includes(
                key,
              ),
          )
          .sort(),
      ).toEqual(KEYS_OF_EVERY_CELL);
      expect(cell).toMatchObject({
        runs: CAMPAIGN.runs,
        warmups: CAMPAIGN.warmups,
        seed: CAMPAIGN.seed,
        conflicts: 0,
        abortAt: undefined,
      });
      expect([...EVAL_LEDGERS]).toContain(cell.ledger);
      expect(cell.band.length).toBeGreaterThan(0);
      expect(
        cell.migrationGranularity === undefined ||
          (EXPERIMENT_LEVELS as readonly string[]).includes(
            cell.migrationGranularity,
          ),
      ).toBe(true);
      expect(cell.committeeSize).toBeGreaterThanOrEqual(1);
      expect(cell.quorumSize).toBeGreaterThanOrEqual(1);
      expect(cell.quorumSize).toBeLessThanOrEqual(cell.committeeSize);
    }
  });

  test("the grids as they stand: how many cells each experiment holds, on each ledger", () => {
    const countsOf = (number: number): number[] =>
      EVAL_LEDGERS.map(
        (ledger) =>
          experimentOf(number).cells.filter((cell) => cell.ledger === ledger)
            .length,
      );
    // The one test that changes with the design of the experiments.
    // Changed on 2026-12-05: before, the exit experiment swept a silent
    // prepare and a silent approve over the waits as well, a ledger held
    // sixty-three of its cells, and the campaign 190; now a wait takes no
    // hand in those faults, and both counts are lower by twelve.
    expect([1, 2, 3, 4].map(countsOf)).toEqual([
      [21, 21],
      [8, 8],
      [57, 57],
      [3, 3],
    ]);
    expect(EXPERIMENTS.reduce((sum, { cells }) => sum + cells.length, 0)).toBe(
      178,
    );
  });

  test("the first experiment is the state in its seven shapes at the three levels, each on a committee of four with a quorum of three, and nothing above 1,000 entries", () => {
    const cells = cellsOn(1, "simulated");
    // A shape at its three levels, the shapes by their entries.
    expect(cells.map(scopeEntriesOf)).toEqual([
      1, 1, 1, 10, 10, 10, 100, 100, 100, 100, 100, 100, 1_000, 1_000, 1_000,
      1_000, 1_000, 1_000, 1_000, 1_000, 1_000,
    ]);
    expect(
      cells.map((cell) => [cell.contracts, cell.holdersPerContract]),
    ).toEqual([
      [1, 1],
      [1, 1],
      [1, 1],
      [1, 10],
      [1, 10],
      [1, 10],
      [1, 100],
      [1, 100],
      [1, 100],
      [10, 10],
      [10, 10],
      [10, 10],
      [1, 1_000],
      [1, 1_000],
      [1, 1_000],
      [10, 100],
      [10, 100],
      [10, 100],
      [100, 10],
      [100, 10],
      [100, 10],
    ]);
    expect(cells.map((cell) => cell.migrationGranularity ?? "packed")).toEqual(
      Array.from({ length: 7 }, () => EXPERIMENT_LEVELS).flat(),
    );
    expect(bandsOf(cells).map((band) => band.band)).toEqual([
      "1 entries",
      "10 entries",
      "100 entries",
      "1,000 entries",
    ]);
    for (const cell of EXPERIMENTS[0]?.cells ?? []) {
      expect([cell.committeeSize, cell.quorumSize]).toEqual([4, 3]);
      expect(scopeEntriesOf(cell)).toBeLessThanOrEqual(1_000);
    }
  });

  test("the second experiment sweeps the committee at the reference cell and at packed, every committee with the quorum of the design", () => {
    for (const ledger of EVAL_LEDGERS) {
      const cells = cellsOn(2, ledger);
      expect(cells.map((cell) => cell.committeeSize)).toEqual([
        1, 3, 4, 7, 10, 13, 16, 19,
      ]);
      expect(cells.map((cell) => cell.quorumSize)).toEqual([
        1, 2, 3, 5, 7, 9, 11, 13,
      ]);
      for (const cell of cells) {
        expect([cell.contracts, cell.holdersPerContract]).toEqual([10, 100]);
        expect(cell.migrationGranularity).toBeUndefined();
        expect(cell.band).toBe("1,000 entries");
      }
    }
    // The reference cell is the committee of the campaign: the two
    // experiments share it, and a directory measures it once.
    expect(cellName(cellsOn(2, "simulated")[2] as CampaignCellVariables)).toBe(
      "besu-to-fabric-token-H100-K0-C10-N4-Q3",
    );
    expect(cellsOn(1, "simulated").map(cellName)).toContain(
      "besu-to-fabric-token-H100-K0-C10-N4-Q3",
    );
  });

  test("the oracle track is 1,000 records at the three levels on both ledgers, with the committee of the campaign", () => {
    const cells = experimentOf(4).cells;
    expect(cells.map(cellName)).toEqual([
      "besu-to-fabric-K1000-C1-N4-Q3",
      "besu-to-fabric-K1000-C1-N4-Q3-digest",
      "besu-to-fabric-K1000-C1-N4-Q3-packed-digest",
      "besu-to-fabric-K1000-C1-N4-Q3-node",
      "besu-to-fabric-K1000-C1-N4-Q3-digest-node",
      "besu-to-fabric-K1000-C1-N4-Q3-packed-digest-node",
    ]);
    // The records and one nonce: 1,001 entries.
    expect(cells.map(scopeEntriesOf)).toEqual(Array(6).fill(1_001));
    expect(cells[0]).toMatchObject({
      asset: "oracle",
      keys: 1_000,
      contracts: 1,
      committeeSize: 4,
      quorumSize: 3,
      band: "1,001 entries",
    });
  });

  test("the exit experiment runs every fault of the catalogue on every committee at the reference cell and at packed: the faults the wait takes a hand in are swept over the four waits on the committee with two faulty members and run at one wait on the other two, in a band of their wait", () => {
    // The faults are those of the catalogue, by its ids and in its order;
    // the waits are its waits; the faults the wait sweeps are the ones it
    // says the wait applies to.
    expect(EXIT_FAULTS).toEqual(EVAL_FAULTS.map((fault) => fault.id));
    expect(EXIT_FAULTS).toHaveLength(17);
    expect(WAIT_SWEPT_FAULTS).toEqual(WAIT_SWEPT_BY_THE_CATALOGUE);
    expect(WAITS_OF_THE_EXIT_SECONDS).toEqual(EVAL_WAIT_SECONDS);
    // Changed on 2026-12-05: before, a silent prepare and a silent approve
    // were swept too, and a ledger held sixty-three cells, twenty-nine of
    // them on the committee with two faulty members; now the rounds of the
    // escrow end at their quorum before the members at fault are called, a
    // wait takes no hand in those faults, and the sweep is of the view that
    // never answers and of the delayed transaction alone.
    expect(WAIT_SWEPT_FAULTS).toEqual(["delayed-transaction", "silent-view"]);

    for (const ledger of EVAL_LEDGERS) {
      const cells = cellsOn(3, ledger);
      expect(cells).toHaveLength(57);
      const byCommittee = (size: number, faultyMembers: number) =>
        cells.filter(
          (cell) =>
            cell.committeeSize === size &&
            cell.fault?.faultyMembers === faultyMembers,
        );
      const ofFour = byCommittee(4, 1);
      const ofSeven = byCommittee(7, 1);
      const ofSevenTwo = byCommittee(7, 2);
      expect([ofFour.length, ofSeven.length, ofSevenTwo.length]).toEqual([
        17, 17, 23,
      ]);
      // Every fault on every committee.
      for (const of of [ofFour, ofSeven, ofSevenTwo]) {
        expect([...new Set(of.map((cell) => cell.fault?.id))]).toEqual(
          EXIT_FAULTS,
        );
      }
      // The waits of a fault the wait takes a hand in.
      const waitsOf = (of: readonly CampaignCellVariables[], id: string) =>
        of
          .filter((cell) => cell.fault?.id === id)
          .map((cell) => cell.fault?.waitSeconds);
      for (const id of WAIT_SWEPT_FAULTS) {
        expect(waitsOf(ofSevenTwo, id)).toEqual([1, 5, 15, 60]);
        expect(waitsOf(ofFour, id)).toEqual([5]);
        expect(waitsOf(ofSeven, id)).toEqual([5]);
      }
      // The other faults wait nothing: no wait in their fault at all.
      for (const id of EXIT_FAULTS) {
        if (WAIT_SWEPT_FAULTS.includes(id)) {
          continue;
        }
        for (const cell of [...ofFour, ...ofSeven, ...ofSevenTwo]) {
          if (cell.fault?.id === id) {
            expect("waitSeconds" in cell.fault).toBe(false);
          }
        }
      }
      // The reference cell, at packed, and a band of its own when it waits.
      for (const cell of cells) {
        expect([cell.contracts, cell.holdersPerContract]).toEqual([10, 100]);
        expect(cell.migrationGranularity).toBeUndefined();
        expect([cell.committeeSize, cell.quorumSize]).toEqual(
          cell.committeeSize === 4 ? [4, 3] : [7, 5],
        );
        expect(cell.band).toBe(
          cell.fault?.waitSeconds === undefined
            ? "1,000 entries"
            : `1,000 entries, wait ${cell.fault.waitSeconds} s`,
        );
      }
    }
  });

  test("the quorum of a committee is that of the design: one member alone; three members, the worked example, with two; then 3f + 1 members committing on 2f + 1; a committee of another size has no setting and is refused", () => {
    expect([1, 3, 4, 7, 10, 13, 16, 19].map(quorumOfCommittee)).toEqual([
      1, 2, 3, 5, 7, 9, 11, 13,
    ]);
    for (const size of [4, 7, 10, 13, 16, 19]) {
      const faults = (size - 1) / 3;
      expect(Number.isInteger(faults)).toBe(true);
      expect(quorumOfCommittee(size)).toBe(2 * faults + 1);
    }
    for (const size of [0, 2, 5, 6, 8, 9, 20]) {
      expect(() => quorumOfCommittee(size)).toThrow(
        /quorumOfCommittee: the design has a setting for committees of 1, 3, 4, 7, 10, 13, 16, 19 members, not /,
      );
    }
  });

  test("an experiment is had by its number; another number is an error", () => {
    expect(experimentOf(4).number).toBe(4);
    expect(() => experimentOf(5)).toThrow(
      /experimentOf: the campaign holds experiments 1, 2, 3, 4, not 5/,
    );
  });

  test("the entries of the scope of a cell: the balances of the holders of each of its contracts for the token, its records and one nonce per contract for the oracle; and the band they give it", () => {
    expect(
      scopeEntriesOf(aCell({ contracts: 1, holdersPerContract: 10 })),
    ).toBe(10);
    expect(
      scopeEntriesOf(aCell({ contracts: 100, holdersPerContract: 10 })),
    ).toBe(1_000);
    expect(scopeEntriesOf(smallCell({ keys: 7, contracts: 2 }))).toBe(9);
    expect(scopeEntriesOf(smallCell({ asset: "token", keys: 0 }))).toBe(10);
    expect(bandOfEntries(1)).toBe("1 entries");
    expect(bandOfEntries(1_000)).toBe("1,000 entries");
    expect(bandOfEntries(100_000)).toBe("100,000 entries");
  });

  test("how many runs the campaign gives a cell: twenty measured after two warm-ups, a tenth of them; and the committee of a cell whose grid says none is four members committing on three", () => {
    expect(CAMPAIGN).toEqual({
      warmups: 2,
      runs: 20,
      seed: 1,
      committeeSize: 4,
      quorumSize: 3,
    });
    expect(CAMPAIGN.warmups * 10).toBe(CAMPAIGN.runs);
    expect(quorumOfCommittee(CAMPAIGN.committeeSize)).toBe(CAMPAIGN.quorumSize);
    // Every grid takes its run count from the one constant.
    for (const cell of EXPERIMENTS.flatMap((experiment) => experiment.cells)) {
      expect(cell.runs).toBe(CAMPAIGN.runs);
      expect(cell.warmups).toBe(CAMPAIGN.warmups);
    }
  });

  test("the ledger of a cell is the one its variables name, and the simulated pair when they name none", () => {
    expect(ledgerOf(smallCell())).toBe("simulated");
    expect(ledgerOf(smallCell({ ledger: "node" }))).toBe("node");
    expect(ledgerOf(aCell({ contracts: 1 }))).toBe("simulated");
  });

  test("the builder of the campaign is the builder of the reporter: a cell on the simulated pair gets the scenario of the campaign, four members with a quorum of three", async () => {
    expect(campaignScenarioFactory).toBe(defaultScenarioFactory);
    const scenario = await campaignScenarioFactory(
      aCell({ contracts: 1, holdersPerContract: 4 }),
    );
    expect(scenario.members).toHaveLength(4);
    expect(scenario.config.endorsementQuorumSize).toBe(3);
    expect(scenario.asset).toBe("token");
    expect(scenario.variables.direction).toBe("besu-to-fabric");
  });

  test("within an experiment the names of the reports tell every cell from another, so that no report is written over another; two cells of one name are refused", () => {
    const first = aCell({
      contracts: 10,
      holdersPerContract: 100,
      committeeSize: 1,
    });
    expect(() => assertDistinctNames([first, first])).toThrow(
      new RegExp(
        `^the name of a report does not tell the cells of the selection apart: 1 report name is that of several cells \\(for one, ${evalReportFileName(first)}\\); select cells whose reports are named apart, or select one ledger with --ledger$`,
      ),
    );
    // The same cell on the two ledgers is told apart by the name.
    expect(() =>
      assertDistinctNames(
        cellsOfGrid([{ contracts: 10, holdersPerContract: 100 }]),
      ),
    ).not.toThrow();
    // Every experiment of the campaign is named apart, the exit experiment
    // included: the fault of a cell, and its wait, are in the name of its
    // report, before the ledger that closes the name.
    for (const experiment of EXPERIMENTS) {
      expect(() => assertDistinctNames(experiment.cells)).not.toThrow();
      expect(new Set(experiment.cells.map(evalReportFileName)).size).toBe(
        experiment.cells.length,
      );
    }
    // Changed on 2026-12-05: before, a silent prepare was swept over the
    // four waits, and named four reports; now a wait takes no hand in it,
    // and it names one report, without a wait.
    expect(
      experimentOf(3)
        .cells.filter(
          (cell) =>
            cell.fault?.id === "delayed-transaction" &&
            cell.fault.faultyMembers === 2 &&
            cell.ledger === "node",
        )
        .map(evalReportFileName),
    ).toEqual([
      "besu-to-fabric-token-H100-K0-C10-N7-Q5-delayed-transaction-F2-wait-1s-node.json",
      "besu-to-fabric-token-H100-K0-C10-N7-Q5-delayed-transaction-F2-wait-5s-node.json",
      "besu-to-fabric-token-H100-K0-C10-N7-Q5-delayed-transaction-F2-wait-15s-node.json",
      "besu-to-fabric-token-H100-K0-C10-N7-Q5-delayed-transaction-F2-wait-60s-node.json",
    ]);
    expect(
      experimentOf(3)
        .cells.filter(
          (cell) =>
            cell.fault?.id === "silent-prepare" &&
            cell.fault.faultyMembers === 2 &&
            cell.ledger === "node",
        )
        .map(evalReportFileName),
    ).toEqual([
      "besu-to-fabric-token-H100-K0-C10-N7-Q5-silent-prepare-F2-node.json",
    ]);
    // Two cells that differ by what the reporter puts in no name, here the
    // seed, are refused: the second would write over the report of the first.
    expect(() => assertDistinctNames([{ ...first, seed: 2 }, first])).toThrow(
      /1 report name is that of several cells/,
    );
  });
});

// ---- What the runner decides -------------------------------------------------

/** Cells of the tests of the decisions of the runner, on the simulated pair: 10, 100 and 1,000 entries, and one of 10,000. */
const TEN = aCell({ contracts: 1, holdersPerContract: 10 });
const HUNDRED_OF_ONE = aCell({ contracts: 1, holdersPerContract: 100 });
const TEN_OF_TEN = aCell({ contracts: 10, holdersPerContract: 10 });
const THOUSAND_PACKED = aCell({ contracts: 1, holdersPerContract: 1_000 });
const THOUSAND_DIGEST = aCell({
  contracts: 1,
  holdersPerContract: 1_000,
  level: "digest",
});
const THOUSAND_OF_TEN_PACKED = aCell({
  contracts: 10,
  holdersPerContract: 100,
});
const THOUSAND_OF_TEN_DIGEST = aCell({
  contracts: 10,
  holdersPerContract: 100,
  level: "digest",
});
const TEN_THOUSAND_PACKED = aCell({
  contracts: 10,
  holdersPerContract: 1_000,
});

/** A record of a cell whose probe ran and whose measured runs did not. */
function probedRecord(
  cell: CampaignCellVariables,
  probeMs: number,
): CellRecord {
  return {
    cell: cellName(cell),
    ledger: cell.ledger,
    variables: cell,
    status: "probed",
    startedAt: "2026-12-04T10:00:00.000Z",
    finishedAt: "2026-12-04T10:01:00.000Z",
    probeMs,
    runs: null,
    durationMs: probeMs,
    error: null,
  };
}

/** A record of a cell that ran whole: the probe, the warm-ups, the measured runs and the twin, each one run long; the runs and the warm-ups are those of the cell unless given. */
function doneRecord(
  cell: CampaignCellVariables,
  slotMs: number,
  runs: number = CAMPAIGN.runs,
  warmups: number = cell.warmups,
): CellRecord {
  return {
    cell: cellName(cell),
    ledger: cell.ledger,
    variables: { ...cell, runs, warmups },
    status: "done",
    startedAt: "2026-12-04T10:00:00.000Z",
    finishedAt: "2026-12-04T10:10:00.000Z",
    probeMs: slotMs,
    runs,
    durationMs: slotMs * (1 + warmups + runs + TWIN_RUNS),
    error: null,
  };
}

/** An experiment of the tests for the selection: the 1,000-entry cell of one contract at its three levels on both ledgers, and one cell on the node alone. */
const SELECTION = definitionOf(7, "A selection of the test", [
  { contracts: 1, holdersPerContract: 1_000 },
  { contracts: 1, holdersPerContract: 1_000, level: "digest" },
  { contracts: 1, holdersPerContract: 1_000, level: "packed-digest" },
  { contracts: 10, holdersPerContract: 100, ledgers: ["node"] },
]);

/** An experiment of the tests with four committees of the design on both ledgers, all in one band. */
const COMMITTEES = definitionOf(
  9,
  "Cost by committee size",
  [1, 3, 4, 7].map((committeeSize) => ({
    contracts: 10,
    holdersPerContract: 100,
    committeeSize,
  })),
);

/** The cell of COMMITTEES of that committee size, on the simulated pair unless said otherwise. */
function committeeCell(
  size: number,
  ledger: "simulated" | "node" = "simulated",
): CampaignCellVariables {
  return aCell(
    { contracts: 10, holdersPerContract: 100, committeeSize: size },
    ledger,
  );
}

/** A chunk report as the runner would give it, for what is asked of it. */
function chunkReportOf(overrides: Partial<ChunkReport> = {}): ChunkReport {
  return {
    experiment: 7,
    title: "A selection of the test",
    reportDir: "/nowhere",
    stateFile: "/nowhere/experiment-7-state.json",
    ran: [],
    stopped: "nothing to run",
    halt: "settled",
    blocked: null,
    counts: {
      total: 7,
      selected: 7,
      done: 0,
      tooLong: 0,
      failed: 0,
      pending: 7,
    },
    chunkMinutes: 10,
    elapsedMs: 0,
    suspended: [],
    superseded: [],
    ...overrides,
  };
}

describe("What the runner decides before it runs a cell", () => {
  test("the work of a run of a cell: the entries of its scope, read once by each member and written once", () => {
    expect(workUnitsOf(TEN)).toBe(10 * (4 + 1));
    expect(workUnitsOf(THOUSAND_PACKED)).toBe(1_000 * 5);
    expect(workUnitsOf(smallCell({ keys: 7, contracts: 2 }))).toBe(9 * 2);
  });

  test("the bands of a line of cells, in the order of the line: the cells of a band are those of the line that carry it, wherever they stand in it", () => {
    expect(bandsOf([TEN, HUNDRED_OF_ONE, THOUSAND_PACKED, TEN_OF_TEN])).toEqual(
      [
        { band: "10 entries", cells: [TEN] },
        { band: "100 entries", cells: [HUNDRED_OF_ONE, TEN_OF_TEN] },
        { band: "1,000 entries", cells: [THOUSAND_PACKED] },
      ],
    );
    expect(bandsOf([])).toEqual([]);
    // A cell of a band of its own, though its size is that of another band.
    const apart = aCell({
      contracts: 10,
      holdersPerContract: 10,
      band: "apart",
    });
    expect(bandsOf([HUNDRED_OF_ONE, apart]).map((band) => band.band)).toEqual([
      "100 entries",
      "apart",
    ]);
  });

  test("the cost of a run is that of the probe of the cell itself; else, per work unit, the highest among the cells of its band, of its level among them when there are, and among every cell of its ledger when none of its band ran", () => {
    const state: ExperimentState = {
      ...emptyState(1),
      cells: [
        // A run of 1,000 ms over 50 work units: 20 ms the unit.
        doneRecord(TEN, 1_000),
        // 1,000 entries at packed: 5,000 work units in 4,000 ms: 0.8 ms the unit.
        doneRecord(THOUSAND_PACKED, 4_000),
        // 1,000 entries at digest: a run of 80,000 ms, 16 ms the unit.
        doneRecord(THOUSAND_DIGEST, 80_000),
      ],
    };

    // Its own probe, over anything else.
    expect(
      estimateSlotMs(
        HUNDRED_OF_ONE,
        withRecord(state, probedRecord(HUNDRED_OF_ONE, 2_500)),
      ),
    ).toBe(2_500);
    // No cell of the band of 100 entries ran: every packed cell of the
    // ledger is asked, and the highest is taken: 20 ms the unit.
    expect(estimateSlotMs(HUNDRED_OF_ONE, state)).toBe(20 * 500);
    expect(estimateSlotMs(TEN_OF_TEN, state)).toBe(20 * 500);
    expect(estimateSlotMs(TEN_THOUSAND_PACKED, state)).toBe(20 * 10_000 * 5);
    // A cell of the band of 1,000 entries is told by its band: at packed by
    // the packed cell of the band, 0.8 ms the unit, though a cell of
    // another band costs more per work unit.
    expect(estimateSlotMs(THOUSAND_OF_TEN_PACKED, state)).toBe(0.8 * 5_000);
    // And at digest by the digest cell of the band.
    expect(estimateSlotMs(THOUSAND_OF_TEN_DIGEST, state)).toBe(16 * 5_000);
    // The measured runs of a cell are its warm-ups, its twenty measured
    // runs and its twin: twenty-three runs, the probe apart.
    expect(estimateRunsMs(HUNDRED_OF_ONE, state)).toBe(10_000 * 23);
    expect(estimateRunsMs(THOUSAND_OF_TEN_DIGEST, state)).toBe(80_000 * 23);
  });

  test("a cell too long, one that failed and one measured before the runner saw it say nothing of what a run costs; nothing having run on a ledger, its cells have no estimate", () => {
    const tooLong: CellRecord = {
      ...doneRecord(TEN, 1),
      status: "too-long",
      runs: null,
    };
    const failed: CellRecord = {
      ...doneRecord(TEN, 1),
      status: "failed",
      runs: null,
      error: "the run threw",
    };
    const before: CellRecord = { ...doneRecord(TEN, 1), measuredBefore: true };
    const state: ExperimentState = {
      ...emptyState(1),
      cells: [tooLong, failed, before],
    };
    expect(estimateSlotMs(TEN, state)).toBeNull();
    expect(estimateRunsMs(TEN, state)).toBeNull();

    // The simulated pair ran; the node did not.
    const pairOnly = withRecord(emptyState(1), doneRecord(TEN, 1_000));
    const onTheNode = aCell({ contracts: 1, holdersPerContract: 10 }, "node");
    expect(estimateSlotMs(onTheNode, pairOnly)).toBeNull();
    expect(estimateSlotMs(TEN, pairOnly)).toBe(1_000);
  });

  test("a sweep takes the probed cells of a band in the order of the line while the runs of the next fit what remains; the first is taken even when its runs do not fit, since a sweep is suspended and resumed, and no sweep starts on a budget already spent", () => {
    // The smallest cell done: 20 ms the work unit.
    const state: ExperimentState = {
      ...emptyState(1),
      cells: [
        doneRecord(TEN, 1_000),
        // 100 entries: a probe of 10,000 ms, 230,000 ms of runs.
        probedRecord(HUNDRED_OF_ONE, 10_000),
        probedRecord(TEN_OF_TEN, 10_000),
        // 1,000 entries: a probe of 100,000 ms, 2,300,000 ms of runs.
        probedRecord(THOUSAND_PACKED, 100_000),
      ],
    };
    const ready = [HUNDRED_OF_ONE, TEN_OF_TEN, THOUSAND_PACKED];
    const of = (budgetMs: number, spentMs: number): SweepPlan =>
      planSweep(ready, state, { budgetMs, spentMs, sweeps: 0, firstProbes: 0 });

    // A chunk of 16.7 min holds the first two and not the third.
    expect(of(1_000_000, 0)).toEqual({
      cells: [HUNDRED_OF_ONE, TEN_OF_TEN],
      estimatedMs: 460_000,
      reason: `the measured runs of ${cellName(THOUSAND_PACKED)} are estimated at 38.3 min, and 9.0 min of the budget remain`,
    });
    // The time already spent is taken off the budget.
    expect(of(240_000, 0)).toEqual({
      cells: [HUNDRED_OF_ONE],
      estimatedMs: 230_000,
      reason: `the measured runs of ${cellName(TEN_OF_TEN)} are estimated at 3.8 min, and 0.2 min of the budget remain`,
    });
    // A minute of budget left holds no whole block of the band: the first
    // is taken all the same, and the sweep will be suspended.
    expect(of(300_000, 299_000)).toEqual({
      cells: [HUNDRED_OF_ONE],
      estimatedMs: 230_000,
      reason: `the measured runs of ${cellName(TEN_OF_TEN)} are estimated at 3.8 min, and 0.0 min of the budget remain`,
    });
    // Every probed cell fits.
    expect(of(4_000_000, 0)).toEqual({
      cells: ready,
      estimatedMs: 2_760_000,
      reason: "every probed cell of the band fits the budget",
    });
    // A block no whole chunk holds is swept all the same: a block is too
    // long for good when a run of it is past the limit of a run, which its
    // probe decides, never because the block is longer than the chunk.
    expect(
      planSweep([THOUSAND_PACKED], state, {
        budgetMs: 60_000,
        spentMs: 0,
        sweeps: 0,
        firstProbes: 0,
      }),
    ).toEqual({
      cells: [THOUSAND_PACKED],
      estimatedMs: 2_300_000,
      reason:
        "the sweep is estimated at 38.3 min for 1.0 min of the budget: it is suspended when the budget is spent, and the invocation that follows resumes it",
    });
    // A budget already spent starts no sweep: it would take no slot before
    // it was suspended.
    expect(of(300_000, 300_000)).toEqual({
      cells: [],
      estimatedMs: 0,
      reason: `the budget of the chunk is spent, and the sweep of ${cellName(HUNDRED_OF_ONE)} is left to the invocation that follows`,
    });
    // A sweep costs nothing with nothing probed.
    expect(
      planSweep([], state, {
        budgetMs: 60_000,
        spentMs: 0,
        sweeps: 0,
        firstProbes: 0,
      }),
    ).toEqual({
      cells: [],
      estimatedMs: 0,
      reason: "no cell of the band is probed yet",
    });
    // A cell of a ledger nothing is known about ends the sweep before it.
    const onTheNode = aCell(
      { contracts: 1, holdersPerContract: 1_000, level: "digest" },
      "node",
    );
    expect(
      planSweep([HUNDRED_OF_ONE, onTheNode], state, {
        budgetMs: 4_000_000,
        spentMs: 0,
        sweeps: 0,
        firstProbes: 0,
      }),
    ).toEqual({
      cells: [HUNDRED_OF_ONE],
      estimatedMs: 230_000,
      reason: `${cellName(onTheNode)} has no probe: the sweep stops before it`,
    });
  });

  test("a cell of a ledger nothing is known about is probed when the invocation made no such probe yet, and waits otherwise; a probe is never estimated then; a probe that fits the budget is made, and one longer than the whole chunk says so", () => {
    const fresh: ExperimentState = emptyState(1);
    const budget = (overrides: Partial<ChunkBudget> = {}): ChunkBudget => ({
      budgetMs: 600_000,
      spentMs: 5,
      sweeps: 0,
      firstProbes: 0,
      ...overrides,
    });

    expect(planProbe(TEN, fresh, budget())).toEqual({
      action: "run",
      estimatedMs: null,
      reason: `nothing is known yet of the simulated ledger: the probe of ${cellName(TEN)} tells`,
      beyondTheChunk: false,
    });
    // The first such probe tells what a run costs: no second one is
    // started at the end of an invocation.
    expect(
      planProbe(HUNDRED_OF_ONE, fresh, budget({ firstProbes: 1 })),
    ).toEqual({
      action: "defer",
      estimatedMs: null,
      reason:
        "nothing is known yet of the simulated ledger, and a first probe is not started at the end of an invocation",
      beyondTheChunk: false,
    });
    // Once that probe ran, the next cell is estimated off it: 1,200 ms over
    // 50 work units is 24 ms the unit, and 500 work units a run of 12,000 ms.
    const probed = withRecord(fresh, probedRecord(TEN, 1_200));
    expect(planProbe(HUNDRED_OF_ONE, probed, budget())).toEqual({
      action: "run",
      estimatedMs: 12_000,
      reason: "the probe fits the budget",
      beyondTheChunk: false,
    });
    expect(
      planProbe(
        HUNDRED_OF_ONE,
        probed,
        budget({ budgetMs: 13_000, spentMs: 5_000 }),
      ),
    ).toEqual({
      action: "defer",
      estimatedMs: 12_000,
      reason: `the probe of ${cellName(HUNDRED_OF_ONE)} is estimated at 0.2 min, and 0.1 min of the budget remain`,
      beyondTheChunk: false,
    });
    expect(
      planProbe(
        HUNDRED_OF_ONE,
        probed,
        budget({ budgetMs: 10_000, spentMs: 0 }),
      ),
    ).toEqual({
      action: "defer",
      estimatedMs: 12_000,
      reason: `the probe of ${cellName(HUNDRED_OF_ONE)} is estimated at 0.2 min, more than the whole chunk of 0.2 min: give the invocation a larger --chunk-minutes`,
      beyondTheChunk: true,
    });
    // The ledgers are told apart: nothing known of the node says so.
    const onTheNode = aCell({ contracts: 1, holdersPerContract: 100 }, "node");
    expect(planProbe(onTheNode, probed, budget())).toMatchObject({
      action: "run",
      estimatedMs: null,
      reason: `nothing is known yet of the node ledger: the probe of ${cellName(onTheNode)} tells`,
    });
  });

  test("the cells an invocation selects: those of the ledger asked for, with a name that the filter takes", () => {
    const thousand = "besu-to-fabric-token-H1000-K0-C1-N4-Q3";
    expect(selectCells(SELECTION, { ledger: "node" }).map(cellName)).toEqual([
      `${thousand}-node`,
      `${thousand}-digest-node`,
      `${thousand}-packed-digest-node`,
      "besu-to-fabric-token-H100-K0-C10-N4-Q3-node",
    ]);
    expect(
      selectCells(SELECTION, { only: "H1000-K0-C1-N4-Q3" }).map(cellName),
    ).toEqual([
      thousand,
      `${thousand}-digest`,
      `${thousand}-packed-digest`,
      `${thousand}-node`,
      `${thousand}-digest-node`,
      `${thousand}-packed-digest-node`,
    ]);
    // The line of the node alone comes after the others on the node too.
    expect(
      selectCells(SELECTION, { ledger: "simulated", only: thousand }),
    ).toEqual([THOUSAND_PACKED]);
    expect(selectCells(SELECTION, { only: "no-cell-is-named-so" })).toEqual([]);
    expect(selectCells(SELECTION)).toHaveLength(7);
  });

  test("the state of an experiment: empty without its file, read off it when it is there, and refused when it is not a state of the experiment; a record replaces the one of its cell", () => {
    const directory = scratchDirectory("state");
    const file = path.join(directory, stateFileName(1));
    expect(stateFileName(2)).toBe("experiment-2-state.json");

    expect(readState(file, 1)).toEqual(emptyState(1));
    expect(emptyState(7)).toEqual({
      schemaVersion: 2,
      experiment: 7,
      cells: [],
      sweeps: [],
      superseded: [],
    });

    const state = withRecord(
      withRecord(emptyState(1), probedRecord(TEN, 900)),
      doneRecord(TEN, 1_000),
    );
    expect(state.cells).toHaveLength(1);
    expect(state.cells[0]?.status).toBe("done");
    const next = withRecord(state, doneRecord(HUNDRED_OF_ONE, 2_000));
    expect(next.cells.map((record) => record.cell)).toEqual([
      cellName(TEN),
      cellName(HUNDRED_OF_ONE),
    ]);
    // The state is done with a cell for good when its record says it was
    // measured as its cell asks: not when its probe alone ran, and not when
    // it was measured with another number of runs, or after another number
    // of warm-ups.
    const settledIn = (
      of: ExperimentState,
      cell: CampaignCellVariables,
    ): boolean => isSettled(recordOf(of, cell), cell);
    expect(settledIn(withRecord(next, probedRecord(TEN, 900)), TEN)).toBe(
      false,
    );
    expect([settledIn(next, TEN), settledIn(next, HUNDRED_OF_ONE)]).toEqual([
      true,
      true,
    ]);
    const otherRuns = withRecord(
      next,
      doneRecord(HUNDRED_OF_ONE, 2_000, CAMPAIGN.runs - 1),
    );
    expect(settledIn(otherRuns, HUNDRED_OF_ONE)).toBe(false);
    const otherWarmups: CampaignCellVariables = {
      ...HUNDRED_OF_ONE,
      warmups: HUNDRED_OF_ONE.warmups + 1,
    };
    expect(settledIn(next, otherWarmups)).toBe(false);

    // The sweeps: added at the end, then written in place of the one that
    // continues; those that never ended are the ones an invocation was
    // stopped over.
    const sweepOf = (
      cells: readonly string[],
      slotsDone: number,
    ): SweepRecord => ({
      band: "10 entries",
      ledger: "simulated",
      cells,
      runs: CAMPAIGN.runs,
      warmups: CAMPAIGN.warmups,
      slotsTotal: cells.length * (CAMPAIGN.warmups + CAMPAIGN.runs + TWIN_RUNS),
      slotsDone,
      startedAt: "2026-12-04T10:00:00.000Z",
      finishedAt: "2026-12-04T10:00:10.000Z",
      outcome: "done",
    });
    const first = sweepOf([cellName(TEN)], 23);
    const begun = {
      ...first,
      cells: [cellName(HUNDRED_OF_ONE)],
      slotsDone: 7,
      finishedAt: null,
      outcome: null,
    };
    expect(withSweep(emptyState(1), first)).toEqual({
      state: { ...emptyState(1), sweeps: [first] },
      at: 0,
    });
    const swept = withRecord(emptyState(1), doneRecord(TEN, 1_000));
    expect(withSweep({ ...swept, sweeps: [first] }, begun, 0)).toEqual({
      state: { ...swept, sweeps: [begun] },
      at: 0,
    });
    expect(
      withSweep({ ...swept, sweeps: [first] }, begun).state.sweeps,
    ).toEqual([first, begun]);
    expect(interruptedSweeps({ ...swept, sweeps: [first, begun] })).toEqual([
      { at: 1, sweep: begun },
    ]);
    expect(interruptedSweeps(swept)).toEqual([]);

    saveState(file, state);
    expect(readState(file, 1)).toEqual(state);
    expect(readdirSync(directory)).toEqual(["experiment-1-state.json"]);
    // The state is for the invocation to read and a person to look at.
    expect(readFileSync(file, "utf8").split("\n")[1]).toBe(
      '  "schemaVersion": 2,',
    );

    writeFileSync(file, JSON.stringify({ ...state, experiment: 2 }));
    expect(() => readState(file, 1)).toThrow(
      /is not a state of experiment 1 that this runner reads \(schema 2, experiment 2\)/,
    );
    // A state of the shape before the sweeps, or without its sweeps.
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, experiment: 1, cells: [] }),
    );
    expect(() => readState(file, 1)).toThrow(/is not a state of experiment 1/);
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 3, experiment: 1, cells: [] }),
    );
    expect(() => readState(file, 1)).toThrow(/is not a state of experiment 1/);
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        experiment: 1,
        cells: [],
        sweeps: "none",
      }),
    );
    expect(() => readState(file, 1)).toThrow(/is not a state of experiment 1/);
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, experiment: 1 }));
    expect(() => readState(file, 1)).toThrow(/is not a state of experiment 1/);
    expect(() => readState(file, 2)).toThrow(/is not a state of experiment 2/);
  });

  test("a cell measured in the directory of the reports already, as its cell asks: its record is read off the manifest beside its report; without either, without runs in the manifest, or with other runs than its cell asks, the cell is not one measured before", () => {
    const reportDir = scratchDirectory("measured-before");
    const name = cellName(TEN);
    const report = path.join(reportDir, `${name}.json`);
    const manifest = path.join(reportDir, `${name}.manifest.json`);
    const measured = {
      schemaVersion: 1,
      variables: { ...TEN, runs: CAMPAIGN.runs },
      ledger: "simulated",
      order: [],
      software: {},
      hardware: {},
      runs: [
        {
          name: `${name}/warmup-1`,
          measured: false,
          startedAt: "2026-12-04T10:00:02.000Z",
          durationMs: 30,
          status: "committed",
        },
        {
          name: `${name}/warmup-0`,
          measured: false,
          startedAt: "2026-12-04T10:00:00.000Z",
          durationMs: 25,
          status: "committed",
        },
        {
          name: `${name}/run-0`,
          measured: true,
          startedAt: "2026-12-04T10:00:05.000Z",
          durationMs: 20,
          status: "committed",
        },
        {
          name: `${name}/run-1`,
          measured: true,
          startedAt: "bad",
          durationMs: 20,
          status: "committed",
        },
      ],
    };

    expect(measuredAlready(TEN, reportDir)).toBeNull();
    writeFileSync(report, "{}");
    // The report alone is not enough.
    expect(measuredAlready(TEN, reportDir)).toBeNull();
    writeFileSync(manifest, JSON.stringify(measured));
    // The manifest alone is not either, and a cell of another ledger has
    // no file of its own here.
    const manifestAlone = scratchDirectory("manifest-alone");
    writeFileSync(
      path.join(manifestAlone, `${name}.manifest.json`),
      JSON.stringify(measured),
    );
    expect(measuredAlready(TEN, manifestAlone)).toBeNull();
    expect(
      measuredAlready(
        aCell({ contracts: 1, holdersPerContract: 10 }, "node"),
        reportDir,
      ),
    ).toBeNull();

    expect(measuredAlready(TEN, reportDir)).toEqual({
      cell: name,
      ledger: "simulated",
      variables: { ...TEN, runs: CAMPAIGN.runs },
      status: "done",
      startedAt: "2026-12-04T10:00:00.000Z",
      finishedAt: "2026-12-04T10:00:05.020Z",
      probeMs: 0,
      runs: CAMPAIGN.runs,
      durationMs: 5_020,
      error: null,
      measuredBefore: true,
    });
    // Measured with another number of runs, or after another number of
    // warm-ups, the cell is not one measured before: the report is that of
    // another asking.
    for (const other of [2, CAMPAIGN.runs - 1, CAMPAIGN.runs + 5]) {
      writeFileSync(
        manifest,
        JSON.stringify({ ...measured, variables: { ...TEN, runs: other } }),
      );
      expect(measuredAlready(TEN, reportDir)).toBeNull();
    }
    writeFileSync(
      manifest,
      JSON.stringify({
        ...measured,
        variables: { ...TEN, runs: CAMPAIGN.runs, warmups: TEN.warmups + 1 },
      }),
    );
    expect(measuredAlready(TEN, reportDir)).toBeNull();
    // Without the number of runs in the variables, the measured runs are
    // counted: the one the manifest holds is not what the cell asks, and
    // twenty are.
    const { runs: _runs, ...withoutRuns } = measured.variables;
    const aMeasuredRun = (index: number) => ({
      name: `${name}/run-${index}`,
      measured: true,
      startedAt: `2026-12-04T10:00:${String(index).padStart(2, "0")}.000Z`,
      durationMs: 20,
      status: "committed",
    });
    writeFileSync(
      manifest,
      JSON.stringify({
        ...measured,
        variables: withoutRuns,
        runs: measured.runs.slice(0, 3),
      }),
    );
    expect(measuredAlready(TEN, reportDir)).toBeNull();
    writeFileSync(
      manifest,
      JSON.stringify({
        ...measured,
        variables: withoutRuns,
        runs: [
          ...measured.runs.slice(0, 3),
          ...Array.from({ length: CAMPAIGN.runs - 1 }, (_, index) =>
            aMeasuredRun(index + 1),
          ),
        ],
      }),
    );
    expect(measuredAlready(TEN, reportDir)?.runs).toBe(CAMPAIGN.runs);
    writeFileSync(manifest, JSON.stringify({ ...measured, runs: [] }));
    expect(measuredAlready(TEN, reportDir)).toBeNull();
    writeFileSync(manifest, "{not json");
    expect(measuredAlready(TEN, reportDir)).toBeNull();
  });

  test("the arguments of the script: the experiment is required and is one of the four, the chunk is a number of minutes over zero, the ledger one of the two; anything else is an error that shows how the script is called", () => {
    expect(DEFAULT_CHUNK_MINUTES).toBe(10);
    expect(MAX_RUN_MS).toBe(30 * 60_000);
    expect(TWIN_RUNS).toBe(1);
    expect(
      parseRunnerArguments(["--experiment", "1"], { reportDir: "d" }),
    ).toEqual({
      experiment: 1,
      reportDir: "d",
      chunkMinutes: 10,
      only: "",
      ledger: undefined,
      remeasure: "",
      maxLoad: undefined,
    });
    expect(
      parseRunnerArguments(
        [
          "--experiment",
          "2",
          "--report-dir",
          "x",
          "--chunk-minutes",
          "0.5",
          "--only",
          "token",
          "--ledger",
          "node",
        ],
        { reportDir: "d" },
      ),
    ).toEqual({
      experiment: 2,
      reportDir: "x",
      chunkMinutes: 0.5,
      only: "token",
      ledger: "node",
      remeasure: "",
      maxLoad: undefined,
    });
    const usage =
      "usage: run-experiment.ts --experiment <1|2|3|4> [--report-dir <dir>] [--chunk-minutes <n>] [--only <text>] [--ledger <simulated|node>] [--remeasure <text>] [--max-load <n>]\n\n";
    const refusal = (argv: readonly string[]): string => {
      try {
        parseRunnerArguments(argv, { reportDir: "d" });
      } catch (error) {
        return (error as Error).message;
      }
      return "no error";
    };
    expect(refusal([])).toBe(`${usage}--experiment is required`);
    expect(refusal(["--experiment", "1", "--bogus", "1"])).toBe(
      `${usage}unknown argument --bogus`,
    );
    expect(refusal(["--experiment", "5"])).toMatch(
      /--experiment is 1, 2, 3 or 4, got 5$/,
    );
    expect(refusal(["--experiment"])).toMatch(/--experiment needs a value$/);
    expect(refusal(["--experiment", "1", "--chunk-minutes", "0"])).toMatch(
      /--chunk-minutes is a number of minutes > 0, got 0$/,
    );
    expect(refusal(["--experiment", "1", "--chunk-minutes", "soon"])).toMatch(
      /--chunk-minutes is a number of minutes > 0, got soon$/,
    );
    expect(refusal(["--experiment", "1", "--ledger", "cloud"])).toMatch(
      /--ledger is simulated or node, got cloud$/,
    );
    expect(refusal(["--only"])).toMatch(/--only needs a value$/);
  });

  test("a duration as the runner gives it; the cells of an experiment counted; and the exit code of the script", () => {
    expect(formatDuration(999)).toBe("1.0 s");
    expect(formatDuration(59_999)).toBe("60.0 s");
    expect(formatDuration(60_000)).toBe("1.0 min");
    expect(formatDuration(3_599_999)).toBe("60.0 min");
    expect(formatDuration(3_600_000)).toBe("1.00 h");
    expect(formatDuration(7_200_000)).toBe("2.00 h");

    const of = (size: number): CampaignCellVariables => committeeCell(size);
    const state: ExperimentState = {
      ...emptyState(9),
      cells: [
        doneRecord(of(1), 1_000),
        doneRecord(committeeCell(1, "node"), 1_000),
        { ...doneRecord(of(3), 1_000), status: "too-long", runs: null },
        {
          ...doneRecord(of(4), 1_000),
          status: "failed",
          runs: null,
          error: "x",
        },
        probedRecord(of(7), 1_000),
      ],
    };
    expect(
      countCells(
        COMMITTEES,
        state,
        selectCells(COMMITTEES, { ledger: "simulated" }),
      ),
    ).toEqual({
      total: 8,
      selected: 4,
      done: 2,
      tooLong: 1,
      failed: 1,
      // The cell that failed and the one whose probe alone ran are both
      // cells an invocation would run.
      pending: 2,
    });
    expect(countCells(COMMITTEES, emptyState(9), COMMITTEES.cells)).toEqual({
      total: 8,
      selected: 8,
      done: 0,
      tooLong: 0,
      failed: 0,
      pending: 8,
    });
    // A cell done with other than what its cell asks is a cell to run.
    const otherAsking = withRecord(
      withRecord(emptyState(9), doneRecord(of(1), 1_000)),
      doneRecord(of(3), 1_000, CAMPAIGN.runs - 1),
    );
    expect(
      countCells(
        COMMITTEES,
        otherAsking,
        selectCells(COMMITTEES, { ledger: "simulated" }),
      ),
    ).toEqual({
      total: 8,
      selected: 4,
      done: 1,
      tooLong: 0,
      failed: 0,
      pending: 3,
    });

    expect(exitCodeOf(chunkReportOf())).toBe(0);
    expect(exitCodeOf(chunkReportOf({ ran: [doneRecord(of(1), 1_000)] }))).toBe(
      0,
    );
    expect(
      exitCodeOf(chunkReportOf({ blocked: { ledger: "node", reason: "x" } })),
    ).toBe(3);
    expect(
      exitCodeOf(
        chunkReportOf({
          ran: [
            {
              ...doneRecord(of(1), 1_000),
              status: "failed",
              runs: null,
              error: "x",
            },
          ],
          blocked: { ledger: "node", reason: "x" },
        }),
      ),
    ).toBe(1);
    expect(exitCodeOf(chunkReportOf({ halt: "cells-remain" }))).toBe(0);
    expect(exitCodeOf(chunkReportOf({ halt: "chunk-too-small" }))).toBe(4);
    // A sweep suspended is not a failure: the invocation that follows
    // resumes it.
    expect(exitCodeOf(chunkReportOf({ halt: "suspended" }))).toBe(5);
  });
});

// ---- One invocation of the runner -------------------------------------------

/** A clock of the tests of the runner: it stands still until a step of the runner is told how long it took. */
interface FakeClock {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
}

/** A clock that starts at a fixed instant. */
function clockOf(): FakeClock {
  let at = Date.parse("2026-12-04T10:00:00.000Z");
  return {
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

/** One call a cell runner of the tests got. */
interface FakeCall {
  /** The cells of the call by name, in order: one alone for a probe. */
  readonly cells: readonly string[];
  /** True of a probe: one run, no report. */
  readonly probe: boolean;
  readonly runs: number;
  readonly warmups: number;
}

/** How a cell runner of the tests behaves: how long one run of a cell takes, what throws, and what it tells after a run. */
interface FakeBehaviour {
  readonly slotMs: (variables: CampaignCellVariables) => number;
  /** What the call throws, by the cells of the call and whether it is a probe. */
  readonly fail?: (
    cells: readonly CampaignCellVariables[],
    probe: boolean,
  ) => Error | undefined;
  /** Called once a run is over and the scenario it ran on is released. */
  readonly afterRun?: () => void;
}

/** A result of a cell as a reporter gives it when it wrote no report: the tests of the loop read the loop, not the reporter. */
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

/**
 * A cell runner that runs nothing. Each call notes what it was asked; a
 * call that is told to throw throws at once, and is noted all the same.
 * Like the reporter, it builds a scenario through the factory it is given
 * for every run of every cell of a sweep, the twin of a cell included, and
 * releases it once the run is over: a run at a time for the first cell of
 * the sweep, then the others, warm-ups first. And as the reporter does, it
 * takes no slot the journal it is given holds, asks the journal before it
 * takes one, hands the sweep back when it may not, and persists each slot
 * as it ends.
 */
function fakeRunnerOf(
  clock: FakeClock,
  behaviour: FakeBehaviour,
): {
  readonly runner: CellRunner;
  readonly calls: FakeCall[];
  /** The cells whose scenario was built, a run at a time. */
  readonly built: string[];
} {
  const calls: FakeCall[] = [];
  const built: string[] = [];
  const runner: CellRunner = async (cells, options) => {
    const probe = options.writeReport === false;
    calls.push({
      cells: cells.map(cellName),
      probe,
      runs: options.runs,
      warmups: options.warmups ?? 0,
    });
    const error = behaviour.fail?.(cells, probe);
    if (error !== undefined) {
      throw error;
    }
    const journal = options.journal;
    const ended = new Set(journal?.slots.map((slot) => slot.slot) ?? []);
    const rounds = probe ? options.runs : options.runs + (options.warmups ?? 0);
    const twins = probe ? 0 : TWIN_RUNS * cells.length;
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
        throw new SweepSuspendedError(slot, rounds * cells.length + twins);
      }
      const scenario = await options.scenarioFactory(variables);
      const ms = behaviour.slotMs(variables);
      const startedAt = new Date(clock.now()).toISOString();
      built.push(cellName(variables));
      clock.advance(ms);
      await scenario.dispose?.();
      behaviour.afterRun?.();
      journal?.persist(
        twin
          ? {
              kind: "twin",
              slot,
              cell: index,
              startedAt,
              durationMs: ms,
              result: { status: "committed", checkedTransitions: 1 },
            }
          : {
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
            },
      );
    };
    for (let round = 0; round < rounds; round += 1) {
      for (const [index, variables] of cells.entries()) {
        await take(round * cells.length + index, index, variables, false);
      }
    }
    // The twin of a cell comes after every run, and to a sweep alone: a
    // probe builds none.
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

/**
 * A cell runner that builds no scenario through the factory it is given,
 * as a reporter without the seam would: it notes its calls and answers
 * bare results.
 */
function runnerWithoutTheSeam(clock: FakeClock): {
  readonly runner: CellRunner;
  readonly calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  const runner: CellRunner = async (cells, options) => {
    calls.push({
      cells: cells.map(cellName),
      probe: options.writeReport === false,
      runs: options.runs,
      warmups: options.warmups ?? 0,
    });
    const slots =
      options.writeReport === false
        ? options.runs
        : options.runs + (options.warmups ?? 0) + TWIN_RUNS;
    clock.advance(slots * 1_000);
    return cells.map((variables) => bareResult(variables, options));
  };
  return { runner, calls };
}

const ONE = cellName(committeeCell(1));
const THREE = cellName(committeeCell(3));
const FOUR = cellName(committeeCell(4));
const SEVEN = cellName(committeeCell(7));

/** What the fake runner was asked, call by call: its cells, whether it was the probe, the measured runs and the warm-ups. */
function askedOf(calls: readonly FakeCall[]): unknown[][] {
  return calls.map((call) => [
    call.cells.join(", "),
    call.probe,
    call.runs,
    call.warmups,
  ]);
}

/** One run of a cell takes a second a member of its committee: the cost per entry then grows with the committee, as the work of a run does only in part. */
const aSecondAMember = (cell: CampaignCellVariables): number =>
  1_000 * cell.committeeSize;

/** One run of a cell takes half a second a member and half a second for the target it is written to, which is the work of a run: every cell then costs the same per work unit, and the estimates of the runner are exact. */
const aRunOf = (cell: CampaignCellVariables): number =>
  500 * (cell.committeeSize + 1);

/**
 * The experiment of the committees as the tests of the loop run it: three
 * measured runs after one warm-up, so that the numbers stay small. A cell
 * is five runs in a sweep (its warm-up, its measured runs and its twin).
 */
const SMALL: ExperimentDefinition = {
  ...COMMITTEES,
  cells: COMMITTEES.cells.map((cell) => ({ ...cell, runs: 3, warmups: 1 })),
};

/** An invocation of the tests over the cells of SMALL on the simulated pair, through the runner and the clock given. */
function invocationOf(
  reportDir: string,
  clock: FakeClock,
  runner: CellRunner,
  lines: string[],
  overrides: Partial<RunChunkOptions> = {},
): Promise<ChunkReport> {
  return runChunk({
    experiment: SMALL,
    reportDir,
    ledger: "simulated",
    cellRunner: runner,
    now: clock.now,
    log: (line) => lines.push(line),
    ...overrides,
  });
}

/** The line the runner writes for a cell that was measured again because its state record holds another asking. */
const measuredAgain = (cell: string, had: number, warmups: number): string =>
  `${cell}: measured with ${had} measured runs after ${warmups} warm-ups, and its cell asks for 3 after 1; measured again`;

describe("One invocation of the runner", () => {
  test("the cells of a band that fit the chunk are probed, then swept together: the reporter gets them in one call, the state says how far the sweep is after each of its runs, and the time of a cell in the sweep is its own", async () => {
    const reportDir = scratchDirectory("sweep");
    const clock = clockOf();
    const stateFile = path.join(reportDir, stateFileName(9));
    // What the state says of the sweep after each run, read as the run is over.
    const afterRuns: number[] = [];
    const { runner, calls, built } = fakeRunnerOf(clock, {
      slotMs: aRunOf,
      afterRun: () => {
        const sweep = existsSync(stateFile)
          ? readState(stateFile, 9).sweeps.at(-1)
          : undefined;
        if (sweep !== undefined && sweep.outcome === null) {
          afterRuns.push(sweep.slotsDone);
        }
      },
    });
    const lines: string[] = [];

    const report = await invocationOf(reportDir, clock, runner, lines);

    // One probe a cell, then every cell of the band in one call: three
    // measured runs after one warm-up.
    expect(askedOf(calls)).toEqual([
      [ONE, true, 1, 0],
      [THREE, true, 1, 0],
      [FOUR, true, 1, 0],
      [SEVEN, true, 1, 0],
      [`${ONE}, ${THREE}, ${FOUR}, ${SEVEN}`, false, 3, 1],
    ]);
    // The sweep is the reporter's: its runs interleave the cells, a run of
    // the first cell, then one of each of the others. (The four scenarios
    // built before the sweep are those of the probes.)
    expect(built.slice(4)).toEqual(
      Array.from({ length: 5 }, () => [ONE, THREE, FOUR, SEVEN]).flat(),
    );
    // A run of ONE takes a second, of THREE two, of FOUR two and a half,
    // of SEVEN four; a cell is five runs in the sweep, its probe apart.
    expect(
      report.ran.map((cell) => [
        cell.cell,
        cell.status,
        cell.probeMs,
        cell.runs,
        cell.durationMs,
        cell.startedAt,
        cell.finishedAt,
      ]),
    ).toEqual([
      [
        ONE,
        "done",
        1_000,
        3,
        6_000,
        "2026-12-04T10:00:00.000Z",
        "2026-12-04T10:00:57.000Z",
      ],
      [
        THREE,
        "done",
        2_000,
        3,
        12_000,
        "2026-12-04T10:00:01.000Z",
        "2026-12-04T10:00:57.000Z",
      ],
      [
        FOUR,
        "done",
        2_500,
        3,
        15_000,
        "2026-12-04T10:00:03.000Z",
        "2026-12-04T10:00:57.000Z",
      ],
      [
        SEVEN,
        "done",
        4_000,
        3,
        24_000,
        "2026-12-04T10:00:05.500Z",
        "2026-12-04T10:00:57.000Z",
      ],
    ]);
    expect(report.ran[0]).toMatchObject({
      ledger: "simulated",
      variables: { ...committeeCell(1), runs: 3, warmups: 1 },
      error: null,
    });
    expect(report).toMatchObject({
      experiment: 9,
      title: "Cost by committee size",
      reportDir,
      stateFile,
      blocked: null,
      chunkMinutes: 10,
    });
    expect([report.halt, report.elapsedMs, exitCodeOf(report)]).toEqual([
      "settled",
      57_000,
      0,
    ]);
    expect(report.stopped).toBe(
      "every selected cell is done, too long, or was tried in this invocation",
    );
    expect(report.counts).toEqual({
      total: 8,
      selected: 4,
      done: 4,
      tooLong: 0,
      failed: 0,
      pending: 0,
    });
    expect(lines).toEqual([
      `${ONE}: probing (simulated, 1,000 entries)`,
      `${ONE}: a run takes 1.0 s; 3 measured runs`,
      `${THREE}: probing (simulated, 1,000 entries)`,
      `${THREE}: a run takes 2.0 s; 3 measured runs`,
      `${FOUR}: probing (simulated, 1,000 entries)`,
      `${FOUR}: a run takes 2.5 s; 3 measured runs`,
      `${SEVEN}: probing (simulated, 1,000 entries)`,
      `${SEVEN}: a run takes 4.0 s; 3 measured runs`,
      `${ONE}, ${THREE}, ${FOUR}, ${SEVEN}: a sweep of 4 cells, 20 runs interleaved`,
      `${ONE}: done in 6.0 s`,
      `${THREE}: done in 12.0 s`,
      `${FOUR}: done in 15.0 s`,
      `${SEVEN}: done in 24.0 s`,
    ]);
    expect(afterRuns).toEqual(Array.from({ length: 20 }, (_, k) => k + 1));
    const state = readState(stateFile, 9);
    expect(state.cells.map((cell) => cell.cell)).toEqual([
      ONE,
      THREE,
      FOUR,
      SEVEN,
    ]);
    expect(state.sweeps).toEqual([
      {
        band: "1,000 entries",
        ledger: "simulated",
        cells: [ONE, THREE, FOUR, SEVEN],
        runs: 3,
        warmups: 1,
        slotsTotal: 20,
        slotsDone: 20,
        startedAt: "2026-12-04T10:00:09.500Z",
        finishedAt: "2026-12-04T10:00:57.000Z",
        outcome: "done",
      },
    ]);

    // With nothing left, an invocation runs nothing and says so.
    calls.length = 0;
    const again = await invocationOf(reportDir, clock, runner, []);
    expect(calls).toEqual([]);
    expect(again.ran).toEqual([]);
    expect([again.halt, again.elapsedMs]).toEqual(["settled", 0]);
    expect(readState(stateFile, 9).sweeps).toHaveLength(1);
  });

  test("a band that does not fit the chunk is swept in as many sweeps as it takes, the cells probed once; a sweep over which the budget is spent is suspended and the invocation ends with 5, and the next invocation resumes it without probing again", async () => {
    const reportDir = scratchDirectory("split-band");
    const clock = clockOf();
    const { runner, calls } = fakeRunnerOf(clock, { slotMs: aRunOf });
    const stateFile = path.join(reportDir, stateFileName(9));
    const invocation = (
      lines: string[],
      chunkMinutes = 0.42,
    ): Promise<ChunkReport> =>
      invocationOf(reportDir, clock, runner, lines, { chunkMinutes });

    // The probes take 9.5 s of the 25.2 s. The sweep of ONE and THREE, 15 s
    // on the word of the probes, fits after them and ends at 24.5 s; FOUR
    // does not fit beside them. FOUR is swept alone after it: its first
    // slot is taken at 24.5 s and ends at 27 s, and the budget is spent
    // when the second would begin.
    const firstLines: string[] = [];
    const first = await invocation(firstLines);
    expect(askedOf(calls)).toEqual([
      [ONE, true, 1, 0],
      [THREE, true, 1, 0],
      [FOUR, true, 1, 0],
      [SEVEN, true, 1, 0],
      [`${ONE}, ${THREE}`, false, 3, 1],
      [FOUR, false, 3, 1],
    ]);
    expect(first.ran.map((cell) => cell.cell)).toEqual([ONE, THREE]);
    expect(firstLines.slice(8)).toEqual([
      `${ONE}, ${THREE}: a sweep of 2 cells, 10 runs interleaved`,
      `${ONE}: done in 6.0 s`,
      `${THREE}: done in 12.0 s`,
      `${FOUR}: a sweep of 1 cell, 5 runs interleaved`,
    ]);
    expect(first.stopped).toBe(
      `the budget of the chunk is spent over the sweep of ${FOUR}: 1 of 5 runs ended, and the next invocation resumes it`,
    );
    expect([first.halt, first.elapsedMs, exitCodeOf(first)]).toEqual([
      "suspended",
      27_000,
      5,
    ]);
    expect(first.suspended).toEqual([
      { cells: [FOUR], slotsDone: 1, slotsTotal: 5, waits: false },
    ]);
    expect(first.counts).toEqual({
      total: 8,
      selected: 4,
      done: 2,
      tooLong: 0,
      failed: 0,
      pending: 2,
    });
    // SEVEN was probed and waits for its sweep; FOUR is in a sweep that is
    // suspended. (A record written again moves to the end of the state.)
    expect(
      readState(stateFile, 9).cells.map((cell) => [cell.cell, cell.status]),
    ).toEqual([
      [FOUR, "probed"],
      [SEVEN, "probed"],
      [ONE, "done"],
      [THREE, "done"],
    ]);

    // The next invocation, given a chunk that holds what remains, resumes
    // the sweep of FOUR after its first run, then sweeps SEVEN: no probe.
    calls.length = 0;
    const secondLines: string[] = [];
    const second = await invocation(secondLines, 1);
    expect(askedOf(calls)).toEqual([
      [FOUR, false, 3, 1],
      [SEVEN, false, 3, 1],
    ]);
    expect(secondLines).toEqual([
      `${FOUR}: the sweep is resumed after 1 of 5 runs; 4 remain`,
      `${FOUR}: done in 15.0 s`,
      `${SEVEN}: a sweep of 1 cell, 5 runs interleaved`,
      `${SEVEN}: done in 24.0 s`,
    ]);
    expect(second.ran.map((cell) => cell.cell)).toEqual([FOUR, SEVEN]);
    expect([second.halt, second.elapsedMs, exitCodeOf(second)]).toEqual([
      "settled",
      30_000,
      0,
    ]);
    expect(
      readState(stateFile, 9).sweeps.map((sweep) => [
        sweep.cells,
        sweep.outcome,
        sweep.slotsDone,
      ]),
    ).toEqual([
      [[ONE, THREE], "done", 10],
      [[FOUR], "done", 5],
      [[SEVEN], "done", 5],
    ]);
    expect(second.suspended).toEqual([]);
  });

  test("a block whose measured runs are estimated longer than the whole chunk is swept all the same: the chunk holds its probe and two of its slots, the invocation is suspended and the script exits with 5, and the next invocation finishes the sweep", async () => {
    const reportDir = scratchDirectory("longer-than-the-chunk");
    const clock = clockOf();
    const { runner, calls, built } = fakeRunnerOf(clock, {
      slotMs: aRunOf,
    });
    const only = { only: SEVEN, chunkMinutes: 0.2 };
    const stateFile = path.join(reportDir, stateFileName(9));

    const report = await invocationOf(reportDir, clock, runner, [], only);

    // Its probe ran, then two of the five slots of its sweep.
    expect(askedOf(calls)).toEqual([
      [SEVEN, true, 1, 0],
      [SEVEN, false, 3, 1],
    ]);
    expect(built).toHaveLength(3);
    expect(report.ran).toEqual([]);
    expect(report.stopped).toBe(
      `the budget of the chunk is spent over the sweep of ${SEVEN}: 2 of 5 runs ended, and the next invocation resumes it`,
    );
    expect([report.halt, report.blocked, exitCodeOf(report)]).toEqual([
      "suspended",
      null,
      5,
    ]);
    expect(report.counts).toEqual({
      total: 8,
      selected: 1,
      done: 0,
      tooLong: 0,
      failed: 0,
      pending: 1,
    });
    expect(readState(stateFile, 9).sweeps).toMatchObject([
      { cells: [SEVEN], slotsDone: 2, slotsTotal: 5, outcome: null },
    ]);

    // The same chunk, the invocation that follows: the sweep is resumed
    // and ends in it.
    calls.length = 0;
    const lines: string[] = [];
    const held = await invocationOf(reportDir, clock, runner, lines, only);
    expect(askedOf(calls)).toEqual([[SEVEN, false, 3, 1]]);
    expect(lines).toEqual([
      `${SEVEN}: the sweep is resumed after 2 of 5 runs; 3 remain`,
      `${SEVEN}: done in 24.0 s`,
    ]);
    expect([held.halt, exitCodeOf(held)]).toEqual(["settled", 0]);
  });

  test("a run past half an hour makes its cell too long: the cell is recorded so and left for good, and the cells of its band that remain are swept without it", async () => {
    const reportDir = scratchDirectory("too-long");
    const clock = clockOf();
    const lines: string[] = [];
    // The three smallest cells are quick; a run of the largest takes half
    // an hour and a millisecond more.
    const { runner, calls } = fakeRunnerOf(clock, {
      slotMs: (cell) =>
        cell.committeeSize === 7 ? MAX_RUN_MS + 1 : aRunOf(cell),
    });
    const invocation = (): Promise<ChunkReport> =>
      invocationOf(reportDir, clock, runner, lines);

    // The probe of the cell too long spends the chunk: nothing is swept.
    const first = await invocation();
    expect(first.ran.map((cell) => [cell.cell, cell.status])).toEqual([
      [SEVEN, "too-long"],
    ]);
    // Too long on its probe alone: no measured runs were started.
    expect(first.ran[0]).toMatchObject({
      probeMs: MAX_RUN_MS + 1,
      runs: null,
      durationMs: MAX_RUN_MS + 1,
      error: null,
      variables: { runs: 3 },
    });
    expect(lines).toContain(`${SEVEN}: too long, its probe took 30.0 min`);
    expect(first.counts).toEqual({
      total: 8,
      selected: 4,
      done: 0,
      tooLong: 1,
      failed: 0,
      pending: 3,
    });
    expect([first.halt, exitCodeOf(first)]).toEqual(["cells-remain", 0]);

    // The cell too long is not taken again; the others are swept.
    calls.length = 0;
    const second = await invocation();
    expect(askedOf(calls)).toEqual([
      [`${ONE}, ${THREE}, ${FOUR}`, false, 3, 1],
    ]);
    expect(second.ran.map((cell) => [cell.cell, cell.status])).toEqual([
      [ONE, "done"],
      [THREE, "done"],
      [FOUR, "done"],
    ]);
    expect(second.counts).toEqual({
      total: 8,
      selected: 4,
      done: 3,
      tooLong: 1,
      failed: 0,
      pending: 0,
    });
    expect(second.stopped).toBe(
      "every selected cell is done, too long, or was tried in this invocation",
    );
  });

  test("a cell whose sweep fails is recorded failed with what failed; the invocation is over with the code 1, the one that follows tries the cell again, once, and the one after that measures it once the cause is gone", async () => {
    const reportDir = scratchDirectory("failed");
    const clock = clockOf();
    const lines: string[] = [];
    const stateFile = path.join(reportDir, stateFileName(9));
    let refusing = true;
    const { runner, calls } = fakeRunnerOf(clock, {
      slotMs: aRunOf,
      fail: (cells, probe) =>
        !probe && refusing && cells.some((cell) => cell.committeeSize === 4)
          ? new Error("the escrow refused every approval")
          : undefined,
    });
    const invocation = (): Promise<ChunkReport> =>
      invocationOf(reportDir, clock, runner, lines, { only: FOUR });

    const first = await invocation();
    expect(askedOf(calls)).toEqual([
      [FOUR, true, 1, 0],
      [FOUR, false, 3, 1],
    ]);
    expect(lines).toEqual([
      `${FOUR}: probing (simulated, 1,000 entries)`,
      `${FOUR}: a run takes 2.5 s; 3 measured runs`,
      `${FOUR}: a sweep of 1 cell, 5 runs interleaved`,
      `${FOUR}: failed, the escrow refused every approval`,
    ]);
    expect(first.ran).toHaveLength(1);
    expect(first.ran[0]).toMatchObject({
      cell: FOUR,
      status: "failed",
      probeMs: 2_500,
      runs: null,
      durationMs: 2_500,
      error: "the escrow refused every approval",
    });
    expect(first.counts).toEqual({
      total: 8,
      selected: 1,
      done: 0,
      tooLong: 0,
      failed: 1,
      // The cell that failed is one a later invocation would run.
      pending: 1,
    });
    expect([first.halt, exitCodeOf(first)]).toEqual(["settled", 1]);
    // The sweep says it failed.
    expect(readState(stateFile, 9).sweeps).toMatchObject([
      { cells: [FOUR], outcome: "failed", slotsDone: 0 },
    ]);

    // The invocation that follows tries the cell again, once: its probe,
    // then its sweep, which throws again. The line says what failed before.
    calls.length = 0;
    lines.length = 0;
    const again = await invocation();
    expect(askedOf(calls)).toEqual([
      [FOUR, true, 1, 0],
      [FOUR, false, 3, 1],
    ]);
    expect(lines).toEqual([
      `${FOUR}: failed in an earlier invocation (the escrow refused every approval); tried again`,
      `${FOUR}: probing (simulated, 1,000 entries)`,
      `${FOUR}: a run takes 2.5 s; 3 measured runs`,
      `${FOUR}: a sweep of 1 cell, 5 runs interleaved`,
      `${FOUR}: failed, the escrow refused every approval`,
    ]);
    expect([again.halt, exitCodeOf(again)]).toEqual(["settled", 1]);

    // With the cause gone, the invocation after that measures the cell,
    // and nothing of the selection remains.
    refusing = false;
    calls.length = 0;
    lines.length = 0;
    const third = await invocation();
    expect(askedOf(calls)).toEqual([
      [FOUR, true, 1, 0],
      [FOUR, false, 3, 1],
    ]);
    expect(lines.slice(2)).toEqual([
      `${FOUR}: a run takes 2.5 s; 3 measured runs`,
      `${FOUR}: a sweep of 1 cell, 5 runs interleaved`,
      `${FOUR}: done in 15.0 s`,
    ]);
    expect(third.ran.map((cell) => [cell.cell, cell.status])).toEqual([
      [FOUR, "done"],
    ]);
    expect(third.counts).toEqual({
      total: 8,
      selected: 1,
      done: 1,
      tooLong: 0,
      failed: 0,
      pending: 0,
    });
    expect([third.halt, exitCodeOf(third)]).toEqual(["settled", 0]);
  });

  test("a sweep of several cells that fails names no cell at fault: each cell is then measured alone, and only the one that fails alone is recorded failed", async () => {
    const reportDir = scratchDirectory("isolation");
    const clock = clockOf();
    const lines: string[] = [];
    const { runner, calls } = fakeRunnerOf(clock, {
      slotMs: aRunOf,
      fail: (cells, probe) =>
        !probe && cells.some((cell) => cell.committeeSize === 4)
          ? new Error("the escrow refused every approval")
          : undefined,
    });

    const report = await invocationOf(reportDir, clock, runner, lines);

    expect(askedOf(calls).slice(4)).toEqual([
      [`${ONE}, ${THREE}, ${FOUR}, ${SEVEN}`, false, 3, 1],
      [ONE, false, 3, 1],
      [THREE, false, 3, 1],
      [FOUR, false, 3, 1],
      [SEVEN, false, 3, 1],
    ]);
    expect(lines.slice(8)).toEqual([
      `${ONE}, ${THREE}, ${FOUR}, ${SEVEN}: a sweep of 4 cells, 20 runs interleaved`,
      "the sweep failed, the escrow refused every approval; each of its cells is measured alone, to find the one at fault",
      `${ONE}: a sweep of 1 cell, 5 runs interleaved`,
      `${ONE}: done in 6.0 s`,
      `${THREE}: a sweep of 1 cell, 5 runs interleaved`,
      `${THREE}: done in 12.0 s`,
      `${FOUR}: a sweep of 1 cell, 5 runs interleaved`,
      `${FOUR}: failed, the escrow refused every approval`,
      `${SEVEN}: a sweep of 1 cell, 5 runs interleaved`,
      `${SEVEN}: done in 24.0 s`,
    ]);
    expect(report.ran.map((cell) => [cell.cell, cell.status])).toEqual([
      [ONE, "done"],
      [THREE, "done"],
      [FOUR, "failed"],
      [SEVEN, "done"],
    ]);
    expect(report.counts).toEqual({
      total: 8,
      selected: 4,
      done: 3,
      tooLong: 0,
      failed: 1,
      pending: 1,
    });
    expect([report.halt, exitCodeOf(report)]).toEqual(["settled", 1]);
    expect(
      readState(path.join(reportDir, stateFileName(9)), 9).sweeps.map(
        (sweep) => [sweep.cells.length, sweep.outcome],
      ),
    ).toEqual([
      [4, "failed"],
      [1, "done"],
      [1, "done"],
      [1, "failed"],
      [1, "done"],
    ]);
  });

  test("a probe that fails makes its cell failed too, and the invocation takes the cell no more", async () => {
    const reportDir = scratchDirectory("failed-probe");
    const clock = clockOf();
    const { runner } = fakeRunnerOf(clock, {
      slotMs: () => 1_000,
      fail: (_cells, probe) =>
        probe ? new Error("the source would not seed") : undefined,
    });

    const report = await invocationOf(reportDir, clock, runner, [], {
      only: THREE,
    });

    expect(report.ran).toEqual([
      {
        cell: THREE,
        ledger: "simulated",
        variables: SMALL.cells.find((cell) => cellName(cell) === THREE),
        status: "failed",
        startedAt: "2026-12-04T10:00:00.000Z",
        finishedAt: "2026-12-04T10:00:00.000Z",
        probeMs: 0,
        runs: null,
        durationMs: 0,
        error: "the source would not seed",
      },
    ]);
    expect([report.halt, exitCodeOf(report)]).toEqual(["settled", 1]);
    expect(report.stopped).toBe(
      "every selected cell is done, too long, or was tried in this invocation",
    );
    expect(report.counts).toEqual({
      total: 8,
      selected: 1,
      done: 0,
      tooLong: 0,
      failed: 1,
      pending: 1,
    });
  });

  test("a cell whose probe failed is left to the invocation that follows, and the others of its band are measured without it", async () => {
    const reportDir = scratchDirectory("failed-probe-among-others");
    const clock = clockOf();
    const { runner, calls } = fakeRunnerOf(clock, {
      slotMs: aRunOf,
      fail: (cells, probe) =>
        probe && cells[0]?.committeeSize === 3
          ? new Error("the source would not seed")
          : undefined,
    });

    const report = await invocationOf(reportDir, clock, runner, []);

    // The probe of THREE failed; the sweep holds the three others, and
    // this invocation asks for THREE no more.
    expect(askedOf(calls)).toEqual([
      [ONE, true, 1, 0],
      [THREE, true, 1, 0],
      [FOUR, true, 1, 0],
      [SEVEN, true, 1, 0],
      [`${ONE}, ${FOUR}, ${SEVEN}`, false, 3, 1],
    ]);
    expect(report.ran.map((cell) => [cell.cell, cell.status])).toEqual([
      [THREE, "failed"],
      [ONE, "done"],
      [FOUR, "done"],
      [SEVEN, "done"],
    ]);
    expect([report.halt, exitCodeOf(report)]).toEqual(["settled", 1]);
    expect(report.counts).toEqual({
      total: 8,
      selected: 4,
      done: 3,
      tooLong: 0,
      failed: 1,
      pending: 1,
    });

    // The invocation that follows takes THREE alone, from its probe.
    const { runner: sound, calls: nextCalls } = fakeRunnerOf(clock, {
      slotMs: aRunOf,
    });
    const lines: string[] = [];
    const next = await invocationOf(reportDir, clock, sound, lines);
    expect(askedOf(nextCalls)).toEqual([
      [THREE, true, 1, 0],
      [THREE, false, 3, 1],
    ]);
    expect(lines).toEqual([
      `${THREE}: failed in an earlier invocation (the source would not seed); tried again`,
      `${THREE}: probing (simulated, 1,000 entries)`,
      `${THREE}: a run takes 2.0 s; 3 measured runs`,
      `${THREE}: a sweep of 1 cell, 5 runs interleaved`,
      `${THREE}: done in 12.0 s`,
    ]);
    expect([next.halt, exitCodeOf(next)]).toEqual(["settled", 0]);
    expect(next.counts).toEqual({
      total: 8,
      selected: 4,
      done: 4,
      tooLong: 0,
      failed: 0,
      pending: 0,
    });
  });

  test("a cell of the node cannot run through a reporter that builds no scenario through the factory it was given: the invocation stops, the cells wait with no measured record, and the script exits with 3; the same reporter is trusted with the simulated pair", async () => {
    const reportDir = scratchDirectory("blocked");
    const clock = clockOf();
    const { runner, calls } = runnerWithoutTheSeam(clock);
    const lines: string[] = [];

    const report = await invocationOf(reportDir, clock, runner, lines, {
      ledger: "node",
    });

    // The probes ran; the one sweep of the four cells built nothing.
    expect(calls.map((call) => [call.cells.length, call.probe])).toEqual([
      [1, true],
      [1, true],
      [1, true],
      [1, true],
      [4, false],
    ]);
    expect(report.ran).toEqual([]);
    expect(report.blocked).toEqual({
      ledger: "node",
      reason: new ScenarioFactoryIgnoredError("node").message,
    });
    expect(report.stopped).toBe(
      "the node ledger cannot run in this build, and its cells wait",
    );
    expect([report.halt, exitCodeOf(report)]).toEqual(["blocked", 3]);
    const state = readState(path.join(reportDir, stateFileName(9)), 9);
    expect(state.cells.map((cell) => cell.status)).toEqual([
      "probed",
      "probed",
      "probed",
      "probed",
    ]);
    expect(state.sweeps.map((sweep) => sweep.outcome)).toEqual(["failed"]);

    // On the simulated pair the same reporter is trusted.
    const onThePair = await invocationOf(
      scratchDirectory("trusted"),
      clock,
      runnerWithoutTheSeam(clock).runner,
      [],
    );
    expect([onThePair.halt, exitCodeOf(onThePair)]).toEqual(["settled", 0]);
  });

  test("a cell measured in the directory already is recorded as it stands, wherever it stands in the band, not run again, and costs the invocation nothing; the cells after it are still probed and swept", async () => {
    const reportDir = scratchDirectory("measured-before");
    const clock = clockOf();
    const { runner, calls } = fakeRunnerOf(clock, { slotMs: aRunOf });
    const lines: string[] = [];
    // The report of the cell of three members and the manifest beside it,
    // from a campaign that measured it before; and a state in which the
    // smallest cell was too long, so that nothing is known of what a run
    // costs.
    writeFileSync(path.join(reportDir, `${THREE}.json`), "{}");
    writeFileSync(
      path.join(reportDir, `${THREE}.manifest.json`),
      JSON.stringify({
        schemaVersion: 1,
        variables: { ...committeeCell(3), runs: 3, warmups: 1 },
        ledger: "simulated",
        order: [],
        software: {},
        hardware: {},
        runs: [
          {
            name: `${THREE}/warmup-0`,
            measured: false,
            startedAt: "2026-12-03T09:00:00.000Z",
            durationMs: 4_000,
            status: "committed",
          },
          {
            name: `${THREE}/run-0`,
            measured: true,
            startedAt: "2026-12-03T09:00:10.000Z",
            durationMs: 4_000,
            status: "committed",
          },
        ],
      }),
    );
    const tooLong: CellRecord = {
      cell: ONE,
      ledger: "simulated",
      variables: committeeCell(1),
      status: "too-long",
      startedAt: "2026-12-04T09:00:00.000Z",
      finishedAt: "2026-12-04T09:30:00.000Z",
      probeMs: MAX_RUN_MS + 1,
      runs: null,
      durationMs: MAX_RUN_MS + 1,
      error: null,
    };
    saveState(
      path.join(reportDir, stateFileName(9)),
      withRecord(emptyState(9), tooLong),
    );

    const report = await invocationOf(reportDir, clock, runner, lines);

    // The cell of three members was asked for nothing. The ones of four
    // and of seven members, which nothing is known about, were probed:
    // the first as a first probe, and swept together.
    expect(askedOf(calls)).toEqual([
      [FOUR, true, 1, 0],
      [SEVEN, true, 1, 0],
      [`${FOUR}, ${SEVEN}`, false, 3, 1],
    ]);
    expect(lines).toEqual([
      `${THREE}: measured in this directory already; its report and its manifest are kept`,
      `${FOUR}: probing (simulated, 1,000 entries)`,
      `${FOUR}: a run takes 2.5 s; 3 measured runs`,
      `${SEVEN}: probing (simulated, 1,000 entries)`,
      `${SEVEN}: a run takes 4.0 s; 3 measured runs`,
      `${FOUR}, ${SEVEN}: a sweep of 2 cells, 10 runs interleaved`,
      `${FOUR}: done in 15.0 s`,
      `${SEVEN}: done in 24.0 s`,
    ]);
    expect(report.ran.map((cell) => cell.cell)).toEqual([THREE, FOUR, SEVEN]);
    expect(report.ran[0]).toEqual({
      cell: THREE,
      ledger: "simulated",
      variables: { ...committeeCell(3), runs: 3, warmups: 1 },
      status: "done",
      startedAt: "2026-12-03T09:00:00.000Z",
      finishedAt: "2026-12-03T09:00:14.000Z",
      probeMs: 0,
      runs: 3,
      durationMs: 14_000,
      error: null,
      measuredBefore: true,
    });
    // Only the probes and the sweep of the other two took time of the chunk.
    expect(report.elapsedMs).toBe(39_000);
    expect(report.counts).toEqual({
      total: 8,
      selected: 4,
      done: 3,
      tooLong: 1,
      failed: 0,
      pending: 0,
    });
    // Its report and its manifest are as they were.
    expect(readFileSync(path.join(reportDir, `${THREE}.json`), "utf8")).toBe(
      "{}",
    );
    const table = formatChunkTable(report);
    expect(table).toContain(
      `| ${THREE} | 1,000 entries | simulated | packed | done, measured before | 3 | none | 14.0 s |`,
    );
    expect(table).toContain(
      `| ${FOUR} | 1,000 entries | simulated | packed | done | 3 | 2.5 s | 15.0 s |`,
    );
  });

  test("a cell done in the state with other than what its cell asks is measured again from its probe, after a line that says what it had; one that the directory holds as its cell asks, whatever the state says, is kept", async () => {
    const reportDir = scratchDirectory("another-asking");
    const clock = clockOf();
    const { runner, calls } = fakeRunnerOf(clock, { slotMs: aRunOf });
    const lines: string[] = [];
    // A former invocation measured the cells of one and of three members
    // with two runs; the cells ask for three since.
    const former = withRecord(
      withRecord(emptyState(9), doneRecord(committeeCell(1), 1_000, 2, 1)),
      doneRecord(committeeCell(3), 2_000, 2, 1),
    );
    saveState(path.join(reportDir, stateFileName(9)), former);
    // The cell of four members was measured as its cell asks by another
    // experiment of this directory: the state of this one says nothing of
    // it.
    writeFileSync(path.join(reportDir, `${FOUR}.json`), "{}");
    writeFileSync(
      path.join(reportDir, `${FOUR}.manifest.json`),
      JSON.stringify({
        schemaVersion: 1,
        variables: { ...committeeCell(4), runs: 3, warmups: 1 },
        ledger: "simulated",
        order: [],
        software: {},
        hardware: {},
        runs: [
          {
            name: `${FOUR}/run-0`,
            measured: true,
            startedAt: "2026-12-03T09:00:00.000Z",
            durationMs: 4_000,
            status: "committed",
          },
        ],
      }),
    );

    const report = await invocationOf(reportDir, clock, runner, lines);

    // The cells of one and of three members were asked for everything
    // again, the one of seven for its probe and sweep; the one of four
    // members for nothing.
    expect(askedOf(calls)).toEqual([
      [ONE, true, 1, 0],
      [THREE, true, 1, 0],
      [SEVEN, true, 1, 0],
      [`${ONE}, ${THREE}, ${SEVEN}`, false, 3, 1],
    ]);
    expect(lines).toEqual([
      `${FOUR}: measured in this directory already; its report and its manifest are kept`,
      measuredAgain(ONE, 2, 1),
      `${ONE}: probing (simulated, 1,000 entries)`,
      `${ONE}: a run takes 1.0 s; 3 measured runs`,
      measuredAgain(THREE, 2, 1),
      `${THREE}: probing (simulated, 1,000 entries)`,
      `${THREE}: a run takes 2.0 s; 3 measured runs`,
      `${SEVEN}: probing (simulated, 1,000 entries)`,
      `${SEVEN}: a run takes 4.0 s; 3 measured runs`,
      `${ONE}, ${THREE}, ${SEVEN}: a sweep of 3 cells, 15 runs interleaved`,
      `${ONE}: done in 6.0 s`,
      `${THREE}: done in 12.0 s`,
      `${SEVEN}: done in 24.0 s`,
    ]);
    expect(report.ran.map((cell) => [cell.cell, cell.runs])).toEqual([
      [FOUR, 3],
      [ONE, 3],
      [THREE, 3],
      [SEVEN, 3],
    ]);
    expect(report.ran[0]?.measuredBefore).toBe(true);
    expect([report.halt, exitCodeOf(report)]).toEqual(["settled", 0]);
    expect(report.counts).toEqual({
      total: 8,
      selected: 4,
      done: 4,
      tooLong: 0,
      failed: 0,
      pending: 0,
    });
    const state = readState(path.join(reportDir, stateFileName(9)), 9);
    expect(state.cells).toHaveLength(4);
    // A record written again moves to the end of the state: the cell kept
    // from the directory, whose record was not written again, stays first.
    expect(
      state.cells.map((cell) => [cell.cell, cell.status, cell.runs]),
    ).toEqual([
      [FOUR, "done", 3],
      [ONE, "done", 3],
      [THREE, "done", 3],
      [SEVEN, "done", 3],
    ]);
  });

  test("a sweep an invocation was stopped over of which no journal is left says how far it got: the invocation that follows records it as interrupted, says so, and measures its cells again from their first run, with no new probe", async () => {
    const reportDir = scratchDirectory("interrupted");
    const clock = clockOf();
    const { runner, calls } = fakeRunnerOf(clock, { slotMs: aRunOf });
    const lines: string[] = [];
    const stateFile = path.join(reportDir, stateFileName(9));
    // The state as an invocation stopped in the seventh run of the sweep
    // of the band left it: every cell probed, the sweep never ended.
    const stopped: ExperimentState = {
      schemaVersion: 2,
      experiment: 9,
      cells: (SMALL.cells as readonly CampaignCellVariables[]).map((cell) =>
        probedRecord(cell, 1_000 * cell.committeeSize),
      ),
      sweeps: [
        {
          band: "1,000 entries",
          ledger: "simulated",
          cells: [ONE, THREE, FOUR, SEVEN],
          runs: 3,
          warmups: 1,
          slotsTotal: 20,
          slotsDone: 7,
          startedAt: "2026-12-04T09:00:00.000Z",
          finishedAt: null,
          outcome: null,
        },
      ],
    };
    saveState(stateFile, stopped);

    const report = await invocationOf(reportDir, clock, runner, lines);

    expect(askedOf(calls)).toEqual([
      [`${ONE}, ${THREE}, ${FOUR}, ${SEVEN}`, false, 3, 1],
    ]);
    expect(lines).toEqual([
      `${ONE}, ${THREE}, ${FOUR}, ${SEVEN}: stopped after 7 of 20 runs of their sweep, and no journal of it is left; measured again from the first run`,
      `${ONE}, ${THREE}, ${FOUR}, ${SEVEN}: a sweep of 4 cells, 20 runs interleaved`,
      `${ONE}: done in 6.0 s`,
      // The probes of the state were a second a member: 1 s, 3 s, 4 s and
      // 7 s.
      `${THREE}: done in 13.0 s`,
      `${FOUR}: done in 16.5 s`,
      `${SEVEN}: done in 27.0 s`,
    ]);
    expect([report.halt, exitCodeOf(report)]).toEqual(["settled", 0]);
    // The sweep is closed as it is recorded, at the moment of the recording:
    // the clock of the invocation still stands where it began.
    expect(readState(stateFile, 9).sweeps).toMatchObject([
      {
        slotsDone: 7,
        finishedAt: "2026-12-04T10:00:00.000Z",
        outcome: "interrupted",
      },
      { slotsDone: 20, outcome: "done" },
    ]);
  });

  test("an interrupted sweep is said once: the invocation that follows one that recorded it does not say so again, and keeps the cells measured since", async () => {
    const reportDir = scratchDirectory("interrupted-once");
    const clock = clockOf();
    const firstLines: string[] = [];
    const secondLines: string[] = [];
    const stateFile = path.join(reportDir, stateFileName(9));
    const { runner } = fakeRunnerOf(clock, { slotMs: aRunOf });
    // Every cell of the simulated pair probed: the cells of the node are
    // not selected by an invocation on the simulated pair.
    const probed: ExperimentState = {
      schemaVersion: 2,
      experiment: 9,
      cells: (SMALL.cells as readonly CampaignCellVariables[])
        .filter((cell) => cell.ledger === "simulated")
        .map((cell) => probedRecord(cell, 1_000 * cell.committeeSize)),
      sweeps: [
        {
          band: "1,000 entries",
          ledger: "simulated",
          cells: [ONE, THREE, FOUR, SEVEN],
          runs: 3,
          warmups: 1,
          slotsTotal: 20,
          slotsDone: 7,
          startedAt: "2026-12-04T09:00:00.000Z",
          finishedAt: null,
          outcome: null,
        },
      ],
    };
    saveState(stateFile, probed);

    const first = await invocationOf(reportDir, clock, runner, firstLines);
    const second = await invocationOf(reportDir, clock, runner, secondLines);

    expect(firstLines[0]).toBe(
      `${ONE}, ${THREE}, ${FOUR}, ${SEVEN}: stopped after 7 of 20 runs of their sweep, and no journal of it is left; measured again from the first run`,
    );
    expect(secondLines).toEqual([]);
    expect([first.halt, exitCodeOf(first)]).toEqual(["settled", 0]);
    expect([second.halt, exitCodeOf(second)]).toEqual(["settled", 0]);
    expect(
      readState(stateFile, 9).cells.map((cell) => [cell.cell, cell.runs]),
    ).toEqual([
      [ONE, 3],
      [THREE, 3],
      [FOUR, 3],
      [SEVEN, 3],
    ]);
    expect(readState(stateFile, 9).sweeps).toHaveLength(2);
  });

  test("the table of an invocation names the experiment, its cells, why it stopped and what it took; a cell that failed says what failed under the table, and an invocation that ran nothing says so", async () => {
    const reportDir = scratchDirectory("table");
    const clock = clockOf();
    const report = await invocationOf(
      reportDir,
      clock,
      fakeRunnerOf(clock, { slotMs: aSecondAMember }).runner,
      [],
      { only: ONE },
    );

    expect(formatChunkTable(report)).toBe(
      [
        "Experiment 9, Cost by committee size: 1 of 8 cells done, 0 too long, 0 failed; 0 of the 1 selected cells remain.",
        "",
        "| Cell | Band | Ledger | Level | Status | Measured runs | Probe | Duration |",
        "|---|---|---|---|---|---|---|---|",
        `| ${ONE} | 1,000 entries | simulated | packed | done | 3 | 1.0 s | 6.0 s |`,
        "",
        "Stopped: every selected cell is done, too long, or was tried in this invocation.",
        `The invocation took 6.0 s of its chunk of 10 min. The state is in ${report.stateFile}.`,
        "",
      ].join("\n"),
    );

    const failed = await invocationOf(
      reportDir,
      clock,
      fakeRunnerOf(clock, {
        slotMs: () => 1,
        fail: (_cells, probe) =>
          probe ? undefined : new Error("the view was rejected"),
      }).runner,
      [],
      { only: THREE },
    );
    const withFailure = formatChunkTable(failed);
    expect(withFailure).toContain(
      `| ${THREE} | 1,000 entries | simulated | packed | failed | none | 0.0 s | 0.0 s |`,
    );
    expect(withFailure).toContain(`${THREE} failed: the view was rejected`);
    expect(withFailure).toContain(
      "Stopped: every selected cell is done, too long, or was tried in this invocation.\nThe invocation took",
    );

    const none = formatChunkTable({
      ...report,
      ran: [],
      stopped: "4 cells remain; x",
    });
    expect(none).toContain("| none | | | | | | | |");
    expect(none).toContain("Stopped: 4 cells remain; x.");
  });

  test("an invocation is refused before anything runs when its experiment, its chunk or its selection is not one, or when two cells it selected would write one report", async () => {
    const reportDir = scratchDirectory("refused");
    const { runner, calls } = fakeRunnerOf(clockOf(), { slotMs: () => 1 });
    await expect(
      runChunk({ experiment: 5, reportDir, cellRunner: runner }),
    ).rejects.toThrow(/the campaign holds experiments 1, 2, 3, 4, not 5/);
    await expect(
      runChunk({
        experiment: 1,
        reportDir,
        chunkMinutes: 0,
        cellRunner: runner,
      }),
    ).rejects.toThrow(/runChunk: the chunk is a number of minutes > 0, got 0/);
    await expect(
      runChunk({
        experiment: 1,
        reportDir,
        chunkMinutes: Number.NaN,
        cellRunner: runner,
      }),
    ).rejects.toThrow(/the chunk is a number of minutes > 0, got NaN/);
    await expect(
      runChunk({
        experiment: 1,
        reportDir,
        only: "no-cell-is-named-so",
        cellRunner: runner,
      }),
    ).rejects.toThrow(/runChunk: no cell of experiment 1 is selected/);

    // One cell in two bands: the band is what the runner schedules a cell
    // by, and it is in no name of a report; the second cell would write
    // over the first. The fault of a cell is in the name of its report, so
    // two faults of one cell are two reports (the grids' tests say so).
    const twice = definitionOf(12, "One cell in two bands", [
      { contracts: 10, holdersPerContract: 100 },
      {
        contracts: 10,
        holdersPerContract: 100,
        band: "1,000 entries, again",
      },
    ]);
    await expect(
      runChunk({
        experiment: twice,
        reportDir,
        ledger: "simulated",
        cellRunner: runner,
      }),
    ).rejects.toThrow(
      new RegExp(
        `^the name of a report does not tell the cells of the selection apart: 1 report name is that of several cells \\(for one, ${FOUR}.json\\); select cells whose reports are named apart, or select one ledger with --ledger$`,
      ),
    );
    expect(calls).toEqual([]);
  });
});

// ---- The runner and the reporter --------------------------------------------

/** What the runner wraps: a function that runs cells through the reporter. */
type CellRunOfTheReporter = Parameters<typeof reporterCellRunnerOf>[0];

describe("The runner and the reporter", () => {
  test("a cell that wrote its report leaves its manifest and its line in the registry when the reporter wrote neither; a manifest that is there says both were written, and nothing is written twice", async () => {
    const reportDir = scratchDirectory("trace");
    const variables = smallCell({ keys: 3 });
    const cell = evalCellName(variables);
    const reportPath = path.join(reportDir, `${cell}.json`);
    const operationLog = path.join(reportDir, `${cell}.operations.jsonl`);
    // A reporter that says it wrote the report of every cell it is allowed to.
    const aReporter: CellRunOfTheReporter = async (cells, options) =>
      cells.map(
        (vars): EvalCellResult => ({
          ...bareResult(vars, options),
          runs: [{} as EvalCellResult["runs"][number]],
          reportPath: options.writeReport === false ? null : reportPath,
          operationLog: options.writeReport === false ? null : operationLog,
        }),
      );
    const through = reporterCellRunnerOf(aReporter);
    const cellVars = {
      ...variables,
      ledger: "simulated" as const,
      band: "10 entries",
    };

    // A probe writes no report, and so no manifest and no line.
    await through([cellVars], {
      runs: 1,
      warmups: 0,
      writeReport: false,
      scenarioFactory: campaignScenarioFactory,
    });
    expect(readdirSync(reportDir)).toEqual([]);

    // The reporter wrote the report of the cell: the runner writes the
    // rest beside it, the runs read off the operation log.
    writeFileSync(reportPath, '{"meta":{"variables":{}}}');
    writeFileSync(
      operationLog,
      `${[
        {
          seq: 1,
          timestamp: Date.parse("2026-12-04T10:00:02.000Z"),
          run: `${cell}/warmup-0`,
          kind: "phase-started",
        },
        {
          seq: 2,
          timestamp: Date.parse("2026-12-04T10:00:03.000Z"),
          run: `${cell}/warmup-0`,
          kind: "commit-recorded",
        },
        {
          seq: 1,
          timestamp: Date.parse("2026-12-04T10:00:00.000Z"),
          run: `${cell}/run-0`,
          kind: "phase-started",
        },
        {
          seq: 2,
          timestamp: Date.parse("2026-12-04T10:00:09.000Z"),
          run: `${cell}/run-0`,
          kind: "commit-recorded",
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n")}\n`,
    );
    await through([cellVars], {
      runs: 1,
      warmups: 1,
      reportDir,
      scenarioFactory: campaignScenarioFactory,
    });

    expect(readdirSync(reportDir).sort()).toEqual([
      `${cell}.json`,
      `${cell}.manifest.json`,
      `${cell}.operations.jsonl`,
      "registry.jsonl",
    ]);
    const manifest = JSON.parse(
      readFileSync(path.join(reportDir, `${cell}.manifest.json`), "utf8"),
    ) as {
      runs: { name: string; durationMs: number; status: string }[];
      variables: { runs: number; warmups: number };
    };
    // In the order in which the runs started, whatever the order of the file.
    expect(manifest.runs).toEqual([
      {
        name: `${cell}/run-0`,
        measured: true,
        startedAt: "2026-12-04T10:00:00.000Z",
        durationMs: 9_000,
        status: "committed",
      },
      {
        name: `${cell}/warmup-0`,
        measured: false,
        startedAt: "2026-12-04T10:00:02.000Z",
        durationMs: 1_000,
        status: "committed",
      },
    ]);
    expect(manifest.variables).toMatchObject({ runs: 1, warmups: 1 });
    expect(readRegistry(reportDir).map((entry) => entry.cell)).toEqual([cell]);

    // The next time the manifest is there: the reporter is taken to have
    // written both, and the registry keeps its one line.
    writeFileSync(path.join(reportDir, `${cell}.manifest.json`), "kept\n");
    await through([cellVars], {
      runs: 1,
      reportDir,
      scenarioFactory: campaignScenarioFactory,
    });
    expect(
      readFileSync(path.join(reportDir, `${cell}.manifest.json`), "utf8"),
    ).toBe("kept\n");
    expect(readRegistry(reportDir).map((entry) => entry.cell)).toEqual([cell]);
  });

  test("the reporter of the package builds the scenario of every run through the factory it is given: a cell named after the node runs on the scenario the factory builds, and its report closes with the node", async () => {
    const reportDir = scratchDirectory("seam");
    const cell = aCell({ contracts: 1, holdersPerContract: 4 }, "node");
    const name = cellName(cell);
    let built = 0;
    // A builder of the test that builds the scenario of the simulated pair
    // for a cell named after the node: what matters here is that the
    // reporter builds through the factory it was given, not what it builds.
    const standIn: EvalScenarioFactory = (variables) => {
      built += 1;
      const { ledger: _ledger, ...ofThePair } = variables;
      return buildEvalScenario(ofThePair);
    };

    const [result] = await reporterCellRunner([cell], {
      runs: 1,
      warmups: 0,
      guardrail: false,
      reportDir,
      scenarioFactory: standIn,
    });

    expect(name).toMatch(/-node$/);
    expect(built).toBe(1);
    expect(result?.reportPath).toBe(path.join(reportDir, `${name}.json`));
    expect(result?.variables.ledger).toBe("node");
    expect(result !== undefined && "band" in result.variables).toBe(false);
    expect(readdirSync(reportDir).sort()).toEqual([
      `${name}.json`,
      `${name}.manifest.json`,
      `${name}.operations.jsonl`,
      "registry.jsonl",
    ]);
    expect(readRegistry(reportDir)[0]).toMatchObject({
      cell: name,
      ledger: "node",
      manifest: `${name}.manifest.json`,
    });
  });
});

// ---- A cell of the campaign, end to end -------------------------------------

/** A small cell of the tests: one token of ten holders under the committee of the campaign. */
const SMALLEST = aCell({ contracts: 1, holdersPerContract: 10 });

/** The name of that cell. */
const SMALLEST_NAME = cellName(SMALLEST);

/** An experiment of the tests that holds that cell alone, on the simulated pair. */
const ONE_CELL = definitionOf(9, "One cell of the test", [
  { contracts: 1, holdersPerContract: 10, ledgers: ["simulated"] },
]);

/** What a script printed and how it ended. */
interface ScriptRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a script of the package with Node, as the scripts of package.json do. */
function runScript(
  script: string,
  args: readonly string[],
): Promise<ScriptRun> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        "-r",
        "ts-node/register/transpile-only",
        `scripts/eval/${script}`,
        ...args,
      ],
      { cwd: PACKAGE_ROOT, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({
          status: error === null ? 0 : Number(error.code),
          stdout,
          stderr,
        });
      },
    );
  });
}

describe("A cell of the campaign, end to end", () => {
  test("a small cell runs through the reporter and leaves its report, the log of its runs, its manifest, its line in the registry and the state of its experiment", async () => {
    const reportDir = scratchDirectory("campaign");
    const lines: string[] = [];

    const report = await runChunk({
      experiment: ONE_CELL,
      reportDir,
      only: SMALLEST_NAME,
      log: (line) => lines.push(line),
      // However busy the machine is while the test runs, no run is noted.
      maxLoad: Number.POSITIVE_INFINITY,
    });

    expect(SMALLEST_NAME).toBe("besu-to-fabric-token-H10-K0-C1-N4-Q3");
    expect(readdirSync(reportDir).sort()).toEqual([
      `${SMALLEST_NAME}.json`,
      `${SMALLEST_NAME}.manifest.json`,
      `${SMALLEST_NAME}.operations.jsonl`,
      "experiment-9-state.json",
      "experiment-9-sweep-0.journal.jsonl",
      "registry.jsonl",
    ]);
    expect(report.ran).toEqual([
      expect.objectContaining({
        cell: SMALLEST_NAME,
        ledger: "simulated",
        status: "done",
        runs: CAMPAIGN.runs,
        error: null,
      }),
    ]);
    expect(report.ran[0]?.probeMs).toBeGreaterThan(0);
    expect(report.halt).toBe("settled");
    expect(report.counts).toEqual({
      total: 1,
      selected: 1,
      done: 1,
      tooLong: 0,
      failed: 0,
      pending: 0,
    });
    expect(lines).toEqual([
      `${SMALLEST_NAME}: probing (simulated, 10 entries)`,
      expect.stringMatching(
        new RegExp(
          `^${SMALLEST_NAME}: a run takes [\\d.]+ s; ${CAMPAIGN.runs} measured runs$`,
        ),
      ),
      // The warm-ups, the measured runs and the twin are one call of the
      // reporter for a cell alone in what fits.
      `${SMALLEST_NAME}: a sweep of 1 cell, ${CAMPAIGN.runs + CAMPAIGN.warmups + 1} runs interleaved`,
      expect.stringMatching(
        new RegExp(`^${SMALLEST_NAME}: done in [\\d.]+ s$`),
      ),
    ]);

    // The report: the warm-ups, the measured runs, all committed, and the
    // order of its sweep.
    const cellReport = JSON.parse(
      readFileSync(path.join(reportDir, `${SMALLEST_NAME}.json`), "utf8"),
    ) as {
      meta: {
        runs: number;
        warmups: number;
        order: { cell: number; index: number; warmup: boolean }[];
      };
      runs: { status: string }[];
      measuredRuns: number;
      median: EvalCellResult["median"];
    };
    expect(cellReport.meta.runs).toBe(CAMPAIGN.runs);
    expect(cellReport.meta.warmups).toBe(CAMPAIGN.warmups);
    expect(cellReport.runs.map((run) => run.status)).toEqual(
      Array.from({ length: CAMPAIGN.runs }, () => "committed"),
    );
    expect(cellReport.measuredRuns).toBe(CAMPAIGN.runs);
    expect(cellReport.meta.order).toHaveLength(
      CAMPAIGN.runs + CAMPAIGN.warmups,
    );

    // The manifest: the runs in the order of the sweep, the warm-ups
    // first, each with its start and its duration.
    const manifest = JSON.parse(
      readFileSync(
        path.join(reportDir, `${SMALLEST_NAME}.manifest.json`),
        "utf8",
      ),
    ) as {
      variables: EvalEnvVariables;
      ledger: string;
      order: unknown[];
      software: {
        commit: string;
        dirty: boolean;
        forge: string | null;
        solc: string | null;
      };
      runs: {
        name: string;
        measured: boolean;
        startedAt: string;
        durationMs: number;
        status: string;
        load: RunLoad;
      }[];
      medianLoad1m: number | null;
      notes: string[];
    };
    expect(manifest.variables).toMatchObject({
      runs: CAMPAIGN.runs,
      warmups: CAMPAIGN.warmups,
      seed: CAMPAIGN.seed,
      ledger: "simulated",
    });
    // The band is not a variable of the reporter: it stays out of the
    // report, of the manifest and of the registry.
    expect("band" in manifest.variables).toBe(false);
    expect(manifest.ledger).toBe("simulated");
    expect(manifest.order).toEqual(cellReport.meta.order);
    expect(manifest.software.commit).toBe(headOfRepository());
    expect(manifest.runs.map((run) => run.name)).toEqual(
      cellReport.meta.order.map(
        (slot) =>
          `${SMALLEST_NAME}/${slot.warmup ? "warmup" : "run"}-${slot.index}`,
      ),
    );
    expect(manifest.runs.map((run) => run.measured)).toEqual(
      cellReport.meta.order.map((slot) => !slot.warmup),
    );
    for (const run of manifest.runs) {
      expect(run.status).toBe("committed");
      expect(Number.isNaN(Date.parse(run.startedAt))).toBe(false);
      expect(run.durationMs).toBeGreaterThanOrEqual(0);
      // The load of the machine at the start of the slot of the run and
      // at its end, and the memory free at the start of the slot.
      expect(run.load.atStart).toHaveLength(3);
      expect(run.load.atEnd).toHaveLength(3);
      expect(run.load.freeBytes).toBeGreaterThan(0);
    }
    // The median of the 1-minute load over the measured runs, and no note.
    expect(manifest.medianLoad1m).toBe(
      medianOf(
        manifest.runs
          .filter((run) => run.measured)
          .map((run) => run.load.atStart[0] ?? 0),
      ),
    );
    expect(manifest.notes).toEqual([]);

    // The registry: one line, with the median of the report.
    const registry = readRegistry(reportDir);
    expect(registry).toHaveLength(1);
    expect(registry[0]).toMatchObject({
      schemaVersion: 1,
      cell: SMALLEST_NAME,
      direction: "besu-to-fabric",
      asset: "token",
      ledger: "simulated",
      level: "packed",
      variables: { runs: CAMPAIGN.runs, warmups: CAMPAIGN.warmups },
      report: `${SMALLEST_NAME}.json`,
      operationLog: `${SMALLEST_NAME}.operations.jsonl`,
      manifest: `${SMALLEST_NAME}.manifest.json`,
      measuredRuns: CAMPAIGN.runs,
      median: cellReport.median,
      commit: headOfRepository(),
    });
    expect(Number.isNaN(Date.parse(registry[0]?.time ?? ""))).toBe(false);

    // The state of the experiment.
    const state = readState(path.join(reportDir, "experiment-9-state.json"), 9);
    expect(state.cells).toHaveLength(1);
    expect(state.cells[0]).toMatchObject({
      cell: SMALLEST_NAME,
      status: "done",
      runs: CAMPAIGN.runs,
      variables: { runs: CAMPAIGN.runs, warmups: CAMPAIGN.warmups, seed: 1 },
    });
    // The sweep of the cell says that each of its runs reached the state.
    const slots = CAMPAIGN.runs + CAMPAIGN.warmups + 1;
    expect(state.sweeps).toMatchObject([
      {
        cells: [SMALLEST_NAME],
        runs: CAMPAIGN.runs,
        slotsTotal: slots,
        slotsDone: slots,
        outcome: "done",
      },
    ]);
    expect(state.sweeps[0]?.finishedAt).not.toBeNull();
    // The journal of the sweep, beside the reports: it opens with the sweep
    // under the fingerprint of the code of the package and the digest of
    // its options, holds one line for each slot in the order of the sweep,
    // the twin last, and ends with the line that closes it.
    const journalFile = path.join(
      reportDir,
      "experiment-9-sweep-0.journal.jsonl",
    );
    const journal = readSweepJournal(journalFile);
    expect(journal?.head).toMatchObject({
      kind: "sweep",
      experiment: 9,
      sweep: 0,
      cells: [SMALLEST_NAME],
      runs: CAMPAIGN.runs,
      warmups: CAMPAIGN.warmups,
      code: expect.stringMatching(/^[0-9a-f]{64}$/),
      options: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(journal?.slots.map((slot) => [slot.kind, slot.slot])).toEqual([
      ...Array.from({ length: CAMPAIGN.runs + CAMPAIGN.warmups }, (_, slot) => [
        "run",
        slot,
      ]),
      ["twin", CAMPAIGN.runs + CAMPAIGN.warmups],
    ]);
    expect(journal?.complete).toBe(true);

    // The tables of the directory hold the measured runs.
    const tables = await writeCsvTables({ reportDir });
    expect(tables.cells).toEqual([
      expect.objectContaining({
        cell: SMALLEST_NAME,
        ledger: "simulated",
        runs: CAMPAIGN.runs,
      }),
    ]);
    expect(
      readTable(path.join(tables.directory, RUNS_TABLE)).rows,
    ).toHaveLength(CAMPAIGN.runs);

    // An invocation over a cell that is done runs nothing, and the
    // registry keeps its one line. A sweep that is done is not taken up
    // again: its journal is as it was.
    const again = await runChunk({
      experiment: ONE_CELL,
      reportDir,
      only: SMALLEST_NAME,
    });
    expect(again.ran).toEqual([]);
    expect(again.suspended).toEqual([]);
    expect(readRegistry(reportDir)).toHaveLength(1);
    expect(readSweepJournal(journalFile)).toEqual(journal);
  });

  test("the scripts run from the command line: the runner without its experiment says how it is called and exits with 2; with it, it runs the first cell of the experiment; the tables follow, and a filter nothing matches is an error", async () => {
    // The first cell of the first experiment on the simulated pair, the
    // cheapest of the grid as it stands.
    const [first] = selectCells(experimentOf(1), { ledger: "simulated" });
    const name = cellName(first as CampaignCellVariables);
    const reportDir = scratchDirectory("scripts");

    const [usage, run] = await Promise.all([
      runScript("run-experiment.ts", []),
      runScript("run-experiment.ts", [
        "--experiment",
        "1",
        "--ledger",
        "simulated",
        "--report-dir",
        reportDir,
        "--only",
        name,
      ]),
    ]);
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain(
      "usage: run-experiment.ts --experiment <1|2|3|4>",
    );
    expect(usage.stderr).toContain("--experiment is required");
    expect(run.status).toBe(0);
    expect(run.stderr).toContain(`${name}: probing (simulated, `);
    expect(run.stdout).toContain(
      `| ${name} | ${first?.band} | simulated | ${first?.migrationGranularity ?? "packed"} | done | ${CAMPAIGN.runs} | `,
    );
    expect(run.stdout).toMatch(
      new RegExp(
        `Experiment 1, [^:]+: 1 of \\d+ cells done, 0 too long, 0 failed; 0 of the 1 selected cells remain\\.`,
      ),
    );
    expect(readdirSync(reportDir)).toContain("registry.jsonl");

    const [tables, nothing, unknown] = await Promise.all([
      runScript("post-process.ts", ["--report-dir", reportDir]),
      runScript("post-process.ts", [
        "--report-dir",
        reportDir,
        "--only",
        "no-cell-is-named-so",
      ]),
      runScript("post-process.ts", ["--report-dir"]),
    ]);
    expect(tables.status).toBe(0);
    expect(tables.stdout).toContain(`| runs.csv | ${CAMPAIGN.runs} |`);
    expect(tables.stdout).toContain("| cells.csv | 1 |");
    // The cell ran without a fault: the exit table holds its header alone.
    expect(tables.stdout).toContain("| exit.csv | 0 |");
    expect(tables.stdout).toContain(
      `| ${name} | simulated | ${CAMPAIGN.runs} | `,
    );
    expect(
      readdirSync(path.join(reportDir, CSV_DIRECTORY_NAME)).sort(),
    ).toEqual([
      "calls.csv",
      "cells.csv",
      "events.csv",
      "exit.csv",
      "receipts.csv",
      "runs.csv",
    ]);
    expect(nothing.status).toBe(2);
    expect(nothing.stderr).toMatch(
      /no report in .* is named with "no-cell-is-named-so"/,
    );
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("usage: post-process.ts");
  });
});

// ---- The figures -------------------------------------------------------------

/** The Python of the figures: the interpreter that the script `eval:plots` of the package names, relative to the package (README, "The environment of Python", says how it is made). */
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

/**
 * Where matplotlib keeps its configuration and its cache of fonts: under
 * the temporary directory of the system, where it stays from one run of
 * the tests to the next, so that the cache of fonts is built once. (The
 * script is given no HOME to keep it in.)
 */
const MPLCONFIG = path.join(tmpdir(), "cactus-ares-plots-mplconfig");

/** What matplotlib says while it builds its cache of fonts, the first time it is run. */
const FONT_CACHE =
  "Matplotlib is building the font cache; this may take a moment.\n";

/** Runs the plot script of the package on a directory of tables. */
function drawFigures(csvDirectory: string, outDirectory: string): ScriptRun {
  mkdirSync(MPLCONFIG, { recursive: true });
  mkdirSync(outDirectory, { recursive: true });
  const drawn = spawnSync(
    PLOT_PYTHON,
    [
      "scripts/eval/plots.py",
      "--csv-dir",
      csvDirectory,
      "--out-dir",
      outDirectory,
    ],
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
    stdout: drawn.stdout,
    // Building the cache of fonts is told, and is no warning about a figure.
    stderr: (drawn.stderr ?? "").replace(FONT_CACHE, ""),
  };
}

/** The figures, as the plot script names their files: in the order of the paper. */
const FIGURES = [
  "fig-latency-by-entries",
  "fig-latency-by-committee",
  "fig-gas-per-entry",
  "fig-staging-call",
  "fig-verifier",
] as const;

/** The entry points of the escrow as the figure in gas names their bands: the column of runs.csv, the name of the band, and the key of the gas of the fixture. */
const GAS_BANDS = [
  ["gasPrepare", "Prepare", "prepare"],
  ["gasStage", "Staging", "stage"],
  ["gasStageBatch", "Staging", "stageBatch"],
  ["gasApprove", "Approve", "approve"],
  ["gasCommit", "Commit", "commit"],
] as const;

/** The phases of a run as the figures on the latency name their bands: a column of runs.csv, or the two of the endorsements. */
const PHASE_BANDS = [
  ["agreeMs", "Agreement"],
  ["extractMs", "Extraction"],
  ["consolidateMs", "Consolidation"],
  ["endorse", "Endorsements"],
  ["stageMs", "Staging"],
  ["approveMs", "Approvals"],
  ["commitMs", "Commit"],
  ["migrationOtherMs", "Other"],
] as const;

/** What the fixture of the figures holds, by the keys the figures pool its values under: for the test to find every value in the data files. */
interface Truth {
  /** asset | level | entries | entry point -> the gas per entry of each measured run on the node. */
  readonly gas: Map<string, number[]>;
  /** asset | level | entries -> the gas of the claims of the users per entry, of each measured run on the node at packed digest. */
  readonly claims: Map<string, number[]>;
  /** ledger | asset | level | contracts | holders | keys | committee | phase -> the latency of each measured run. */
  readonly phases: Map<string, number[]>;
  /** asset | ledger | level | entries | phase, or total -> the latency of each measured run of the committee that spans the sizes. */
  readonly entries: Map<string, number[]>;
  /** asset | ledger | entries -> the entries per second of each measured run at packed, of the committee that spans the sizes. */
  readonly throughput: Map<string, number[]>;
  /** asset | ledger | entries -> the latency of the baseline of each measured run at packed on the node, of the committee that spans the sizes. */
  readonly baseline: Map<string, number[]>;
  /** asset | ledger | level -> the median and the 95th percentile of the staging calls of each measured run. */
  readonly stagingDurations: Map<string, { median: number; p95: number }[]>;
  /** asset | ledger | level -> the gas of each staging transaction of a measured run. */
  readonly stagingGas: Map<string, number[]>;
  /** panel | asset | ledger | entries | column -> the value of each measured run at packed. */
  readonly verifier: Map<string, number[]>;
}

/** Adds a value under a key of one of the lists of the fixture. */
function add(lists: Map<string, number[]>, key: string, value: number): void {
  const values = lists.get(key);
  if (values === undefined) {
    lists.set(key, [value]);
  } else {
    values.push(value);
  }
}

/**
 * The tables of a synthetic campaign, made from the grids: every cell on
 * its ledgers, its warm-ups and its measured runs, with values that follow
 * its size. Warm-up rows and rows of a cell with a fault carry values no
 * measured run has, the rows of the simulated pair carry gas, and the
 * cells of a committee other than the one that spans the sizes carry
 * values ten times those of the others: a figure that drew any of them
 * would show it.
 *
 * The latency is the exception for the cells of the sweep of the committee,
 * which that figure draws beside the others: there every phase is constant
 * over the committee but the extraction, which grows linearly, and the
 * agreement, which grows with the square. The line the figure fits to a
 * phase is then exact for most phases and is not for the agreement.
 */
function syntheticTables(directory: string): Truth {
  const truth: Truth = {
    gas: new Map(),
    claims: new Map(),
    phases: new Map(),
    entries: new Map(),
    throughput: new Map(),
    baseline: new Map(),
    stagingDurations: new Map(),
    stagingGas: new Map(),
    verifier: new Map(),
  };
  const columns = runsColumns();
  const runs = new CsvTable(path.join(directory, RUNS_TABLE), columns);
  const calls = new CsvTable(path.join(directory, CALLS_TABLE), CALLS_COLUMNS);
  const receipts = new CsvTable(
    path.join(directory, RECEIPTS_TABLE),
    RECEIPTS_COLUMNS,
  );
  const cells = new Map<string, CampaignCellVariables>();
  for (const cell of EXPERIMENTS.flatMap((experiment) => experiment.cells)) {
    // The name of a cell is the name the reporter gives its report: a cell
    // with a fault has one of its own, with its fault and its wait in it.
    const name = evalReportFileName(cell).replace(/\.json$/, "");
    if (!cells.has(name)) {
      cells.set(name, cell);
    }
  }
  // A cell with a fabricated view, in no figure either.
  cells.set(
    `${cellName(aCell({ contracts: 10, holdersPerContract: 100 }))}-conflicts`,
    {
      ...aCell({ contracts: 10, holdersPerContract: 100 }),
      conflicts: 1,
    },
  );

  for (const [name, cell] of cells) {
    const entries = scopeEntriesOf(cell);
    const level = cell.migrationGranularity ?? "packed";
    const node = cell.ledger === "node";
    const asset = cell.asset ?? "oracle";
    const committee = cell.committeeSize;
    // The committee whose cells span the sizes is the one of the campaign;
    // a cell of another committee, or one with a fault, is a trap for a
    // figure against the number of entries. The sweep of the committee is
    // honest in its latencies, since the figure on the committee draws it.
    const ofTheSweep =
      committee === CAMPAIGN.committeeSize &&
      cell.conflicts === 0 &&
      cell.fault === undefined;
    const trap = ofTheSweep ? 1 : 10;
    const latencyTrap =
      ofTheSweep || experimentOf(2).cells.includes(cell) ? 1 : trap;
    const stagingMethod = level === "packed" ? "stage" : "stageBatch";
    for (let index = -cell.warmups; index < cell.runs; index += 1) {
      const warmup = index < 0;
      const run = `${name}/${warmup ? `warmup-${-index - 1}` : `run-${index}`}`;
      // A warm-up row is a trap too.
      const absurd = warmup ? 1_000_000 : 0;
      const i = warmup ? 0 : index;
      const phases: Record<string, number> = {
        agreeMs: 1 + (committee * committee) / 100,
        extractMs: 0.001 * entries * (committee + 1),
        consolidateMs: 0.0005 * entries,
        endorseCStarMs: 0.2,
        endorseDStarMs: 0.3,
        stageMs:
          (level === "packed" ? 0.002 : 0.0005) *
          entries *
          (node ? 3 : 1) *
          (1 + i / 100),
        approveMs: 0.1,
        approvalRoundMs: 0.2,
        commitMs: 0.1,
        migrationOtherMs: 0.001 * entries,
      };
      for (const phase of Object.keys(phases)) {
        phases[phase] = (phases[phase] as number) * latencyTrap + absurd;
      }
      const total = Object.values(phases).reduce((sum, ms) => sum + ms, 0);
      const keysPerSecond = entries / (total / 1_000);
      // The single-operator baseline, which a cell on the node takes after
      // a measured run at packed; a warm-up takes none, as the reporter
      // discards its result.
      const baselineLatencyMs =
        node && level === "packed"
          ? warmup || !ofTheSweep
            ? 999_999
            : 0.004 * entries * (1 + i / 100)
          : "";
      const gas = {
        prepare: 120_000 * trap,
        stage: level === "packed" ? 20_000 * entries * trap : 0,
        stageBatch:
          level === "packed" ? 0 : 1_250 * entries * (1 + i / 50) * trap,
        claim: 0,
        approve: 50_000 * committee * trap,
        commit: 90_000 * trap,
      };
      const gasTotal = Object.values(gas).reduce((sum, used) => sum + used, 0);
      // The claims of the users after a committed run at packed digest,
      // apart from the costs of the run, one transaction an entry. A
      // warm-up's are absurd, and a trap cell's are ten times the others'.
      const claims =
        level === "packed-digest"
          ? 80_000 * entries * (1 + i / 100) * (warmup ? 1_000 : trap)
          : null;
      // The gas of the single-operator baseline, which a measured run at
      // packed on the node leaves with its latency.
      const baselineGasTotal =
        node && level === "packed" && !warmup
          ? (ofTheSweep ? 100_000 : 9_000_000) * entries
          : null;
      const verifier = {
        judgeVerificationMs: 0.001 * entries * trap + absurd,
        judgeBlameMs: 0.0005 * entries * trap + absurd,
      };
      const artifacts = {
        viewJsonBytes: 200 * entries * trap + absurd,
        perKeyProofBytesAvg: (node ? 600 : 550) * trap,
        perKeyProofBytesMax: 700 * trap,
        evidenceJsonBytes: 500 * entries * trap + absurd,
      };
      const row: Record<string, unknown> = {
        cell: name,
        run,
        runIndex: warmup ? "" : index,
        status: "committed",
        direction: cell.direction,
        asset,
        keys: cell.keys,
        contracts: cell.contracts,
        holdersPerContract: cell.holdersPerContract ?? "",
        committeeSize: committee,
        quorumSize: cell.quorumSize,
        migrationGranularity: level,
        runs: cell.runs,
        warmups: cell.warmups,
        seed: cell.seed,
        conflicts: cell.conflicts,
        abortAt: cell.abortAt ?? "",
        fault: cell.fault?.id ?? "",
        faultyMembers: cell.fault?.faultyMembers ?? "",
        waitSeconds: cell.fault?.waitSeconds ?? "",
        ledger: cell.ledger,
        ...phases,
        totalMs: total,
        keyCount: entries,
        stagedTxCount: entries,
        keysPerSecond,
        stagedTxPerSecond: 5,
        targetTxCount: entries,
        targetWrittenBytes: 100 * entries,
        // The cost in USD beside each gas, as the table computes it.
        targetGasTotal: gasTotal,
        targetGasTotalUsd: usdOf(gasTotal),
        sourceSeedTxCount: entries,
        gasPrepare: gas.prepare,
        gasStage: gas.stage,
        gasStageBatch: gas.stageBatch,
        gasClaim: gas.claim,
        gasApprove: gas.approve,
        gasCommit: gas.commit,
        claimCount: claims === null ? 0 : entries,
        claimRefused: 0,
        claimTotalMs: claims === null ? 0 : 0.001 * entries,
        claimGasTotal: claims,
        claimGasTotalUsd: usdOf(claims),
        ...verifier,
        ...artifacts,
        baselineLatencyMs,
        baselineEntries: baselineGasTotal === null ? "" : entries,
        baselineTxCount: baselineGasTotal === null ? "" : entries,
        baselineGasTotal,
        baselineGasTotalUsd: usdOf(baselineGasTotal),
        ...Object.fromEntries(
          OPERATION_KINDS.map((kind) => [
            operationsColumn(kind),
            kind === "escrow-call" ? 3 : 1,
          ]),
        ),
      };
      runs.writeRow(columns.map((column) => row[column] ?? ""));

      // The calls: three staging calls, one other call of the escrow, and
      // a read whose method says stage.
      const first = warmup ? 9_990 : (node ? 5 : 1) + i;
      for (const durationMs of [first, first + 1, first + 8]) {
        calls.writeRow([
          name,
          run,
          "escrow-call",
          stagingMethod,
          "M1",
          durationMs,
          "answered",
          "",
          "",
          "",
        ]);
      }
      calls.writeRow([
        name,
        run,
        "escrow-call",
        "prepare",
        null,
        7_777,
        "answered",
        "",
        "",
        "",
      ]);
      calls.writeRow([
        name,
        run,
        "reader-call",
        "stage",
        "M1",
        8_888,
        "answered",
        "",
        "",
        "",
      ]);
      // The receipts: the node meters gas, the simulated pair does not.
      if (node) {
        for (const gasUsed of warmup ? [999_999] : [21_000 + i, 40_000 + i]) {
          receipts.writeRow([
            name,
            run,
            stagingMethod,
            `0x${String(gasUsed)}`,
            "mined",
            gasUsed,
            12,
          ]);
        }
      } else {
        receipts.writeRow([
          name,
          run,
          stagingMethod,
          `tx-${i}`,
          "mined",
          "",
          12,
        ]);
      }
      if (warmup || cell.conflicts !== 0 || cell.fault !== undefined) {
        continue;
      }

      // What a figure should draw.
      const stagingKey = `${asset}|${cell.ledger}|${level}`;
      const durations = [first, first + 1, first + 8];
      const ofTheRun = truth.stagingDurations.get(stagingKey) ?? [];
      ofTheRun.push({
        median: medianOf(durations),
        p95: percentileOf(durations, 0.95) as number,
      });
      truth.stagingDurations.set(stagingKey, ofTheRun);
      if (node) {
        for (const gasUsed of [21_000 + i, 40_000 + i]) {
          add(truth.stagingGas, stagingKey, gasUsed);
        }
      }
      const source = `${cell.ledger}|${asset}|${level}|${cell.contracts}|${
        cell.holdersPerContract ?? ""
      }|${cell.keys}|${committee}`;
      const latencyKey = `${asset}|${cell.ledger}|${level}|${entries}`;
      for (const [phase] of PHASE_BANDS) {
        const ms =
          phase === "endorse"
            ? phases.endorseCStarMs + phases.endorseDStarMs
            : (phases[phase] as number);
        add(truth.phases, `${source}|${phase}`, ms as number);
        if (ofTheSweep) {
          add(truth.entries, `${latencyKey}|${phase}`, ms as number);
        }
      }
      if (ofTheSweep) {
        add(truth.entries, `${latencyKey}|total`, total);
        if (level === "packed") {
          // The throughput and the baseline are one line each, at the
          // default level.
          const cellKey = `${asset}|${cell.ledger}|${entries}`;
          add(truth.throughput, cellKey, keysPerSecond);
          if (node) {
            add(truth.baseline, cellKey, baselineLatencyMs as number);
          }
        }
      }
      // The figures in gas and of the verifier pool the cells of the
      // committee that spans the sizes alone.
      if (!ofTheSweep) {
        continue;
      }
      if (node) {
        for (const [column, , ofTheGas] of GAS_BANDS) {
          if (gas[ofTheGas] > 0) {
            add(
              truth.gas,
              `${asset}|${level}|${entries}|${column}`,
              gas[ofTheGas] / entries,
            );
          }
        }
        // The claims of the users are one band apart, at packed digest.
        if (level === "packed-digest") {
          add(
            truth.claims,
            `${asset}|${level}|${entries}`,
            (claims as number) / entries,
          );
        }
      }
      if (level === "packed") {
        for (const [column, panel] of [
          ["judgeVerificationMs", "time"],
          ["judgeBlameMs", "time"],
          ["viewJsonBytes", "size"],
          ["perKeyProofBytesAvg", "size"],
          ["evidenceJsonBytes", "size"],
        ] as const) {
          const value = { ...verifier, ...artifacts }[column] as number;
          add(
            truth.verifier,
            `${panel}|${asset}|${cell.ledger}|${entries}|${column}`,
            value,
          );
        }
      }
    }
  }
  for (const table of [runs, calls, receipts]) {
    table.close();
  }
  return truth;
}

/** The 0.975 quantile of Student's t for the degrees of freedom the fit of the fixture has: eight sizes of committee leave six. */
const T975_OF_SIX = 2.447;

/**
 * A line through points by ordinary least squares, with the 95 percent
 * intervals of Student's t for its intercept and its slope: the fit the
 * figure on the committee makes, written here again, so that what it drew
 * is checked against another arithmetic. The points are (size, latency).
 */
function fitted(points: readonly (readonly [number, number])[]): {
  readonly fixed: number;
  readonly perMember: number;
  readonly fixedInterval: readonly [number, number];
  readonly perMemberInterval: readonly [number, number];
} {
  const count = points.length;
  if (count - 2 !== 6) {
    throw new Error(
      `the test fits lines through eight points, and got ${count}`,
    );
  }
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
  const halfPerMember = T975_OF_SIX * Math.sqrt(variance / squares);
  const halfFixed =
    T975_OF_SIX * Math.sqrt(variance * (1 / count + meanSize ** 2 / squares));
  return {
    fixed,
    perMember,
    fixedInterval: [fixed - halfFixed, fixed + halfFixed],
    perMemberInterval: [perMember - halfPerMember, perMember + halfPerMember],
  };
}

/** The width of a PNG file, in pixels: the fourth word of its header. */
function pngWidth(file: string): number {
  return readFileSync(file).readUInt32BE(16);
}

/** The rows of a data file, by the values of the columns that key them. */
function dataRows(
  file: string,
  key: readonly string[],
): Map<string, Record<string, string>> {
  const { header, rows } = readTable(file);
  return new Map(
    rows.map((row) => [
      key.map((column) => row[column] as string).join("|"),
      { ...row, __header: header.join(",") },
    ]),
  );
}

/** The groups of cells that differ by the size of their committee alone, as the fixture pooled them: the source without the committee, and the sizes it was measured with. */
function committeeSources(truth: Truth): Map<string, Set<string>> {
  const sources = new Map<string, Set<string>>();
  for (const key of truth.phases.keys()) {
    const [ledger, asset, level, contracts, holders, keys, committee] =
      key.split("|") as string[];
    const source = [ledger, asset, level, contracts, holders, keys].join("|");
    const sizes = sources.get(source) ?? new Set<string>();
    sizes.add(committee);
    sources.set(source, sizes);
  }
  return sources;
}

const describeWithTheEnvironment = existsSync(PLOT_PYTHON)
  ? describe
  : describe.skip;

describeWithTheEnvironment("The figures", () => {
  test("the plot script draws a figure per question of the evaluation from the CSV tables, as a PDF and a PNG of the width of the text, with the numbers it drew beside it; and every number is the median of the measured runs of the cells it pools", () => {
    const root = scratchDirectory("figures");
    const csvDirectory = path.join(root, "csv");
    const outDirectory = path.join(root, "figures");
    mkdirSync(csvDirectory, { recursive: true });
    const truth = syntheticTables(csvDirectory);

    const drawn = drawFigures(csvDirectory, outDirectory);

    expect([drawn.status, drawn.stderr]).toEqual([0, ""]);
    expect(drawn.stdout).not.toMatch(/not drawn/);
    expect(readdirSync(outDirectory).sort()).toEqual(
      FIGURES.flatMap((figure) => [
        `${figure}.data.csv`,
        `${figure}.pdf`,
        `${figure}.png`,
      ]).sort(),
    );
    for (const figure of FIGURES) {
      expect(
        readFileSync(path.join(outDirectory, `${figure}.pdf`))
          .subarray(0, 5)
          .toString(),
      ).toBe("%PDF-");
      const png = readFileSync(path.join(outDirectory, `${figure}.png`));
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      // The whole width of the text, 7.16 in at 300 dots to the inch.
      expect(pngWidth(path.join(outDirectory, `${figure}.png`))).toBe(2_148);
    }

    // Latency against the number of entries: the phases and the total of
    // each cell of the committee that spans the sizes, by asset, ledger,
    // level and number of entries; the throughput at packed on every
    // ledger; the baseline at packed on the node alone.
    const latency = dataRows(
      path.join(outDirectory, "fig-latency-by-entries.data.csv"),
      ["kind", "asset", "ledger", "level", "entries", "measure"],
    );
    expect(latency.size).toBe(
      truth.entries.size + truth.throughput.size + truth.baseline.size,
    );
    expect([...latency.values()][0]?.__header).toBe(
      "kind,asset,committeeSize,quorumSize,ledger,level,entries,measure,msMedian,low,high,runs",
    );
    const bandOfPhase = (phase: string): string =>
      (
        PHASE_BANDS.find(([column]) => column === phase) as readonly [
          string,
          string,
        ]
      )[1];
    for (const [key, values] of truth.entries) {
      const [asset, ledger, level, entries, measure] = key.split(
        "|",
      ) as string[];
      const row = latency.get(
        measure === "total"
          ? `total|${asset}|${ledger}|${level}|${entries}|total`
          : `phase|${asset}|${ledger}|${level}|${entries}|${bandOfPhase(measure)}`,
      ) as Record<string, string>;
      expect(row).toMatchObject({
        asset,
        committeeSize: String(CAMPAIGN.committeeSize),
        quorumSize: String(CAMPAIGN.quorumSize),
        ledger,
        level,
        entries,
        runs: String(values.length),
      });
      expect(Number(row.msMedian)).toBe(medianOf(values));
      if (measure === "total") {
        // The whisker is the interval of the median of the run end to end.
        const interval = medianIntervalOf(values) as {
          low: number;
          high: number;
        };
        expect([Number(row.low), Number(row.high)]).toEqual([
          interval.low,
          interval.high,
        ]);
      }
    }
    for (const [key, values] of truth.throughput) {
      const [asset, ledger, entries] = key.split("|") as string[];
      const row = latency.get(
        `throughput|${asset}|${ledger}|packed|${entries}|throughput`,
      ) as Record<string, string>;
      expect(row).toMatchObject({ runs: String(values.length) });
      expect(Number(row.msMedian)).toBe(medianOf(values));
    }
    // The baseline is a line on the panel of the node alone: the simulated
    // pair took none, and the rows of the trap are nowhere.
    for (const key of truth.baseline.keys()) {
      expect(key.split("|")[1]).toBe("node");
    }
    // No absurd value is among them: a warm-up run has latencies of a
    // million milliseconds, which makes its throughput a fraction of an
    // entry per second.
    expect(
      [...truth.entries.values(), ...truth.baseline.values()]
        .flat()
        .every((value) => value < 1_000),
    ).toBe(true);
    expect(
      [...truth.throughput.values()].flat().every((value) => value > 1),
    ).toBe(true);
    for (const [key, values] of truth.baseline) {
      const [asset, ledger, entries] = key.split("|") as string[];
      const row = latency.get(
        `baseline|${asset}|${ledger}|packed|${entries}|baseline`,
      ) as Record<string, string>;
      expect(row).toMatchObject({
        ledger: "node",
        runs: String(values.length),
      });
      expect(Number(row.msMedian)).toBe(medianOf(values));
    }

    // Latency by committee size: the groups of cells that differ by the
    // size of their committee alone, the totals, the same per member, and
    // the fixed cost and the cost per member of each phase.
    const committee = dataRows(
      path.join(outDirectory, "fig-latency-by-committee.data.csv"),
      [
        "panel",
        "ledger",
        "asset",
        "level",
        "contracts",
        "holdersPerContract",
        "keys",
        "committeeSize",
        "phase",
        "term",
      ],
    );
    expect([...committee.values()][0]?.__header).toBe(
      "panel,ledger,asset,level,contracts,holdersPerContract,keys,committeeSize,phase,term,ms,low,high,runs",
    );
    const sources = committeeSources(truth);
    let committeeRows = 0;
    for (const [source, sizes] of sources) {
      // Only a group with two sizes of committee or more is a panel.
      if (sizes.size < 2) {
        continue;
      }
      const ordered = [...sizes].map(Number).sort((a, b) => a - b);
      for (const [phase] of PHASE_BANDS) {
        const points = ordered.map((size) => {
          const values = truth.phases.get(
            `${source}|${size}|${phase}`,
          ) as number[];
          return [size, medianOf(values)] as const;
        });
        const line = fitted(points);
        const [ledger, asset, level, contracts, holders, keys] = source.split(
          "|",
        ) as string[];
        const head = {
          ledger,
          asset,
          level,
          contracts,
          holdersPerContract: holders,
          keys,
        };
        ordered.forEach((size, at) => {
          const values = truth.phases.get(
            `${source}|${size}|${phase}`,
          ) as number[];
          const total = committee.get(
            `total|${source}|${size}|${bandOfPhase(phase)}|`,
          ) as Record<string, string>;
          expect(total).toMatchObject({
            ...head,
            committeeSize: String(size),
            runs: String(values.length),
          });
          expect(Number(total.ms)).toBe(points[at]?.[1]);
          expect([total.low, total.high, total.term]).toEqual(["", "", ""]);
          committeeRows += 1;
          const perMember = committee.get(
            `per member|${source}|${size}|${bandOfPhase(phase)}|`,
          ) as Record<string, string>;
          expect(perMember).toMatchObject({
            ...head,
            committeeSize: String(size),
            runs: String(values.length),
          });
          expect(Number(perMember.ms)).toBe((points[at]?.[1] as number) / size);
          committeeRows += 1;
        });
        for (const [term, estimate, interval] of [
          ["fixed cost", line.fixed, line.fixedInterval],
          ["cost per member", line.perMember, line.perMemberInterval],
        ] as const) {
          const cost = committee.get(
            `cost|${source}||${bandOfPhase(phase)}|${term}`,
          ) as Record<string, string>;
          expect(cost).toMatchObject({
            ...head,
            committeeSize: "",
            runs: String(ordered.length),
          });
          expect(Number(cost.ms)).toBeCloseTo(estimate, 9);
          expect(Number(cost.low)).toBeCloseTo(interval[0], 9);
          expect(Number(cost.high)).toBeCloseTo(interval[1], 9);
          committeeRows += 1;
        }
      }
    }
    expect(committee.size).toBe(committeeRows);
    // The agreement grows with the square of the committee: no line fits
    // it exactly, and its interval has a width.
    const agreement = committee.get(
      `cost|simulated|token|packed|10|100|0||Agreement|fixed cost`,
    ) as Record<string, string>;
    expect(Number(agreement.high) - Number(agreement.low)).toBeGreaterThan(
      1e-6,
    );
    // The extraction grows linearly: the line through its medians is
    // exact, its fixed cost and its cost per member are equal, and its
    // interval is a point.
    const extraction = committee.get(
      `cost|simulated|token|packed|10|100|0||Extraction|cost per member`,
    ) as Record<string, string>;
    const extractionFixed = committee.get(
      `cost|simulated|token|packed|10|100|0||Extraction|fixed cost`,
    ) as Record<string, string>;
    expect(Number(extraction.ms)).toBeCloseTo(Number(extractionFixed.ms), 9);
    expect(Number(extraction.high) - Number(extraction.low)).toBeLessThan(1e-6);
    expect(Number(extraction.ms)).toBeCloseTo(1, 9);

    // Gas per entry: the node alone, the cells of the committee that spans
    // the sizes, by level and by number of entries; the claims of the
    // users apart, a band of their own at packed digest; and what each
    // costs in USD, at the price of the table.
    const gas = dataRows(
      path.join(outDirectory, "fig-gas-per-entry.data.csv"),
      ["asset", "level", "entries", "entryPoint"],
    );
    const bandOf = (column: string): string =>
      (
        GAS_BANDS.find(([gasColumn]) => gasColumn === column) as readonly [
          string,
          string,
          string,
        ]
      )[1];
    expect(gas.size).toBe(truth.gas.size + truth.claims.size);
    const priceOfGas = usdOf(1) as number;
    const priceSays = (usdPerEntry: string, gasPerEntry: number): void => {
      // Six significant digits in the data file.
      expect(Number(usdPerEntry) / (gasPerEntry * priceOfGas)).toBeCloseTo(
        1,
        5,
      );
    };
    for (const [key, values] of truth.gas) {
      const [asset, level, entries, column] = key.split("|") as [
        string,
        string,
        string,
        string,
      ];
      const row = gas.get(
        `${asset}|${level}|${entries}|${bandOf(column)}`,
      ) as Record<string, string>;
      expect(row).toMatchObject({
        asset,
        committeeSize: String(CAMPAIGN.committeeSize),
        quorumSize: String(CAMPAIGN.quorumSize),
        level,
        entries,
        runs: String(values.length),
      });
      expect(Number(row.gasPerEntryMedian)).toBe(medianOf(values));
      priceSays(row.usdPerEntryMedian, medianOf(values));
    }
    for (const [key, values] of truth.claims) {
      const [asset, level, entries] = key.split("|") as [
        string,
        string,
        string,
      ];
      const row = gas.get(
        `${asset}|${level}|${entries}|Claims after the run`,
      ) as Record<string, string>;
      expect(row).toMatchObject({
        committeeSize: String(CAMPAIGN.committeeSize),
        level: "packed-digest",
        runs: String(values.length),
      });
      expect(Number(row.gasPerEntryMedian)).toBe(medianOf(values));
      priceSays(row.usdPerEntryMedian, medianOf(values));
    }
    expect([...gas.values()][0]?.__header).toBe(
      "asset,committeeSize,quorumSize,level,entries,entryPoint,gasPerEntryMedian,usdPerEntryMedian,runs",
    );
    // The cell of 100,000 entries runs on the simulated pair alone: it is
    // in no figure in gas.
    expect([...gas.keys()].some((key) => key.includes("|100000|"))).toBe(false);

    // The cost of a staging call: per asset, ledger and level.
    const staging = dataRows(
      path.join(outDirectory, "fig-staging-call.data.csv"),
      ["asset", "ledger", "level", "figure"],
    );
    expect(staging.size).toBe(
      truth.stagingDurations.size + truth.stagingGas.size,
    );
    for (const [key, ofTheRuns] of truth.stagingDurations) {
      const row = staging.get(`${key}|durationMs`) as Record<string, string>;
      expect(row).toMatchObject({
        runs: String(ofTheRuns.length),
        p95: String(medianOf(ofTheRuns.map((run) => run.p95))),
      });
      expect(Number(row.median)).toBe(
        medianOf(ofTheRuns.map((run) => run.median)),
      );
    }
    for (const [key, values] of truth.stagingGas) {
      const row = staging.get(`${key}|gasUsed`) as Record<string, string>;
      expect(row).toMatchObject({ p95: "", runs: String(values.length) });
      expect(Number(row.median)).toBe(medianOf(values));
    }

    // The verifier: at packed, one series per ledger.
    const verifier = dataRows(
      path.join(outDirectory, "fig-verifier.data.csv"),
      ["panel", "asset", "ledger", "entries", "measure"],
    );
    expect(verifier.size).toBe(truth.verifier.size);
    for (const [key, values] of truth.verifier) {
      const [panel, asset, ledger, entries, column] = key.split(
        "|",
      ) as string[];
      const measure =
        { judgeVerificationMs: "verification", judgeBlameMs: "blame" }[
          column
        ] ?? column;
      const row = verifier.get(
        `${panel}|${asset}|${ledger}|${entries}|${measure}`,
      ) as Record<string, string>;
      expect(row).toMatchObject({
        panel,
        asset,
        ledger,
        entries,
        committeeSize: String(CAMPAIGN.committeeSize),
        runs: String(values.length),
      });
      expect(Number(row.median)).toBe(medianOf(values));
    }
  });

  test("the figure in gas holds no price of a gas of its own: a table written before it held a cost in USD gives none, and a table whose rows disagree on the price is refused", () => {
    const root = scratchDirectory("price-of-gas");
    const csvDirectory = path.join(root, "csv");
    mkdirSync(csvDirectory, { recursive: true });
    syntheticTables(csvDirectory);
    const file = path.join(csvDirectory, RUNS_TABLE);
    const table = readTable(file);
    const rewritten = (
      rows: Record<string, string>[],
      columns: readonly string[] = table.header,
    ): void => {
      const again = new CsvTable(file, [...columns]);
      for (const row of rows) {
        again.writeRow(columns.map((column) => row[column] ?? ""));
      }
      again.close();
    };
    // The columns of a cost taken out, as a table written before they were.
    const costs = table.header.filter((column) => column.endsWith("Usd"));
    rewritten(
      table.rows,
      table.header.filter((column) => !costs.includes(column)),
    );

    const without = drawFigures(csvDirectory, path.join(root, "without"));

    expect([without.status, without.stderr]).toEqual([0, ""]);
    const gas = dataRows(
      path.join(root, "without", "fig-gas-per-entry.data.csv"),
      ["entryPoint"],
    );
    expect(gas.size).toBeGreaterThan(0);
    for (const row of gas.values()) {
      expect(row.usdPerEntryMedian).toBe("");
    }

    // One run at twice the price of the others.
    syntheticTables(csvDirectory);
    const whole = readTable(file);
    rewritten(
      whole.rows.map((row, at) =>
        at === 0
          ? {
              ...row,
              targetGasTotalUsd: String(Number(row.targetGasTotalUsd) * 2),
            }
          : row,
      ),
    );

    const refused = drawFigures(csvDirectory, path.join(root, "mixed"));

    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(
      /runs\.csv holds more than one price of a gas in USD; write the tables again, at one price/,
    );
  });

  test("without runs.csv the plot script says so and exits with 2", () => {
    const root = scratchDirectory("no-figures");
    mkdirSync(path.join(root, "csv"), { recursive: true });

    const drawn = drawFigures(
      path.join(root, "csv"),
      path.join(root, "figures"),
    );

    expect(drawn.status).toBe(2);
    expect(drawn.stderr).toMatch(
      /plots\.py: no runs\.csv in .*; run `yarn eval:post-process` first/,
    );
  });
});
