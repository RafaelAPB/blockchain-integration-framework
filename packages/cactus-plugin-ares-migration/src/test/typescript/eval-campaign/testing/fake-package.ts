/*
 * A fake package for the tests of the command: the root of the package as
 * the command expects it, with tools on a PATH that print a version, an
 * interpreter of Python that answers what the setup asks, a runner that
 * ends as a file tells it to, and renderers that write a file and say so.
 * Nothing of the campaign runs here. The tests prove what the command
 * starts, what it writes and when it stops, on processes that cost
 * milliseconds.
 *
 * The fake stands in a directory of its own under the temporary directory
 * of the system, with the depth of the worktree, so that local/venv is
 * found two directories above the package as it is in the worktree. What
 * the fakes are asked is kept under calls/, at the root of the fake
 * worktree, away from what the command writes. The directory is one of
 * the directories of the tests (scratch.ts): a test file removes it once
 * its tests are over.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { CampaignCellVariables } from "../../utils/experiments";
import {
  CellRecord,
  RUNNER_SCHEMA_VERSION,
  cellName,
} from "../../utils/eval-runner";
import type { Launch } from "../process";
import { makeScratchDirectory } from "./scratch";

/**
 * What the fake package is made with: which tools stand on its PATH, and what
 * is there before the command runs.
 */
export interface FakePackageOptions {
  /**
   * The names of the tools put on the PATH, each a script that prints a
   * version; every tool when undefined.
   */
  readonly tools?: readonly string[];
  /**
   * Whether the interpreter of Python stands at local/venv; true when
   * undefined.
   */
  readonly python?: boolean;
  /** Whether the escrow is compiled under dist/foundry; true when undefined. */
  readonly contracts?: boolean;
  /** The scripts of scripts/eval the fake holds; every one when undefined. */
  readonly renderers?: readonly string[];
}

/**
 * A step of the plan of the fake runner: what one invocation of the runner
 * does.
 */
export interface FakeStep {
  /**
   * The records of cells written into the state of the experiment, in the shape
   * the runner writes them.
   */
  readonly records?: readonly CellRecord[];
  /** Lines written to the standard output. */
  readonly say?: readonly string[];
  /** Lines written to the standard error. */
  readonly err?: readonly string[];
  /** The code the runner exits with; 0 when undefined. */
  readonly exit?: number;
  /** A signal the runner ends itself with, in place of exiting. */
  readonly signal?: string;
  /**
   * A signal the runner goes on though it reached it: it listens for it
   * from its start, and ends when it is killed.
   */
  readonly ignore?: string;
  /** How long the runner waits before it ends, in milliseconds. */
  readonly sleepMs?: number;
}

/** A call of the fake runner: where it ran from, and what it was asked. */
export interface FakeRunnerCall {
  readonly cwd: string;
  readonly argv: readonly string[];
}

/** The fake package, and what the tests ask of it. */
export interface FakePackage {
  /** The root of the fake package. */
  readonly root: string;
  /** The root of the fake worktree, two directories above. */
  readonly worktree: string;
  /**
   * The PATH of the fake: its directory of tools alone, and no directory of the
   * system.
   */
  readonly pathValue: string;
  /** The interpreter of Python of the fake, where the campaign finds it. */
  readonly python: string;
  /**
   * How the runner of the fake is started, where the command looks for it: the
   * Node of the test, and the script under its name of the package.
   */
  readonly launch: Launch;
  /**
   * How a script of Node of the fake is started before its script: the Node of
   * the test alone, as the post-processing of the fake is asked.
   */
  readonly plainNode: Launch;
  /**
   * A directory for the reports of a test, under the fake worktree; the test
   * makes it by using it.
   */
  readonly reportDir: string;
  /**
   * Writes a file under the root of the package, making the directories on the
   * way; gives its path.
   */
  readonly write: (relative: string, text: string) => string;
  /** What the runner is told to do, one step per invocation to come. */
  readonly plan: (...steps: readonly FakeStep[]) => void;
  /** The calls of the fake runner so far. */
  readonly runnerCalls: () => readonly FakeRunnerCall[];
  /**
   * The calls of the fake post-processing and renderers so far, one line each.
   */
  readonly renderCalls: () => readonly string[];
  /** The files of requirements the fake pip was asked to install. */
  readonly pipInstalled: () => readonly string[];
  /**
   * The state of the campaign as the fake runner found it at each of its calls.
   */
  readonly journalsAtCalls: () => readonly unknown[];
}

/** The tools of the fake, and what each prints for --version. */
const TOOL_VERSIONS: Readonly<Record<string, string>> = {
  node: "v20.20.2",
  forge: "forge Version: 1.9.0-Homebrew",
  anvil: "anvil Version: 1.9.0-Homebrew",
};

/** The scripts of scripts/eval the fake holds. */
export const FAKE_RENDERERS = [
  "extrapolate.py",
  "render-figures.py",
  "render-tables.py",
] as const;

/** The requirements of the fake, in the shape of the file of the package. */
const FAKE_REQUIREMENTS = `# The modules of the figures, pinned.
contourpy==1.4.0
matplotlib==3.11.2
numpy==2.5.5
`;

/** A moment the records of the fake are stamped with. */
export const FAKE_TIME = "2026-12-05T10:00:00.000Z";

/** The record of a cell as the runner writes it when it is done with it. */
export function fakeRecord(
  cell: CampaignCellVariables,
  status: "done" | "probed" | "failed" | "too-long",
  error: string | null = null,
): CellRecord {
  return {
    cell: cellName(cell),
    ledger: cell.ledger,
    variables: cell,
    status,
    startedAt: FAKE_TIME,
    finishedAt: FAKE_TIME,
    probeMs: 30,
    runs: status === "done" ? cell.runs : null,
    durationMs: 700,
    error,
  };
}

/** The records of cells, all in one status. */
export function fakeRecords(
  cells: readonly CampaignCellVariables[],
  status: "done" | "probed" | "failed" | "too-long",
  error: string | null = null,
): readonly CellRecord[] {
  return cells.map((cell) => fakeRecord(cell, status, error));
}

/** A script of a shell, runnable, that prints the lines given. */
function shellScript(lines: readonly string[]): string {
  return `#!/bin/sh\n${lines.join("\n")}\n`;
}

/**
 * The commands of a shell the fakes call by their name: a shebang names the
 * shell itself, so it is not among them.
 */
const SHELL_COMMANDS = ["bash", "cat", "cp", "dirname", "mkdir"] as const;

/** Where a POSIX system holds them. */
const SHELL_DIRECTORIES = ["/bin", "/usr/bin"] as const;

/**
 * The root of the fake worktree, for a script of a shell wherever it stands
 * under it: the nearest directory above that holds calls/.
 */
const FIND_THE_WORKTREE = `here="$(cd "$(dirname "$0")" && pwd)"
worktree="$here"
while [ ! -d "$worktree/calls" ] && [ "$worktree" != "/" ]; do worktree="$(dirname "$worktree")"; done`;

const FAKE_INTERPRETER = `#!/bin/sh
# A fake interpreter of Python: it answers what the setup asks, and runs a fake renderer as the script of a shell it is.
${FIND_THE_WORKTREE}
case "$1" in
  --version) echo "Python 3.14.6" ;;
  -c)
    if [ -f "$worktree/matplotlib-version" ]; then cat "$worktree/matplotlib-version"; else echo "ModuleNotFoundError: No module named 'matplotlib'" >&2; exit 1; fi
    ;;
  -m)
    case "$2" in
      pip) echo "$5" >> "$worktree/pip-installed.txt"; echo "3.11.2" > "$worktree/matplotlib-version"; echo "fake pip: installed the requirements" ;;
      *) echo "fake python: not asked to run the module $2" >&2; exit 2 ;;
    esac
    ;;
  *) exec /bin/sh "$@" ;;
esac
`;

const FAKE_PYTHON3 = `#!/bin/sh
# A fake python3: it makes an environment that holds the fake interpreter, and says so.
here="$(cd "$(dirname "$0")" && pwd)"
case "$1 $2" in
  "-m venv") mkdir -p "$3/bin" && cp "$here/fake-python.sh" "$3/bin/python" && echo "$3" >> "$here/../venv-made.txt" ;;
  *) echo "fake python3: not asked for $*" >&2; exit 2 ;;
esac
`;

const FAKE_COMPILE = `#!/bin/sh
# A fake compilation of the contracts: it writes an artifact of the escrow.
set -e
cd "$(dirname "$0")/.."
mkdir -p dist/foundry/out/AresEscrow.sol
printf '%s\\n' '{"abi": [{"type": "function", "name": "prepare"}], "bytecode": {"object": "0x6080"}}' > dist/foundry/out/AresEscrow.sol/AresEscrow.json
echo "Compiler run successful"
`;

const FAKE_POST_PROCESS = `/*
 * A fake post-processing: it records what it was asked, writes the tables of
 * CSV, and ends as a file tells it to.
 */
const fs = require("node:fs");
const path = require("node:path");

const argv = process.argv.slice(2);
const reportDir = argv[argv.indexOf("--report-dir") + 1];
const calls = path.join(__dirname, "..", "..", "..", "..", "calls");
fs.appendFileSync(path.join(calls, "render-calls.txt"), ["post-process", ...argv].join(" ") + "\\n");
const exit = path.join(calls, "post-process.exit");
if (fs.existsSync(exit)) {
  process.exit(Number(fs.readFileSync(exit, "utf8").trim()));
}
const csv = path.join(reportDir, "csv");
fs.mkdirSync(csv, { recursive: true });
for (const table of ["runs", "calls", "receipts", "events", "cells", "exit"]) {
  fs.writeFileSync(path.join(csv, table + ".csv"), "cell,ledger\\n");
}
console.log("The tables are in " + csv + ".");
`;

/**
 * A fake renderer or extrapolation: it records what it was asked, writes a
 * file, and ends as a file tells it to.
 */
function fakeRenderer(name: string, writes: readonly string[]): string {
  return `#!/bin/sh
# A fake ${name}: it records its arguments, writes ${writes.length === 1 ? "a file" : "its files"}, and ends as a file tells it to.
name="${name}"
report=""; out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --report-dir) report="$2"; shift 2 ;;
    --out-dir) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
${FIND_THE_WORKTREE}
echo "$name --report-dir $report --out-dir $out" >> "$worktree/calls/render-calls.txt"
if [ -f "$worktree/calls/$name.exit" ]; then exit "$(cat "$worktree/calls/$name.exit")"; fi
if [ -z "$out" ]; then out="$report/output"; fi
${writes.join("\n")}
echo "${name}: drawn, one panel skipped for lack of data"
echo "${name}: a note on the standard error" >&2
`;
}

const FAKE_RUNNER = `/*
 * A fake runner: it reads its arguments, writes the records its step names into
 * the state of the experiment, and ends as its step says. Each invocation takes
 * the first step of the plan and removes it.
 */
const fs = require("node:fs");
const path = require("node:path");

const argv = process.argv.slice(2);
const valueOf = (flag) => {
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
};
const reportDir = valueOf("--report-dir");
const experiment = Number(valueOf("--experiment"));
const worktree = path.resolve(__dirname, "..", "..", "..", "..");
const calls = path.join(worktree, "calls");

const planFile = path.join(calls, "runner-plan.json");
const plan = fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, "utf8")) : [];
const step = plan.shift() || {};
fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));

const callsFile = path.join(calls, "runner-calls.json");
const soFar = fs.existsSync(callsFile) ? JSON.parse(fs.readFileSync(callsFile, "utf8")) : [];
soFar.push({ cwd: process.cwd(), argv });
fs.writeFileSync(callsFile, JSON.stringify(soFar, null, 2));

// What the campaign wrote of itself when the runner was asked to run.
const journal = path.join(reportDir, "campaign-state.json");
const journalsFile = path.join(calls, "journals-at-calls.json");
const journals = fs.existsSync(journalsFile) ? JSON.parse(fs.readFileSync(journalsFile, "utf8")) : [];
journals.push(fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, "utf8")) : null);
fs.writeFileSync(journalsFile, JSON.stringify(journals, null, 2));

// The state of the experiment, in the shape the runner writes it. A step
// that records no cell writes none: the chunk changed nothing.
const stateFile = path.join(reportDir, "experiment-" + experiment + "-state.json");
if ((step.records || []).length > 0) {
  const state = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, "utf8"))
    : { schemaVersion: ${RUNNER_SCHEMA_VERSION}, experiment, cells: [], sweeps: [] };
  for (const record of step.records) {
    state.cells = state.cells.filter((held) => held.cell !== record.cell);
    state.cells.push(record);
  }
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\\n");
}

if (step.ignore) {
  process.on(step.ignore, () => {
    process.stdout.write("the runner goes on though " + step.ignore + " reached it\\n");
  });
}
for (const line of step.say || []) {
  process.stdout.write(line + "\\n");
}
for (const line of step.err || []) {
  process.stderr.write(line + "\\n");
}
if (step.sleepMs) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, step.sleepMs);
}
if (step.signal) {
  process.kill(process.pid, step.signal);
}
process.exitCode = step.exit === undefined ? 0 : step.exit;
`;

/** Reads a file of JSON; null when it is not there or holds nothing. */
function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Makes the fake package under the temporary directory of the system.
 * The label tells one fake from another in the name of its directory.
 */
export function makeFakePackage(
  label: string,
  options: FakePackageOptions = {},
): FakePackage {
  const worktree = makeScratchDirectory(label);
  const root = path.join(worktree, "packages", "cactus-plugin-ares-migration");
  const bin = path.join(worktree, "bin");
  const calls = path.join(worktree, "calls");
  for (const directory of [bin, calls, path.join(root, "scripts", "eval")]) {
    mkdirSync(directory, { recursive: true });
  }

  const write = (file: string, text: string): string => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const writeUnder = (relative: string, text: string): string =>
    write(path.join(root, relative), text);
  const writeTool = (name: string, text: string): void => {
    chmodSync(write(path.join(bin, name), text), 0o755);
  };

  // The PATH of the fake names one directory, and that one holds all the
  // command looks for: a tool the fake does not put there is not on the
  // PATH, whatever the system holds. The commands of a shell the fakes
  // call by their name are linked into it from where the system holds them.
  for (const name of SHELL_COMMANDS) {
    const held = SHELL_DIRECTORIES.map((directory) =>
      path.join(directory, name),
    ).find((file) => existsSync(file));
    if (held !== undefined) {
      symlinkSync(held, path.join(bin, name));
    }
  }
  // The interpreter the environment is made of: runnable, as a copy of it
  // is what python3 puts in an environment.
  writeTool("fake-python.sh", FAKE_INTERPRETER);
  for (const tool of options.tools ?? [
    ...Object.keys(TOOL_VERSIONS),
    "python3",
  ]) {
    writeTool(
      tool,
      tool === "python3"
        ? FAKE_PYTHON3
        : shellScript([`echo "${TOOL_VERSIONS[tool] ?? "1.0"}"`]),
    );
  }
  if (options.python !== false) {
    chmodSync(
      write(
        path.join(worktree, "local", "venv", "bin", "python"),
        FAKE_INTERPRETER,
      ),
      0o755,
    );
  }
  if (options.contracts !== false) {
    writeUnder(
      path.join("dist", "foundry", "out", "AresEscrow.sol", "AresEscrow.json"),
      '{"abi": [{"type": "function", "name": "prepare"}], "bytecode": {"object": "0x6080"}}\n',
    );
  }
  writeUnder(path.join("scripts", "compile-contracts.sh"), FAKE_COMPILE);
  writeUnder(
    path.join("scripts", "eval", "requirements.txt"),
    FAKE_REQUIREMENTS,
  );
  writeUnder(path.join("scripts", "eval", "run-experiment.ts"), FAKE_RUNNER);
  writeUnder(
    path.join("scripts", "eval", "post-process.ts"),
    FAKE_POST_PROCESS,
  );
  const renderers = options.renderers ?? FAKE_RENDERERS;
  const rendererScripts: Readonly<Record<string, string>> = {
    "extrapolate.py": fakeRenderer("extrapolation", [
      'echo "ledger,phase,entries" > "$report/extrapolation.csv"',
    ]),
    "render-figures.py": fakeRenderer("figures", [
      'mkdir -p "$out/figures/data"',
      'echo "%PDF-1.4" > "$out/figures/frame-cost.pdf"',
      'echo "entries,latency" > "$out/figures/data/frame-cost-a.csv"',
      'echo "# The figures" > "$out/figures/index.md"',
    ]),
    "render-tables.py": fakeRenderer("tables", [
      'mkdir -p "$out/tables"',
      'echo "begin tabular" > "$out/tables/cells.tex"',
      'echo "| cell |" > "$out/tables/cells.md"',
      'echo "# The tables" > "$out/tables/index.md"',
    ]),
  };
  for (const name of renderers) {
    const script = rendererScripts[name];
    if (script !== undefined) {
      writeUnder(path.join("scripts", "eval", name), script);
    }
  }

  return {
    root,
    worktree,
    pathValue: bin,
    python: path.join(worktree, "local", "venv", "bin", "python"),
    launch: {
      command: process.execPath,
      prefix: [path.join("scripts", "eval", "run-experiment.ts")],
    },
    plainNode: { command: process.execPath, prefix: [] },
    reportDir: path.join(worktree, "reports", "eval"),
    write: writeUnder,
    plan: (...steps) => {
      writeFileSync(
        path.join(calls, "runner-plan.json"),
        `${JSON.stringify(steps, null, 2)}\n`,
      );
    },
    runnerCalls: () =>
      (readJson(path.join(calls, "runner-calls.json")) as
        | FakeRunnerCall[]
        | null) ?? [],
    renderCalls: () => {
      const file = path.join(calls, "render-calls.txt");
      try {
        return readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line !== "");
      } catch {
        return [];
      }
    },
    pipInstalled: () => {
      const file = path.join(worktree, "pip-installed.txt");
      try {
        return readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line !== "");
      } catch {
        return [];
      }
    },
    journalsAtCalls: () =>
      (readJson(path.join(calls, "journals-at-calls.json")) as
        | unknown[]
        | null) ?? [],
  };
}
