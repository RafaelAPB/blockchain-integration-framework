/*
 * The setup (eval-campaign/setup.ts) against a fake package and a fake
 * PATH: tools that print a version, an interpreter of Python that answers
 * what the setup asks, a script that compiles an artifact of the escrow.
 * Each check is read alone, then the setup as a command: what it prints,
 * what it writes (setup.json), and that it changes nothing unless asked.
 * With --install, the steps are the scripts of the fake: nothing is
 * installed here. With --smoke, the cell is the fake runner's: no cell
 * runs here.
 */

import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { Captured, Run, captureWithin } from "./eval-campaign/process";
import {
  CHECKS,
  CheckName,
  CheckRow,
  COMPILE_CONTRACTS_SCRIPT,
  ESCROW_ARTIFACT,
  REQUIREMENTS_FILE,
  SETUP_FILE,
  SetupOptions,
  SetupReport,
  SetupResult,
  CAMPAIGN_NODE_VERSION,
  checkContracts,
  checkFoundry,
  checkMatplotlib,
  checkNode,
  checkPython,
  checkReportDir,
  checkSetup,
  formatSetupTable,
  pinnedMatplotlib,
  pythonOf,
  runSetup,
  shortHome,
} from "./eval-campaign/setup";
import {
  FakePackage,
  FakeStep,
  makeFakePackage,
} from "./eval-campaign/testing/fake-package";
import {
  makeScratchDirectory,
  removeScratchDirectories,
} from "./eval-campaign/testing/scratch";
import { CampaignCellVariables, experimentOf } from "./utils/experiments";
import { cellName } from "./utils/eval-runner";

const PACKAGE_ROOT = path.resolve(__dirname, "../../../..");

// The directories the tests of this file made are removed once they are
// over, whether they passed or failed.
afterAll(() => removeScratchDirectories());

/** A moment the clock of the tests stands at. */
const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);

/**
 * The first cell of the first experiment, in the order of the grid: the
 * smallest cell of the campaign.
 */
const SMALLEST_CELL = experimentOf(1).cells[0] as CampaignCellVariables;

/** The name of the smallest cell, as the runner names it. */
const SMALLEST = cellName(SMALLEST_CELL);

/** The three signals that stop the command. */
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** What a process answered that ended well, with nothing on its outputs. */
const ANSWERED: Captured = {
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
};

/** What a process answered that had not ended when the time given to it was spent. */
const TIMED_OUT: Captured = {
  exitCode: null,
  signal: "SIGTERM",
  stdout: "",
  stderr: "",
  timedOut: true,
};

/** Reads a file as its lines; none when the file is not there. */
function linesOf(file: string): readonly string[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
    : [];
}

/**
 * Makes the fake interpreter answer that it imports matplotlib, in the version
 * given.
 */
function withMatplotlib(fake: FakePackage, version = "3.11.2"): void {
  writeFileSync(path.join(fake.worktree, "matplotlib-version"), `${version}\n`);
}

/**
 * Puts on the PATH of the fake a tool that prints the lines given, in place of
 * the one with that name.
 */
function toolPrinting(
  fake: FakePackage,
  name: string,
  ...lines: string[]
): void {
  writeFileSync(
    path.join(fake.worktree, "bin", name),
    `#!/bin/sh\n${lines.map((line) => `echo "${line}"`).join("\n")}\n`,
  );
}

/**
 * Puts a copy of the fake interpreter somewhere else than the environment of
 * the campaign.
 */
function anotherInterpreter(fake: FakePackage): string {
  const file = path.join(fake.worktree, "elsewhere", "bin", "python");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, readFileSync(fake.python, "utf8"));
  chmodSync(file, 0o755);
  return file;
}

/**
 * Whether a file stands under a directory, at any depth.
 */
function isUnder(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
}

/**
 * Runs the setup on the fake package, with what it was asked for. The
 * package and its PATH are the fake's, and cannot be named otherwise; the
 * interpreter and the directory of the reports are the fake's, or ones a
 * test put under the fake. So no test reaches the package of the
 * repository, the PATH of the process, or an interpreter of the system:
 * nothing is installed or compiled for real.
 */
function runTheSetup(
  fake: FakePackage,
  asked: Partial<Omit<SetupOptions, "packageRoot" | "pathValue">> = {},
): Promise<SetupResult> {
  if (asked.python !== undefined && !isUnder(fake.worktree, asked.python)) {
    throw new Error(
      `${asked.python} is not under the fake: a test names an interpreter of the fake alone`,
    );
  }
  if (
    asked.reportDir !== undefined &&
    !isUnder(fake.worktree, asked.reportDir)
  ) {
    throw new Error(
      `${asked.reportDir} is not under the fake: a test names a directory of the fake alone`,
    );
  }
  return runSetup({
    packageRoot: fake.root,
    reportDir: fake.reportDir,
    python: undefined,
    pathValue: fake.pathValue,
    install: false,
    smoke: false,
    launch: fake.launch,
    now: () => T0,
    ...asked,
  });
}

/** The row of a check in what the setup wrote. */
function rowOf(result: SetupResult, name: string): CheckRow {
  const row = result.rows.find((check) => check.name === name);
  if (row === undefined) {
    throw new Error(`the setup holds no check named ${name}`);
  }
  return row;
}

/** The line of a check in the table of the setup. */
function lineOf(table: string, name: string): string {
  const line = table.split("\n").find((entry) => entry.startsWith(`${name} `));
  if (line === undefined) {
    throw new Error(`the table of the setup holds no line for ${name}`);
  }
  return line;
}

/** Reads what the setup wrote. */
function written(result: SetupResult): SetupReport {
  return JSON.parse(readFileSync(result.file, "utf8")) as SetupReport;
}

/**
 * The directories of a smoke under the temporary directory of the system,
 * by their name.
 */
const smokeDirectories = (): readonly string[] =>
  readdirSync(os.tmpdir())
    .filter((name) => name.startsWith("ares-eval-smoke-"))
    .sort();

/** The directory the setup said the smoke cell runs in. */
const directoryOf = (said: readonly string[]): string => {
  const line = said.find((entry) =>
    entry.startsWith("running the smallest cell once, "),
  );
  const match = /^running the smallest cell once, \S+, into (.+)$/.exec(
    line ?? "",
  );
  if (match === null) {
    throw new Error("the setup did not say where the smoke cell runs");
  }
  return match[1] as string;
};

/** What to run when the directory of the reports cannot be made. */
const GIVE_A_DIRECTORY =
  "give with --report-dir a directory that can be written";

describe("A check of the setup", () => {
  describe("takes what it needs, and gives a row of the table", () => {
    it("Node: the version on the PATH, the one the campaign is pinned to", () => {
      const fake = makeFakePackage("check-node");
      expect(CAMPAIGN_NODE_VERSION).toBe("24.22.1");
      expect(checkNode(fake.pathValue)).toEqual({
        name: "Node",
        found: `24.22.1, at ${path.join(fake.worktree, "bin", "node")}`,
        passes: true,
        note: "",
        toRun: "",
      });
    });

    it("Node: another version passes, with a note of the version the campaign is pinned to", () => {
      const fake = makeFakePackage("check-node-other");
      toolPrinting(fake, "node", "v22.1.0");
      expect(checkNode(fake.pathValue)).toMatchObject({
        name: "Node",
        passes: true,
        note: "the campaign is pinned to Node 24.22.1; with nvm: nvm use 24.22.1",
        toRun: "",
      });
      expect(checkNode(fake.pathValue).found).toMatch(/^22\.1\.0, at /);
    });

    it("Node: absent from the PATH, the check fails and says what to run", () => {
      const fake = makeFakePackage("check-node-absent", {
        tools: ["forge", "anvil"],
      });
      const row = checkNode(fake.pathValue);
      expect(row).toMatchObject({
        name: "Node",
        found: "node is not on the PATH",
        passes: false,
        note: "",
      });
      expect(row.toRun).toContain("Node 24.22.1");
    });

    it("Node: on the PATH and answering nothing is not a Node the campaign can run with", () => {
      const fake = makeFakePackage("check-node-silent");
      writeFileSync(
        path.join(fake.worktree, "bin", "node"),
        "#!/bin/sh\nexit 1\n",
      );
      const row = checkNode(fake.pathValue);
      expect(row.passes).toBe(false);
      expect(row.found).toMatch(/answers nothing to --version$/);
      expect(row.found).toContain(path.join(fake.worktree, "bin", "node"));
    });

    it("is a function of the PATH and of what the process answered, as a test gives both", () => {
      // No process runs: the check is told what the tool answered.
      const directory = makeScratchDirectory("check-pure");
      const node = path.join(directory, "node");
      writeFileSync(node, "#!/bin/sh\n");
      chmodSync(node, 0o755);
      const answered: Run = (command, args) => ({
        exitCode: command === node && args[0] === "--version" ? 0 : 1,
        signal: null,
        stdout: command === node ? "v24.22.1\n" : "",
        stderr: "",
        timedOut: false,
      });
      expect(checkNode(directory, answered)).toMatchObject({
        found: `24.22.1, at ${node}`,
        passes: true,
      });
    });

    it("Foundry: forge and anvil on the PATH, with what they say of themselves", () => {
      const fake = makeFakePackage("check-foundry");
      expect(checkFoundry(fake.pathValue)).toEqual({
        name: "Foundry",
        found: "forge Version: 1.9.0-Homebrew; anvil Version: 1.9.0-Homebrew",
        passes: true,
        note: "",
        toRun: "",
      });
    });

    it("Foundry: one of the two absent, the check fails and says what to run", () => {
      const fake = makeFakePackage("check-foundry-absent", {
        tools: ["node", "forge"],
      });
      const row = checkFoundry(fake.pathValue);
      expect(row).toMatchObject({
        name: "Foundry",
        passes: false,
        found: "forge Version: 1.9.0-Homebrew; anvil is not on the PATH",
      });
      expect(row.toRun).toContain("Foundry");
    });

    it("Foundry: on the PATH and answering nothing", () => {
      const fake = makeFakePackage("check-foundry-silent");
      toolPrinting(fake, "forge");
      const row = checkFoundry(fake.pathValue);
      expect(row.passes).toBe(false);
      expect(row.found).toMatch(
        /^forge at .* answers nothing to --version; anvil Version: 1\.9\.0-Homebrew$/,
      );
    });

    it("the contracts: the artifact of the escrow Foundry compiled", () => {
      const fake = makeFakePackage("check-contracts");
      expect(ESCROW_ARTIFACT).toBe(
        path.join(
          "dist",
          "foundry",
          "out",
          "AresEscrow.sol",
          "AresEscrow.json",
        ),
      );
      expect(checkContracts(fake.root)).toEqual({
        name: "Contracts",
        found: `${ESCROW_ARTIFACT}: 1 entry of the ABI, and the bytecode`,
        passes: true,
        note: "",
        toRun: "",
      });
    });

    it("the contracts: absent, the check fails and says how to compile them", () => {
      const fake = makeFakePackage("check-contracts-absent", {
        contracts: false,
      });
      const row = checkContracts(fake.root);
      expect(row).toMatchObject({
        name: "Contracts",
        found: `${ESCROW_ARTIFACT} is not there`,
        passes: false,
      });
      expect(row.toRun).toContain(`bash ${COMPILE_CONTRACTS_SCRIPT}`);
    });

    it("the contracts: a file that is no artifact, or one without bytecode, fails", () => {
      const fake = makeFakePackage("check-contracts-broken");
      const artifact = path.join(fake.root, ESCROW_ARTIFACT);
      writeFileSync(artifact, "not json\n");
      expect(checkContracts(fake.root)).toMatchObject({
        found: `${ESCROW_ARTIFACT} is not an artifact Foundry wrote: no ABI, or no bytecode`,
        passes: false,
      });
      writeFileSync(
        artifact,
        '{"abi": [{"type": "function"}], "bytecode": {"object": ""}}\n',
      );
      expect(checkContracts(fake.root).passes).toBe(false);
    });

    it("Python: the interpreter of the environment, and its version", () => {
      const fake = makeFakePackage("check-python");
      expect(checkPython(fake.python)).toEqual({
        name: "Python",
        found: `Python 3.14.6, at ${fake.python}`,
        passes: true,
        note: "",
        toRun: "",
      });
    });

    it("Python: absent, the check fails and says how to make the environment", () => {
      const fake = makeFakePackage("check-python-absent", {
        python: false,
      });
      const row = checkPython(fake.python);
      expect(row).toMatchObject({
        name: "Python",
        found: `${fake.python} is not there`,
        passes: false,
      });
      expect(row.toRun).toContain("python3 -m venv local/venv");
    });

    it("matplotlib: not imported, the check fails and says how to install the pinned modules", () => {
      const fake = makeFakePackage("check-matplotlib-absent");
      const pinned = pinnedMatplotlib(path.join(fake.root, REQUIREMENTS_FILE));
      const row = checkMatplotlib(fake.python, pinned);
      expect(row).toMatchObject({ name: "matplotlib", passes: false });
      expect(row.found).toBe(`not imported by ${fake.python}`);
      expect(row.toRun).toContain(
        "-m pip install -r scripts/eval/requirements.txt",
      );
      expect(row.toRun).toContain("setup --install");
    });

    it("matplotlib: imported, with the version requirements.txt pins", () => {
      const fake = makeFakePackage("check-matplotlib");
      withMatplotlib(fake);
      const pinned = pinnedMatplotlib(path.join(fake.root, REQUIREMENTS_FILE));
      expect(checkMatplotlib(fake.python, pinned)).toEqual({
        name: "matplotlib",
        found: `3.11.2, by ${fake.python}`,
        passes: true,
        note: "",
        toRun: "",
      });
    });

    it("matplotlib: another version than the one pinned passes, with a note", () => {
      const fake = makeFakePackage("check-matplotlib-other");
      withMatplotlib(fake, "3.10.0");
      const pinned = pinnedMatplotlib(path.join(fake.root, REQUIREMENTS_FILE));
      expect(checkMatplotlib(fake.python, pinned)).toMatchObject({
        passes: true,
        found: `3.10.0, by ${fake.python}`,
        note: "requirements.txt pins 3.11.2",
      });
    });

    it("matplotlib: not asked of an interpreter that is not there", () => {
      const fake = makeFakePackage("check-matplotlib-no-python", {
        python: false,
      });
      expect(checkMatplotlib(fake.python, "3.11.2")).toMatchObject({
        name: "matplotlib",
        found: "not asked: the interpreter is not there",
        passes: false,
      });
    });

    it("the version requirements.txt pins is read off the file", () => {
      const fake = makeFakePackage("check-pin");
      expect(pinnedMatplotlib(path.join(fake.root, REQUIREMENTS_FILE))).toBe(
        "3.11.2",
      );
      // The file of the package pins a matplotlib, as the environment of
      // the campaign holds it.
      expect(
        pinnedMatplotlib(
          path.join(PACKAGE_ROOT, "scripts", "eval", "requirements.txt"),
        ),
      ).toMatch(/^\d+\.\d+\.\d+$/);
      expect(
        pinnedMatplotlib(
          path.join(os.tmpdir(), "no-requirements-of-anyone.txt"),
        ),
      ).toBeUndefined();
    });

    it("the directory of the reports is made, and a place that cannot be one fails", () => {
      const fake = makeFakePackage("check-reports");
      const nested = path.join(fake.reportDir, "deeper", "still");
      expect(checkReportDir(nested)).toEqual({
        name: "Reports",
        found: nested,
        passes: true,
        note: "",
        toRun: "",
      });
      expect(existsSync(nested)).toBe(true);

      // A file of that name, and a file on the way to it: said in a few
      // words, and what to run.
      const aFile = path.join(fake.worktree, "a-file");
      writeFileSync(aFile, "not a directory\n");
      expect(checkReportDir(aFile)).toEqual({
        name: "Reports",
        found: `${aFile} cannot be made: a file of that name is there`,
        passes: false,
        note: "",
        toRun: GIVE_A_DIRECTORY,
      });
      const under = path.join(aFile, "reports");
      expect(checkReportDir(under)).toEqual({
        name: "Reports",
        found: `${under} cannot be made: a file stands on the way to it`,
        passes: false,
        note: "",
        toRun: GIVE_A_DIRECTORY,
      });
    });
  });

  describe("says when a process was ended because the time given to it was spent", () => {
    it("Node", () => {
      const fake = makeFakePackage("check-node-timeout");
      const node = path.join(fake.worktree, "bin", "node");
      expect(checkNode(fake.pathValue, () => TIMED_OUT)).toMatchObject({
        name: "Node",
        found: `node at ${node} did not answer within 20 s, and was ended`,
        passes: false,
        note: "",
      });
      expect(checkNode(fake.pathValue, () => TIMED_OUT).toRun).toContain(
        "put Node 24.22.1 on the PATH",
      );
    });

    it("Foundry: forge and anvil are said so each, and the check fails", () => {
      const fake = makeFakePackage("check-foundry-timeout");
      const bin = path.join(fake.worktree, "bin");
      const saidOf = (tool: string): string =>
        `${tool} Version: 1.9.0-Homebrew`;
      const ended = (tool: string): string =>
        `${tool} at ${path.join(bin, tool)} did not answer within 20 s, and was ended`;
      const row = checkFoundry(fake.pathValue, (command) =>
        command === path.join(bin, "forge")
          ? TIMED_OUT
          : { ...ANSWERED, stdout: `${saidOf("anvil")}\n` },
      );
      expect(row).toMatchObject({
        name: "Foundry",
        found: `${ended("forge")}; ${saidOf("anvil")}`,
        passes: false,
      });
      expect(checkFoundry(fake.pathValue, () => TIMED_OUT).found).toBe(
        `${ended("forge")}; ${ended("anvil")}`,
      );
    });

    it("Python and matplotlib: the interpreter is said so", () => {
      const fake = makeFakePackage("check-python-timeout");
      const found = `the interpreter at ${fake.python} did not answer within 20 s, and was ended`;
      expect(checkPython(fake.python, () => TIMED_OUT)).toMatchObject({
        name: "Python",
        found,
        passes: false,
      });
      expect(
        checkMatplotlib(fake.python, "3.11.2", () => TIMED_OUT),
      ).toMatchObject({ name: "matplotlib", found, passes: false });
    });

    it("a tool that hangs is ended when the time of the capture is spent", () => {
      const fake = makeFakePackage("check-node-hangs");
      const node = path.join(fake.worktree, "bin", "node");
      writeFileSync(node, "#!/bin/sh\nexec /bin/sleep 20\n");

      const row = checkNode(fake.pathValue, captureWithin(500));

      expect(row).toMatchObject({
        name: "Node",
        found: `node at ${node} did not answer within 20 s, and was ended`,
        passes: false,
      });
    });
  });

  describe("stands in the table with what to run", () => {
    it("a line per check, the result, and the note of a check that passes or what to run for one that does not", () => {
      const table = formatSetupTable([
        {
          name: "Node",
          found: "24.22.1",
          passes: true,
          note: "a note",
          toRun: "not shown",
        },
        {
          name: "Contracts",
          found: "absent",
          passes: false,
          note: "not shown",
          toRun: "compile",
        },
      ]);
      const lines = table.split("\n");
      const [head, rule, node, contracts] = lines;
      expect(lines).toHaveLength(4);
      expect(head).toMatch(/^Check +Found +Result +Note, or what to run$/);
      expect(rule).toMatch(/^-+( +-+)+$/);
      expect(node).toMatch(/^Node +24\.22\.1 +passes +a note$/);
      expect(contracts).toMatch(/^Contracts +absent +fails +compile$/);
      // The columns are aligned: the rule and the results stand where the
      // head of their column stands.
      const resultAt = (head as string).indexOf("Result");
      expect(rule?.slice(resultAt)).toMatch(/^------( {2}|-+$)/);
      expect(node?.slice(resultAt)).toMatch(/^passes( {2}|$)/);
      expect(contracts?.slice(resultAt)).toMatch(/^fails( {2}|$)/);
    });
  });

  describe("is taken together by the setup, as a subcommand needs it", () => {
    it("the six checks, in the order of the table, and they pass on a package that holds everything", () => {
      const fake = makeFakePackage("check-setup");
      withMatplotlib(fake);
      const rows = checkSetup({
        packageRoot: fake.root,
        reportDir: fake.reportDir,
        python: undefined,
        pathValue: fake.pathValue,
      });
      expect(rows.map((row) => row.name)).toEqual(CHECKS);
      expect(rows.every((row) => row.passes)).toBe(true);
      expect(existsSync(fake.reportDir)).toBe(true);
    });

    it("run asks for Node and the contracts alone: forge, anvil and the interpreter are not asked", () => {
      const fake = makeFakePackage("check-subset", {
        tools: ["node"],
        python: false,
      });
      const asked: string[] = [];
      const run: Run = (command) => {
        asked.push(command);
        return { ...ANSWERED, stdout: "v24.22.1\n" };
      };

      const rows = checkSetup(
        {
          packageRoot: fake.root,
          reportDir: fake.reportDir,
          python: undefined,
          pathValue: fake.pathValue,
          run,
        },
        ["Node", "Contracts"],
      );

      expect(rows.map((row) => row.name)).toEqual(["Node", "Contracts"]);
      expect(asked).toEqual([path.join(fake.worktree, "bin", "node")]);
      expect(rows.every((row) => row.passes)).toBe(true);
      // The directory of the reports is made by its check alone.
      expect(existsSync(fake.reportDir)).toBe(false);
    });

    it("render asks for the interpreter and matplotlib, and Node unless the post-processing is skipped", () => {
      const fake = makeFakePackage("check-subset-python", { tools: [] });
      withMatplotlib(fake);
      const asked: string[] = [];
      const run: Run = (command, args) => {
        asked.push([command, ...args].join(" "));
        return args[0] === "--version"
          ? { ...ANSWERED, stdout: "Python 3.14.6\n" }
          : { ...ANSWERED, stdout: "3.11.2\n" };
      };

      const rows = checkSetup(
        {
          packageRoot: fake.root,
          reportDir: fake.reportDir,
          python: undefined,
          pathValue: fake.pathValue,
          run,
        },
        ["Python", "matplotlib"],
      );

      expect(rows.map((row) => row.name)).toEqual(["Python", "matplotlib"]);
      expect(rows.every((row) => row.passes)).toBe(true);
      expect(asked).toEqual([
        `${fake.python} --version`,
        `${fake.python} -c import matplotlib; print(matplotlib.__version__)`,
      ]);
    });

    it("the checks asked for stand in the order of the table, whatever the order they were named in", () => {
      const fake = makeFakePackage("check-subset-order", { tools: [] });
      const rows = checkSetup(
        {
          packageRoot: fake.root,
          reportDir: fake.reportDir,
          python: undefined,
          pathValue: fake.pathValue,
        },
        ["Python", "Node", "matplotlib"] as readonly CheckName[],
      );
      expect(rows.map((row) => row.name)).toEqual([
        "Node",
        "Python",
        "matplotlib",
      ]);
    });

    it("the interpreter the setup asks is the one --python names, or the one of the environment of the campaign", () => {
      const fake = makeFakePackage("check-python-of");
      const elsewhere = anotherInterpreter(fake);
      expect(pythonOf({ packageRoot: fake.root, python: undefined })).toBe(
        fake.python,
      );
      expect(pythonOf({ packageRoot: fake.root, python: elsewhere })).toBe(
        elsewhere,
      );
    });

    it("a path under the home directory is written with a tilde", () => {
      const home = process.env.HOME;
      process.env.HOME = "/home/of/no one";
      try {
        expect(shortHome("/home/of/no one/work/venv/bin/python")).toBe(
          "~/work/venv/bin/python",
        );
        expect(shortHome("/elsewhere/bin/python")).toBe(
          "/elsewhere/bin/python",
        );
      } finally {
        process.env.HOME = home;
      }
    });
  });
});

describe("The setup", () => {
  describe("checks and reports, and changes nothing", () => {
    it("ends with the code 0, the table, and setup.json when every check passes", async () => {
      const fake = makeFakePackage("setup-passes");
      withMatplotlib(fake);

      const result = await runTheSetup(fake);

      expect(result.code).toBe(0);
      expect(result.passes).toBe(true);
      expect(result.written).toBe(true);
      expect(result.stopped).toBeNull();
      expect(result.file).toBe(path.join(fake.reportDir, SETUP_FILE));
      expect(result.rows.map((row) => row.name)).toEqual(CHECKS);

      // A line per check, each saying what was found and that it passes.
      const lines = result.table.split("\n");
      expect(lines).toHaveLength(2 + CHECKS.length);
      expect(lines[0]).toMatch(/^Check +Found +Result +Note, or what to run$/);
      expect(lineOf(result.table, "Node")).toMatch(
        /^Node +24\.22\.1, at .* +passes$/,
      );
      expect(lineOf(result.table, "Foundry")).toMatch(
        /^Foundry +forge Version: 1\.9\.0-Homebrew; anvil Version: .* +passes$/,
      );
      expect(lineOf(result.table, "Contracts")).toMatch(
        /^Contracts +dist\/foundry\/out\/AresEscrow\.sol\/AresEscrow\.json: 1 entry of the ABI, and the bytecode +passes$/,
      );
      expect(lineOf(result.table, "Python")).toMatch(
        /^Python +Python 3\.14\.6, at .* +passes$/,
      );
      expect(lineOf(result.table, "matplotlib")).toMatch(
        /^matplotlib +3\.11\.2, by .* +passes$/,
      );
      const reports = lineOf(result.table, "Reports");
      expect(reports.startsWith("Reports ")).toBe(true);
      expect(reports).toContain(fake.reportDir);
      expect(reports.endsWith("  passes")).toBe(true);

      expect(written(result)).toMatchObject({
        schemaVersion: 1,
        checkedAt: "2026-12-05T10:00:00.000Z",
        packageRoot: fake.root,
        reportDir: fake.reportDir,
        python: fake.python,
        install: false,
        smoke: false,
        passes: true,
      });
      expect(written(result).checks).toEqual(result.rows);
    });

    it("ends with the code 2 and says what to run when the contracts are missing, and changes nothing", async () => {
      const fake = makeFakePackage("setup-missing", {
        contracts: false,
        python: false,
      });

      const result = await runTheSetup(fake);

      expect(result.code).toBe(2);
      expect(result.passes).toBe(false);
      const contracts = rowOf(result, "Contracts");
      expect(contracts.passes).toBe(false);
      expect(contracts.toRun).toContain(`bash ${COMPILE_CONTRACTS_SCRIPT}`);
      expect(rowOf(result, "Python").toRun).toContain(
        "python3 -m venv local/venv",
      );
      expect(lineOf(result.table, "Contracts")).toMatch(
        /^Contracts +.* is not there +fails +.*bash scripts\/compile-contracts\.sh.*setup --install does it$/,
      );
      // Nothing was made, and nothing was run.
      expect(existsSync(path.join(fake.root, ESCROW_ARTIFACT))).toBe(false);
      expect(existsSync(path.join(fake.worktree, "venv-made.txt"))).toBe(false);
      expect(linesOf(path.join(fake.worktree, "pip-installed.txt"))).toEqual(
        [],
      );
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(written(result).passes).toBe(false);
    });

    it("asks the interpreter --python names, and refuses one that is not there", async () => {
      const fake = makeFakePackage("setup-python");
      withMatplotlib(fake);
      const elsewhere = anotherInterpreter(fake);

      const named = await runTheSetup(fake, { python: elsewhere });
      expect(rowOf(named, "Python").found).toBe(
        `Python 3.14.6, at ${elsewhere}`,
      );
      expect(rowOf(named, "matplotlib").found).toBe(`3.11.2, by ${elsewhere}`);
      expect(written(named).python).toBe(elsewhere);
      expect(named.code).toBe(0);

      const absent = await runTheSetup(fake, {
        python: path.join(fake.worktree, "no-such-python"),
      });
      expect(absent.code).toBe(2);
      expect(rowOf(absent, "Python").passes).toBe(false);
    });
  });

  describe("returns the table, and writes nothing, when the directory of the reports cannot be made", () => {
    it("a file of that name: the row of the reports says why, and setup.json is not written", async () => {
      const fake = makeFakePackage("setup-no-report-dir");
      withMatplotlib(fake);
      const aFile = fake.write("a-file", "not a directory\n");

      const result = await runTheSetup(fake, { reportDir: aFile });

      expect(result.code).toBe(2);
      expect(result.written).toBe(false);
      expect(result.rows.map((row) => row.name)).toEqual(CHECKS);
      expect(result.rows.filter((row) => !row.passes)).toEqual([
        {
          name: "Reports",
          found: `${aFile} cannot be made: a file of that name is there`,
          passes: false,
          note: "",
          toRun: GIVE_A_DIRECTORY,
        },
      ]);
      expect(result.table.split("\n")).toHaveLength(2 + CHECKS.length);
      expect(result.file).toBe(path.join(aFile, SETUP_FILE));
      expect(existsSync(result.file)).toBe(false);
    });

    it("a file on the way to it", async () => {
      const fake = makeFakePackage("setup-no-report-dir-way");
      withMatplotlib(fake);
      const aFile = fake.write("a-file", "not a directory\n");

      const result = await runTheSetup(fake, {
        reportDir: path.join(aFile, "reports"),
      });

      expect(result.code).toBe(2);
      expect(result.written).toBe(false);
      expect(rowOf(result, "Reports").found).toBe(
        `${path.join(aFile, "reports")} cannot be made: a file stands on the way to it`,
      );
    });
  });

  describe("passes a signal that reaches the command on to the child that runs, and stops once it ended", () => {
    it("to a step of the installation: no step follows, and the setup ends with the code of the signal", async () => {
      const fake = makeFakePackage("setup-signal-install", {
        python: false,
        contracts: false,
      });
      // The fake python3 is replaced by one that takes its time.
      writeFileSync(
        path.join(fake.worktree, "bin", "python3"),
        "#!/bin/sh\necho 'making the environment'\nexec /bin/sleep 20\n",
      );
      const signals = new EventEmitter();
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        install: true,
        signals,
        err: (line) => {
          said.push(line);
          if (line === "  making the environment") {
            signals.emit("SIGTERM");
          }
        },
      });

      expect(result).toMatchObject({
        code: 143,
        table: "",
        rows: [],
        written: false,
        stopped: "the setup was stopped by SIGTERM",
      });
      expect(said).toEqual([
        expect.stringMatching(/^making the environment of Python: /),
        "  making the environment",
        "the step was ended by the signal SIGTERM",
      ]);
      // No environment was made, and no step followed.
      expect(existsSync(path.join(fake.worktree, "venv-made.txt"))).toBe(false);
      expect(linesOf(path.join(fake.worktree, "pip-installed.txt"))).toEqual(
        [],
      );
      expect(fake.runnerCalls()).toHaveLength(0);
      for (const listened of SIGNALS) {
        expect(signals.listenerCount(listened)).toBe(0);
      }
    });

    it("to the smoke cell: the cell is ended, its directory is removed, and no table is written", async () => {
      const fake = makeFakePackage("setup-signal-smoke");
      withMatplotlib(fake);
      const said: string[] = [];
      const step: FakeStep = { say: ["a: probing"], sleepMs: 20_000 };
      fake.plan(step);
      const signals = new EventEmitter();
      const before = smokeDirectories();

      const result = await runTheSetup(fake, {
        smoke: true,
        signals,
        err: (line) => {
          said.push(line);
          if (line === "  a: probing") {
            signals.emit("SIGINT");
          }
        },
      });

      expect(result).toMatchObject({
        code: 130,
        table: "",
        rows: [],
        written: false,
        stopped: "the setup was stopped by SIGINT",
      });
      expect(said.at(-1)).toMatch(
        /^the directory of the smoke, .+, is removed$/,
      );
      expect(existsSync(directoryOf(said))).toBe(false);
      expect(smokeDirectories()).toEqual(before);
      expect(existsSync(path.join(fake.reportDir, SETUP_FILE))).toBe(false);
      for (const listened of SIGNALS) {
        expect(signals.listenerCount(listened)).toBe(0);
      }
    });

    it("a smoke cell that does not end on the signal passed on is killed after the grace period", async () => {
      const fake = makeFakePackage("setup-signal-ignored");
      withMatplotlib(fake);
      const said: string[] = [];
      const step: FakeStep = {
        ignore: "SIGTERM",
        say: ["a: probing"],
        sleepMs: 20_000,
      };
      fake.plan(step);
      const signals = new EventEmitter();
      const before = smokeDirectories();
      const began = Date.now();

      const result = await runTheSetup(fake, {
        smoke: true,
        signals,
        signalGraceMs: 300,
        err: (line) => {
          said.push(line);
          if (line === "  a: probing") {
            signals.emit("SIGTERM");
          }
        },
      });

      expect(result.code).toBe(143);
      expect(Date.now() - began).toBeLessThan(15_000);
      expect(smokeDirectories()).toEqual(before);
      expect(existsSync(directoryOf(said))).toBe(false);
    });
  });

  describe("with --install, makes what it can make itself, each step printed as it runs", () => {
    it("the environment of Python, the pinned modules in it, and the contracts", async () => {
      const fake = makeFakePackage("setup-install", {
        python: false,
        contracts: false,
      });
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        install: true,
        err: (line) => said.push(line),
      });

      const python3 = path.join(fake.worktree, "bin", "python3");
      const environment = path.join(fake.worktree, "local", "venv");
      const requirements = path.join(fake.root, REQUIREMENTS_FILE);
      expect(said).toEqual([
        `making the environment of Python: ${python3} -m venv ${environment}`,
        `installing ${REQUIREMENTS_FILE} into the environment: ${fake.python} -m pip install -r ${requirements}`,
        "  fake pip: installed the requirements",
        `compiling the contracts: bash ${COMPILE_CONTRACTS_SCRIPT}`,
        "  Compiler run successful",
      ]);
      expect(linesOf(path.join(fake.worktree, "venv-made.txt"))).toEqual([
        environment,
      ]);
      expect(linesOf(path.join(fake.worktree, "pip-installed.txt"))).toEqual([
        requirements,
      ]);
      expect(fake.runnerCalls()).toHaveLength(0);

      // Nothing of the system ran. The PATH of the fake names one
      // directory, and python3 in it is the fake; the environment it made
      // holds the interpreter of the fake alone; the artifact is the one
      // the fake wrote (the escrow compiled for real has dozens of entries
      // of the ABI, not one).
      expect(readdirSync(fake.pathValue).sort()).toEqual([
        "anvil",
        "bash",
        "cat",
        "cp",
        "dirname",
        "fake-python.sh",
        "forge",
        "mkdir",
        "node",
        "python3",
      ]);
      expect(
        readFileSync(path.join(fake.worktree, "bin", "python3"), "utf8"),
      ).toContain("fake python3");
      expect(readdirSync(path.join(environment, "bin")).sort()).toEqual([
        "python",
      ]);
      expect(readFileSync(fake.python, "utf8")).toBe(
        readFileSync(path.join(fake.worktree, "bin", "fake-python.sh"), "utf8"),
      );
      expect(rowOf(result, "Contracts").found).toBe(
        `${ESCROW_ARTIFACT}: 1 entry of the ABI, and the bytecode`,
      );

      expect(result.code).toBe(0);
      expect(result.rows.map((row) => [row.name, row.passes])).toEqual(
        CHECKS.map((name) => [name, true]),
      );
      expect(rowOf(result, "Python").found).toBe(
        `Python 3.14.6, at ${fake.python}`,
      );
      expect(rowOf(result, "matplotlib").found).toBe(
        `3.11.2, by ${fake.python}`,
      );
      expect(written(result).install).toBe(true);
    });

    it("only the pinned modules when the environment is there", async () => {
      const fake = makeFakePackage("setup-install-modules");
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        install: true,
        err: (line) => said.push(line),
      });

      expect(said[0]).toMatch(
        /^installing scripts\/eval\/requirements\.txt into the environment: /,
      );
      expect(
        said.some((line) => line.startsWith("making the environment")),
      ).toBe(false);
      expect(
        said.some((line) => line.startsWith("compiling the contracts")),
      ).toBe(false);
      expect(existsSync(path.join(fake.worktree, "venv-made.txt"))).toBe(false);
      expect(result.code).toBe(0);
    });

    it("nothing when the environment is there with matplotlib and the contracts are there", async () => {
      const fake = makeFakePackage("setup-install-nothing");
      withMatplotlib(fake);
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        install: true,
        err: (line) => said.push(line),
      });

      expect(said).toEqual([]);
      expect(result.code).toBe(0);
    });

    it("says what it cannot make: the contracts without forge on the PATH", async () => {
      const fake = makeFakePackage("setup-install-no-forge", {
        tools: ["node", "anvil", "python3"],
        contracts: false,
      });
      withMatplotlib(fake);
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        install: true,
        err: (line) => said.push(line),
      });

      expect(said).toEqual([
        `the contracts are missing and forge is not on the PATH: they cannot be compiled here; install Foundry, then: bash ${COMPILE_CONTRACTS_SCRIPT}`,
      ]);
      expect(result.code).toBe(2);
      expect(rowOf(result, "Contracts").passes).toBe(false);
      expect(rowOf(result, "Foundry").passes).toBe(false);
    });

    it("says what it cannot make: the environment without python3 on the PATH", async () => {
      const fake = makeFakePackage("setup-install-no-python3", {
        tools: ["node", "forge", "anvil"],
        python: false,
      });
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        install: true,
        err: (line) => said.push(line),
      });

      expect(said[0]).toBe(
        "the environment of Python is absent and python3 is not on the PATH: nothing can be made here",
      );
      expect(result.code).toBe(2);
      expect(rowOf(result, "Python").passes).toBe(false);
      expect(existsSync(path.join(fake.worktree, "venv-made.txt"))).toBe(false);
    });

    it("makes no environment at the place of the campaign for an interpreter --python names that is not there", async () => {
      const fake = makeFakePackage("setup-install-python-named", {
        python: false,
      });
      const absent = path.join(fake.worktree, "elsewhere", "bin", "python");
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        install: true,
        python: absent,
        err: (line) => said.push(line),
      });

      expect(said[0]).toBe(
        `${absent} is not there: --python names an interpreter that does not exist`,
      );
      expect(existsSync(path.join(fake.worktree, "venv-made.txt"))).toBe(false);
      expect(result.code).toBe(2);
    });

    it("says when a step did not end well", async () => {
      const fake = makeFakePackage("setup-install-fails", {
        python: false,
        contracts: false,
      });
      // The fake python3 is replaced by one that fails.
      writeFileSync(
        path.join(fake.worktree, "bin", "python3"),
        "#!/bin/sh\necho 'no disk left'\nexit 2\n",
      );
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        install: true,
        err: (line) => said.push(line),
      });

      expect(said.slice(0, 3)).toEqual([
        expect.stringMatching(/^making the environment of Python: /),
        "  no disk left",
        "the step ended with the code 2",
      ]);
      expect(result.code).toBe(2);
      expect(rowOf(result, "Python").passes).toBe(false);
    });
  });

  describe("with --smoke, runs the smallest cell once, into a temporary directory that is removed after", () => {
    it("with the runner, as the campaign runs a chunk, and the row says the cell ran", async () => {
      const fake = makeFakePackage("setup-smoke");
      withMatplotlib(fake);
      const said: string[] = [];
      fake.plan({
        say: [
          "Experiment 1, Cost by state size and by level: 1 of 42 cells done",
        ],
        err: [`${SMALLEST}: done in 0.7 s`],
      });
      const directoriesBefore = smokeDirectories();

      const result = await runTheSetup(fake, {
        smoke: true,
        err: (line) => said.push(line),
      });

      expect(result.code).toBe(0);
      const calls = fake.runnerCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.cwd).toBe(realpathSync(fake.root));
      // The runner is asked as the campaign asks it for a chunk, for the
      // smallest cell alone; the directory is its last argument.
      expect(calls[0]?.argv.slice(0, -1)).toEqual([
        "--experiment",
        "1",
        "--chunk-minutes",
        "10",
        "--ledger",
        "simulated",
        "--only",
        SMALLEST,
        "--report-dir",
      ]);
      const directory = calls[0]?.argv.at(-1) as string;
      // A directory of the system, apart from the directory of the reports.
      expect(directory.startsWith(os.tmpdir())).toBe(true);
      expect(directory).not.toBe(fake.reportDir);
      expect(directory).toBe(directoryOf(said));
      // What the setup says as it goes: where the cell runs, what the
      // runner prints, and that the directory is removed. The two streams
      // of the runner are read as they come.
      expect(said).toHaveLength(4);
      expect(said[0]).toBe(
        `running the smallest cell once, ${SMALLEST}, into ${directory}`,
      );
      expect(said.slice(1, -1)).toEqual(
        expect.arrayContaining([
          "  Experiment 1, Cost by state size and by level: 1 of 42 cells done",
          `  ${SMALLEST}: done in 0.7 s`,
        ]),
      );
      expect(said.at(-1)).toBe(
        `the directory of the smoke, ${directory}, is removed`,
      );
      // No directory is left behind: the one the cell ran in is removed
      // once the run is over, and it was the only one made.
      expect(existsSync(directory)).toBe(false);
      expect(smokeDirectories()).toEqual(directoriesBefore);

      expect(result.rows.map((row) => row.name)).toEqual([...CHECKS, "Smoke"]);
      expect(rowOf(result, "Smoke")).toEqual({
        name: "Smoke",
        found: `${SMALLEST} ran in 0.0 s, once`,
        passes: true,
        note: "",
        toRun: "",
      });
      expect(result.table.split("\n")).toHaveLength(2 + CHECKS.length + 1);
      expect(written(result).smoke).toBe(true);
    });

    it("and the row says what failed when the cell failed", async () => {
      const fake = makeFakePackage("setup-smoke-fails");
      withMatplotlib(fake);
      const said: string[] = [];
      fake.plan({
        err: [`${SMALLEST}: failed, the source ledger answered 500`],
        exit: 1,
      });

      const result = await runTheSetup(fake, {
        smoke: true,
        err: (line) => said.push(line),
      });

      expect(result.code).toBe(2);
      const smoke = rowOf(result, "Smoke");
      expect(smoke).toMatchObject({
        name: "Smoke",
        passes: false,
        toRun: "the cell failed: what the runner printed is above",
      });
      expect(smoke.found).toBe(
        `${SMALLEST} ended with the code 1 after 0.0 s: ${SMALLEST}: failed, the source ledger answered 500`,
      );
      expect(said).toContain(
        `  ${SMALLEST}: failed, the source ledger answered 500`,
      );
      expect(existsSync(directoryOf(said))).toBe(false);
    });

    it("and the row says when a signal the command did not send ended the cell", async () => {
      const fake = makeFakePackage("setup-smoke-signal");
      withMatplotlib(fake);
      const said: string[] = [];
      fake.plan({ signal: "SIGKILL" });

      const result = await runTheSetup(fake, {
        smoke: true,
        err: (line) => said.push(line),
      });

      expect(result.code).toBe(2);
      expect(rowOf(result, "Smoke")).toMatchObject({
        name: "Smoke",
        found: `${SMALLEST} was ended by the signal SIGKILL after 0.0 s`,
        passes: false,
        toRun:
          "the runner was ended by a signal the command did not send: look at what the system did to it, then: setup --smoke",
      });
      expect(existsSync(directoryOf(said))).toBe(false);
    });

    it("and the row says when the runner could not be started", async () => {
      const fake = makeFakePackage("setup-smoke-no-runner");
      withMatplotlib(fake);
      const said: string[] = [];

      const result = await runTheSetup(fake, {
        smoke: true,
        launch: { command: path.join(fake.root, "no-such-node"), prefix: [] },
        err: (line) => said.push(line),
      });

      expect(result.code).toBe(2);
      expect(rowOf(result, "Smoke").found).toMatch(
        /^the runner could not be started: .*no-such-node could not be started/,
      );
      expect(existsSync(directoryOf(said))).toBe(false);
    });

    it("and does not run when a check the cell needs does not pass", async () => {
      const fake = makeFakePackage("setup-smoke-not-run", {
        contracts: false,
      });
      withMatplotlib(fake);
      const said: string[] = [];
      fake.plan({});

      const result = await runTheSetup(fake, {
        smoke: true,
        err: (line) => said.push(line),
      });

      expect(result.code).toBe(2);
      const smoke = rowOf(result, "Smoke");
      expect(smoke).toMatchObject({
        name: "Smoke",
        found: "not run: Contracts does not pass",
        passes: false,
      });
      expect(smoke.toRun).toBe(rowOf(result, "Contracts").toRun);
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(said).toEqual([]);
    });
  });
});
