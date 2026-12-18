/*
 * The checks of what the campaign needs, and what the setup does with
 * them. Each check is a function of what it needs (the PATH, the package
 * root, the interpreter of Python) and gives a row of the table: what was
 * checked, what was found, whether it passes, and what to run when it
 * does not. A subcommand asks for the checks it needs alone: run for Node
 * and the contracts (and Foundry when a cell on the local node is
 * selected), render for Node, Python and matplotlib, setup for the six.
 *
 * With --install the setup makes what it can make itself: the environment
 * of Python (local/venv at the root of the worktree) with
 * scripts/eval/requirements.txt in it, downloaded from the network, and
 * the compiled contracts. Node and Foundry are never installed by the
 * command: their checks say what to run. With --smoke the smallest cell of
 * the campaign runs once, with the runner, into a temporary directory that
 * is removed after.
 *
 * The setup ends with the table on the standard output and the same rows
 * in setup.json, in the directory of the reports, when that directory can
 * be made. A signal that stops the command is passed on to the child that
 * runs, and the setup stops once that child has ended.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { readSoftware } from "../utils/eval-environment";
import { cellName, formatDuration } from "../utils/eval-runner";
import { RUNNER_LAUNCH, chunkArguments, smallestCell } from "./campaign";
import { EXIT, exitOfSignal } from "./codes";
import { readMemoryAndOsDetails, writeHardwareManifest } from "./hardware";
import {
  CAPTURE_TIMEOUT_MS,
  Launch,
  ProcessResult,
  Run,
  SignalSource,
  SignalWatch,
  capture,
  defaultPython,
  firstLineOf,
  isExecutableFile,
  resolveOnPath,
  startChild,
  watchSignals,
} from "./process";
import { formatTable, formatTime, whyNotMade } from "./report";

/**
 * The version of Node the campaign is pinned to, a release of Node 24.
 * Another version passes, with a note.
 */
export const CAMPAIGN_NODE_VERSION = "24.22.1";

/**
 * The artifact of the escrow Foundry compiles, relative to the package: what
 * the ledger connectors deploy the escrow from.
 */
export const ESCROW_ARTIFACT = path.join(
  "dist",
  "foundry",
  "out",
  "AresEscrow.sol",
  "AresEscrow.json",
);

/** The pinned modules of the environment of Python, relative to the package. */
export const REQUIREMENTS_FILE = path.join(
  "scripts",
  "eval",
  "requirements.txt",
);

/** The script that compiles the contracts, relative to the package. */
export const COMPILE_CONTRACTS_SCRIPT = path.join(
  "scripts",
  "compile-contracts.sh",
);

/** The name of the table of the setup, in the directory of the reports. */
export const SETUP_FILE = "setup.json";

/**
 * What is asked of the interpreter to know whether matplotlib is there: the
 * version it gives, on a line of its own.
 */
export const MATPLOTLIB_QUESTION =
  "import matplotlib; print(matplotlib.__version__)";

/** The names of the checks, in the order of the table. */
export const CHECKS = [
  "Node",
  "Foundry",
  "Contracts",
  "Python",
  "matplotlib",
  "Reports",
] as const;

/** The name of a check. */
export type CheckName = (typeof CHECKS)[number];

/**
 * How long the smoke cell may take, in milliseconds: the smallest cell runs in
 * seconds; a run past this is a run that hangs.
 */
const SMOKE_TIMEOUT_MS = 10 * 60_000;

/**
 * The chunk the smoke cell is given, in minutes: that of a chunk by default.
 */
const SMOKE_CHUNK_MINUTES = 10;

/** The checks the smoke cell needs to pass before it runs. */
const SMOKE_NEEDS: readonly CheckName[] = ["Node", "Contracts"];

/** A row of the table of the setup. */
export interface CheckRow {
  /** What is checked. */
  readonly name: string;
  /** What was found: a version, a path, or that nothing was. */
  readonly found: string;
  readonly passes: boolean;
  /** What is worth knowing when the check passes; empty when nothing is. */
  readonly note: string;
  /**
   * What to run when the check does not pass; empty when there is nothing to
   * run.
   */
  readonly toRun: string;
}

/** A row of the table. */
function row(
  name: string,
  found: string,
  passes: boolean,
  note = "",
  toRun = "",
): CheckRow {
  return { name, found, passes, note, toRun };
}

/** A path as a user reads it in a table: the home directory as `~`. */
export function shortHome(file: string): string {
  const home = process.env.HOME;
  return home === undefined || !file.startsWith(`${home}/`)
    ? file
    : `~${file.slice(home.length)}`;
}

/**
 * The version a process gave of itself on the first line with something in it,
 * of either of its outputs; undefined when it gave none.
 */
function versionIn(
  captured: { readonly stdout: string; readonly stderr: string },
  pattern: RegExp,
): string | undefined {
  return pattern.exec(
    firstLineOf(`${captured.stdout}\n${captured.stderr}`),
  )?.[1];
}

/** What is said of a process that had not ended when the time given to it was spent: it was ended. */
function didNotEnd(what: string, file: string): string {
  return `${what} at ${shortHome(file)} did not answer within ${String(
    CAPTURE_TIMEOUT_MS / 1_000,
  )} s, and was ended`;
}

/**
 * Whether Node is on the PATH and which version it is. The version the
 * campaign is pinned to passes alone; another passes with a note.
 */
export function checkNode(
  pathValue: string | undefined,
  run: Run = capture,
): CheckRow {
  const file = resolveOnPath("node", pathValue);
  if (file === null) {
    return row(
      "Node",
      "node is not on the PATH",
      false,
      "",
      `install Node ${CAMPAIGN_NODE_VERSION} and put it on the PATH: every chunk of the campaign runs with node`,
    );
  }
  const captured = run(file, ["--version"]);
  const version = versionIn(captured, /^v(\d+\.\d+\.\d+)/);
  if (version === undefined) {
    return row(
      "Node",
      captured.timedOut
        ? didNotEnd("node", file)
        : `${shortHome(file)} answers nothing to --version`,
      false,
      "",
      `put Node ${CAMPAIGN_NODE_VERSION} on the PATH: every chunk of the campaign runs with node`,
    );
  }
  const found = `${version}, at ${shortHome(file)}`;
  return version === CAMPAIGN_NODE_VERSION
    ? row("Node", found, true)
    : row(
        "Node",
        found,
        true,
        `the campaign is pinned to Node ${CAMPAIGN_NODE_VERSION}; with nvm: nvm use ${CAMPAIGN_NODE_VERSION}`,
      );
}

/**
 * Whether forge and anvil of Foundry are on the PATH: forge compiles the
 * contracts, and anvil is the local node of the second ledger.
 */
export function checkFoundry(
  pathValue: string | undefined,
  run: Run = capture,
): CheckRow {
  const tools = (["forge", "anvil"] as const).map((tool) => {
    const file = resolveOnPath(tool, pathValue);
    if (file === null) {
      return { there: false, found: `${tool} is not on the PATH` };
    }
    const captured = run(file, ["--version"]);
    const line = firstLineOf(`${captured.stdout}\n${captured.stderr}`);
    if (captured.timedOut) {
      return { there: false, found: didNotEnd(tool, file) };
    }
    return captured.exitCode === 0 && line !== ""
      ? { there: true, found: line }
      : {
          there: false,
          found: `${tool} at ${shortHome(file)} answers nothing to --version`,
        };
  });
  const passes = tools.every((tool) => tool.there);
  return row(
    "Foundry",
    tools.map((tool) => tool.found).join("; "),
    passes,
    "",
    passes
      ? ""
      : "install Foundry (foundryup, or brew install foundry) and put it on the PATH: forge compiles the contracts and anvil is the local node",
  );
}

/**
 * What the artifact of the escrow holds, when it holds what a deployment needs;
 * null when it is not an artifact or holds none.
 */
function escrowArtifactHolds(file: string): string | null {
  try {
    const artifact = JSON.parse(readFileSync(file, "utf8")) as {
      abi?: unknown;
      bytecode?: { object?: unknown };
    };
    if (!Array.isArray(artifact.abi) || artifact.abi.length === 0) {
      return null;
    }
    const bytecode = artifact.bytecode?.object;
    if (typeof bytecode !== "string" || bytecode === "") {
      return null;
    }
    return `${artifact.abi.length} ${artifact.abi.length === 1 ? "entry" : "entries"} of the ABI, and the bytecode`;
  } catch {
    return null;
  }
}

/** Whether the escrow is compiled, under dist/foundry/out of the package. */
export function checkContracts(packageRoot: string): CheckRow {
  const file = path.join(packageRoot, ESCROW_ARTIFACT);
  if (!existsSync(file)) {
    return row(
      "Contracts",
      `${ESCROW_ARTIFACT} is not there`,
      false,
      "",
      `compile them: bash ${COMPILE_CONTRACTS_SCRIPT}, with forge on the PATH; setup --install does it`,
    );
  }
  const holds = escrowArtifactHolds(file);
  return holds === null
    ? row(
        "Contracts",
        `${ESCROW_ARTIFACT} is not an artifact Foundry wrote: no ABI, or no bytecode`,
        false,
        "",
        `compile them again: bash ${COMPILE_CONTRACTS_SCRIPT}, with forge on the PATH`,
      )
    : row("Contracts", `${ESCROW_ARTIFACT}: ${holds}`, true);
}

/**
 * The version of matplotlib that requirements.txt pins; undefined when the file
 * is not there or pins none.
 */
export function pinnedMatplotlib(requirementsFile: string): string | undefined {
  if (!existsSync(requirementsFile)) {
    return undefined;
  }
  return /^matplotlib==(\S+)/m.exec(
    readFileSync(requirementsFile, "utf8"),
  )?.[1];
}

/** Whether the interpreter of Python is there and which version it is. */
export function checkPython(python: string, run: Run = capture): CheckRow {
  if (!isExecutableFile(python)) {
    return row(
      "Python",
      `${shortHome(python)} is not there`,
      false,
      "",
      "make the environment of Python at the root of the worktree: python3 -m venv local/venv, then setup --install",
    );
  }
  const captured = run(python, ["--version"]);
  const version = versionIn(captured, /^(Python \S+)/);
  return version === undefined
    ? row(
        "Python",
        captured.timedOut
          ? didNotEnd("the interpreter", python)
          : `${shortHome(python)} answers nothing to --version`,
        false,
        "",
        "make the environment of Python again: python3 -m venv local/venv",
      )
    : row("Python", `${version}, at ${shortHome(python)}`, true);
}

/**
 * Whether the interpreter imports matplotlib, and which version it is; the
 * version requirements.txt pins is told apart in a note.
 */
export function checkMatplotlib(
  python: string,
  pinned: string | undefined,
  run: Run = capture,
): CheckRow {
  const install = `install scripts/eval/requirements.txt into it: ${shortHome(python)} -m pip install -r scripts/eval/requirements.txt; setup --install does it`;
  if (!isExecutableFile(python)) {
    return row(
      "matplotlib",
      "not asked: the interpreter is not there",
      false,
      "",
      install,
    );
  }
  const captured = run(python, ["-c", MATPLOTLIB_QUESTION]);
  const version = /^\d+\.\d+(\.\d+)?/.exec(firstLineOf(captured.stdout))?.[0];
  if (captured.exitCode !== 0 || version === undefined) {
    return row(
      "matplotlib",
      captured.timedOut
        ? didNotEnd("the interpreter", python)
        : `not imported by ${shortHome(python)}`,
      false,
      "",
      install,
    );
  }
  return row(
    "matplotlib",
    `${version}, by ${shortHome(python)}`,
    true,
    pinned === undefined || pinned === version
      ? ""
      : `requirements.txt pins ${pinned}`,
  );
}

/**
 * Whether the directory of the reports is there, and that it can be made when
 * it is not: it is made.
 */
export function checkReportDir(reportDir: string): CheckRow {
  try {
    mkdirSync(reportDir, { recursive: true });
  } catch (error) {
    return row(
      "Reports",
      `${reportDir} cannot be made: ${whyNotMade(error)}`,
      false,
      "",
      "give with --report-dir a directory that can be written",
    );
  }
  const osDetails = readMemoryAndOsDetails(reportDir);
  return row("Reports", reportDir, true, osDetails.slowWslMountWarning ?? "");
}

/**
 * What the checks need to know: where the package is, where the reports go,
 * which interpreter of Python to ask, and what the PATH is.
 */
export interface CheckOptions {
  readonly packageRoot: string;
  readonly reportDir: string;
  /**
   * The interpreter named by --python; the one of local/venv when undefined.
   */
  readonly python: string | undefined;
  /**
   * The PATH the tools are looked for on; the one of the command when
   * undefined.
   */
  readonly pathValue: string | undefined;
  /**
   * How a process is run to its end; the capture of the process module when
   * omitted.
   */
  readonly run?: Run;
}

/**
 * The interpreter the setup asks: the one --python names, or the environment of
 * Python of the campaign.
 */
export function pythonOf(
  options: Pick<CheckOptions, "packageRoot" | "python">,
): string {
  return options.python ?? defaultPython(options.packageRoot);
}

/**
 * The checks asked for, in the order of the table; the six when none are
 * named. Nothing is installed here: the checks look, and the directory of
 * the reports is made by its check.
 */
export function checkSetup(
  options: CheckOptions,
  names: readonly CheckName[] = CHECKS,
): readonly CheckRow[] {
  const run = options.run ?? capture;
  const python = pythonOf(options);
  const wanted = new Set<CheckName>(names);
  const checks: Readonly<Record<CheckName, () => CheckRow>> = {
    Node: () => checkNode(options.pathValue, run),
    Foundry: () => checkFoundry(options.pathValue, run),
    Contracts: () => checkContracts(options.packageRoot),
    Python: () => checkPython(python, run),
    matplotlib: () =>
      checkMatplotlib(
        python,
        pinnedMatplotlib(path.join(options.packageRoot, REQUIREMENTS_FILE)),
        run,
      ),
    Reports: () => checkReportDir(options.reportDir),
  };
  return CHECKS.filter((name) => wanted.has(name)).map((name) =>
    checks[name](),
  );
}

/**
 * The table of the setup: a line per check, with what was found, and the note
 * of a check that passes or what to run for one that does not.
 */
export function formatSetupTable(rows: readonly CheckRow[]): string {
  return formatTable(
    ["Check", "Found", "Result", "Note, or what to run"],
    rows.map((check) => [
      check.name,
      check.found,
      check.passes ? "passes" : "fails",
      check.passes ? check.note : check.toRun,
    ]),
  );
}

/** What the setup was asked for. */
export interface SetupOptions extends CheckOptions {
  readonly install: boolean;
  readonly smoke: boolean;
  /**
   * How the runner is started for the smoke cell; the runner with Node when
   * omitted.
   */
  readonly launch?: Launch;
  readonly now?: () => number;
  /**
   * Where a signal that stops the command reaches it; the process when
   * omitted.
   */
  readonly signals?: SignalSource;
  /**
   * How long a child that was sent a signal is given to end, in milliseconds;
   * the grace period of the process module when omitted.
   */
  readonly signalGraceMs?: number;
  /**
   * Receives what the steps say as they run, and what the processes they run
   * print.
   */
  readonly err?: (line: string) => void;
}

/**
 * What setup.json holds: the rows of the table, and when and where they were
 * checked.
 */
export interface SetupReport {
  readonly schemaVersion: 1;
  readonly checkedAt: string;
  readonly packageRoot: string;
  readonly reportDir: string;
  readonly python: string;
  readonly install: boolean;
  readonly smoke: boolean;
  readonly passes: boolean;
  readonly checks: readonly CheckRow[];
}

/** What became of an invocation of the setup. */
export interface SetupResult {
  readonly code: number;
  /** The table of the setup; empty when a signal stopped it before the checks. */
  readonly table: string;
  readonly rows: readonly CheckRow[];
  readonly passes: boolean;
  /** Where setup.json is written. */
  readonly file: string;
  /**
   * Whether setup.json was written. It is not when the directory of the
   * reports cannot be made: its row says why, and what to run.
   */
  readonly written: boolean;
  /** Why a signal stopped the setup, when one reached the command; null otherwise. */
  readonly stopped: string | null;
}

/**
 * Runs a step of the installation to its end, passing on to it a signal that
 * stops the command, and says how it ended when it did not end well.
 */
async function runStep(
  spec: Launch & { readonly args: readonly string[] },
  cwd: string,
  say: (line: string) => void,
  now: () => number,
  watch: SignalWatch,
): Promise<void> {
  const child = startChild({
    ...spec,
    cwd,
    now,
    onLine: (_stream, line) => say(`  ${line}`),
  });
  watch.guard(child);
  let result: ProcessResult;
  try {
    result = await child.result;
  } finally {
    watch.release(child);
  }
  if (result.signal !== null) {
    say(`the step was ended by the signal ${result.signal}`);
  } else if (result.exitCode !== 0) {
    say(`the step ended with the code ${String(result.exitCode)}`);
  }
}

/** Whether the interpreter imports matplotlib. */
function hasMatplotlib(python: string, run: Run): boolean {
  return run(python, ["-c", MATPLOTLIB_QUESTION]).exitCode === 0;
}

/**
 * Makes what the command can make itself, each step printed as it runs:
 * the environment of Python where it is absent, the pinned modules where
 * matplotlib is not imported, and the contracts where the artifact is
 * not there. What cannot be made here is said, and the checks that
 * follow say what to run. No step begins once a signal stopped the
 * command.
 */
async function install(
  options: SetupOptions,
  python: string,
  say: (line: string) => void,
  watch: SignalWatch,
): Promise<void> {
  const now = options.now ?? Date.now;
  const environment = path.resolve(
    options.packageRoot,
    "..",
    "..",
    "local",
    "venv",
  );
  const requirements = path.join(options.packageRoot, REQUIREMENTS_FILE);
  if (!isExecutableFile(python)) {
    if (python === defaultPython(options.packageRoot)) {
      const python3 = resolveOnPath("python3", options.pathValue);
      if (python3 === null) {
        say(
          "the environment of Python is absent and python3 is not on the PATH: nothing can be made here",
        );
      } else {
        say(
          `making the environment of Python: ${python3} -m venv ${shortHome(environment)}`,
        );
        await runStep(
          { command: python3, prefix: [], args: ["-m", "venv", environment] },
          options.packageRoot,
          say,
          now,
          watch,
        );
      }
    } else {
      say(
        `${shortHome(python)} is not there: --python names an interpreter that does not exist`,
      );
    }
  }
  const run = options.run ?? capture;
  if (
    watch.received() === null &&
    isExecutableFile(python) &&
    !hasMatplotlib(python, run)
  ) {
    say(
      `installing ${REQUIREMENTS_FILE} into the environment: ${shortHome(python)} -m pip install -r ${requirements}`,
    );
    await runStep(
      {
        command: python,
        prefix: [],
        args: ["-m", "pip", "install", "-r", requirements],
      },
      options.packageRoot,
      say,
      now,
      watch,
    );
  }
  if (
    watch.received() === null &&
    escrowArtifactHolds(path.join(options.packageRoot, ESCROW_ARTIFACT)) ===
      null
  ) {
    const forge = resolveOnPath("forge", options.pathValue);
    if (forge === null) {
      say(
        `the contracts are missing and forge is not on the PATH: they cannot be compiled here; install Foundry, then: bash ${COMPILE_CONTRACTS_SCRIPT}`,
      );
    } else {
      say(`compiling the contracts: bash ${COMPILE_CONTRACTS_SCRIPT}`);
      await runStep(
        { command: "bash", prefix: [], args: [COMPILE_CONTRACTS_SCRIPT] },
        options.packageRoot,
        say,
        now,
        watch,
      );
    }
  }
}

/**
 * The line of the runner that says what failed in the smoke cell; the last
 * line it printed when none says it.
 */
function failureIn(result: ProcessResult): string {
  return (
    result.stderr.find((line) => line.includes("failed")) ??
    [...result.stdout, ...result.stderr].at(-1) ??
    "nothing was printed"
  );
}

/**
 * The row of the smoke cell: the smallest cell of the campaign, run once
 * with the runner into a temporary directory, which is removed after
 * whatever came of the cell. The cell runs when Node and the contracts
 * pass their checks; otherwise the row says why it did not. A signal that
 * stops the command is passed on to the runner.
 */
async function smokeRow(
  options: SetupOptions,
  checks: readonly CheckRow[],
  say: (line: string) => void,
  watch: SignalWatch,
): Promise<CheckRow> {
  const missing = checks.filter(
    (check) => SMOKE_NEEDS.includes(check.name as CheckName) && !check.passes,
  );
  if (missing.length > 0) {
    const names = missing.map((check) => check.name).join(" and ");
    return row(
      "Smoke",
      `not run: ${names} ${missing.length === 1 ? "does" : "do"} not pass`,
      false,
      "",
      missing.map((check) => check.toRun).join("; "),
    );
  }
  const now = options.now ?? Date.now;
  const smallest = smallestCell();
  const name = cellName(smallest.cell);
  const directory = mkdtempSync(path.join(os.tmpdir(), "ares-eval-smoke-"));
  say(`running the smallest cell once, ${name}, into ${directory}`);
  const child = startChild({
    ...(options.launch ?? RUNNER_LAUNCH),
    args: chunkArguments({
      experiment: smallest.experiment,
      chunkMinutes: SMOKE_CHUNK_MINUTES,
      ledger: smallest.cell.ledger,
      only: name,
      reportDir: directory,
    }),
    cwd: options.packageRoot,
    now,
    onLine: (_stream, line) => say(`  ${line}`),
  });
  watch.guard(child);
  // The time a smoke cell may take: past it, the runner is killed.
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.stop("SIGKILL");
  }, SMOKE_TIMEOUT_MS);
  let ended: { readonly result: ProcessResult } | { readonly error: string };
  try {
    ended = { result: await child.result };
  } catch (error) {
    ended = { error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timeout);
    watch.release(child);
    rmSync(directory, { recursive: true, force: true });
  }
  say(`the directory of the smoke, ${directory}, is removed`);
  if ("error" in ended) {
    return row(
      "Smoke",
      `the runner could not be started: ${ended.error}`,
      false,
    );
  }
  const { result } = ended;
  if (result.signal !== null) {
    const passedOn = watch.received();
    return row(
      "Smoke",
      `${name} was ended by the signal ${result.signal} after ${formatDuration(result.durationMs)}`,
      false,
      "",
      passedOn !== null
        ? `the command was stopped by ${passedOn}: the cell is not measured; setup --smoke runs it again`
        : timedOut
          ? "the cell did not end within the ten minutes a smoke cell may take: look at the log of the runner above"
          : "the runner was ended by a signal the command did not send: look at what the system did to it, then: setup --smoke",
    );
  }
  return result.exitCode === 0
    ? row(
        "Smoke",
        `${name} ran in ${formatDuration(result.durationMs)}, once`,
        true,
      )
    : row(
        "Smoke",
        `${name} ended with the code ${String(result.exitCode)} after ${formatDuration(result.durationMs)}: ${failureIn(result)}`,
        false,
        "",
        "the cell failed: what the runner printed is above",
      );
}

/**
 * Runs the setup: the steps of --install, the checks, the smoke cell of
 * --smoke; then the table on the standard output and setup.json, which is
 * written only when the directory of the reports can be made. A signal
 * that stops the command ends the step or the cell that runs, and the
 * setup with it, with the code of the signal.
 */
export async function runSetup(options: SetupOptions): Promise<SetupResult> {
  const now = options.now ?? Date.now;
  const err = options.err ?? (() => undefined);
  const say = (line: string): void => err(line);
  const reportDir = path.resolve(options.reportDir);
  const file = path.join(reportDir, SETUP_FILE);
  const watch = watchSignals(options.signals, options.signalGraceMs);
  const stoppedBySignal = (): SetupResult | null => {
    const signal = watch.received();
    return signal === null
      ? null
      : {
          code: exitOfSignal(signal),
          table: "",
          rows: [],
          passes: false,
          file,
          written: false,
          stopped: `the setup was stopped by ${signal}`,
        };
  };
  try {
    if (options.install) {
      await install(options, pythonOf(options), say, watch);
    }
    const stopped = stoppedBySignal();
    if (stopped !== null) {
      return stopped;
    }
    const checks = checkSetup({ ...options, reportDir });
    const rows = options.smoke
      ? [...checks, await smokeRow(options, checks, say, watch)]
      : checks;
    const stoppedAfter = stoppedBySignal();
    if (stoppedAfter !== null) {
      return stoppedAfter;
    }
    const passes = rows.every((check) => check.passes);
    // The table is written where the reports go, only when they can go
    // there: the row of the reports says why when they cannot.
    const written =
      checks.find((check) => check.name === "Reports")?.passes === true;
    if (written) {
      const report: SetupReport = {
        schemaVersion: 1,
        checkedAt: formatTime(now()),
        packageRoot: options.packageRoot,
        reportDir,
        python: pythonOf(options),
        install: options.install,
        smoke: options.smoke,
        passes,
        checks: rows,
      };
      writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
      if (
        options.run === undefined &&
        existsSync(path.join(options.packageRoot, "src"))
      ) {
        try {
          writeHardwareManifest(
            reportDir,
            readSoftware({
              packageRoot: options.packageRoot,
              path: options.pathValue,
            }),
            options.pathValue,
          );
        } catch {
          // Synthetic test package roots omit full monorepo sources.
        }
      }
    }
    return {
      code: passes ? EXIT.settled : EXIT.refused,
      table: formatSetupTable(rows),
      rows,
      passes,
      file,
      written,
      stopped: null,
    };
  } finally {
    watch.stop();
  }
}
