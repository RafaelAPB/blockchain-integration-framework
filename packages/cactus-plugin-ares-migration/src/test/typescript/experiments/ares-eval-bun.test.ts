/*
 * The command of the evaluation campaign as one entry (eval.ts, and
 * eval-campaign/main.ts behind it): what each subcommand does with what it
 * was asked for, and the code it ends with. In process, the command runs
 * on a fake package with a fake PATH, a fake runner and fake renderers.
 * In processes of its own, the entry is run: under Node, as the package
 * runs its scripts of TypeScript, and under Bun, when Bun is on the PATH:
 * the usage, the refusals, an output larger than a pipe behind a slow
 * reader, and the setup on the package as it stands.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { USAGE } from "./eval-campaign/args";
import {
  CAMPAIGN_LOG_FILE,
  CAMPAIGN_STATE_FILE,
} from "./eval-campaign/campaign";
import { PS_ARGUMENTS } from "./eval-campaign/clean";
import { Environment, PACKAGE_ROOT, evalCommand } from "./eval-campaign/main";
import {
  Launch,
  Run,
  defaultPython,
  firstLineOf,
  resolveOnPath,
} from "./eval-campaign/process";
import {
  CHECKS,
  CheckRow,
  ESCROW_ARTIFACT,
  MATPLOTLIB_QUESTION,
  SETUP_FILE,
  CAMPAIGN_NODE_VERSION,
  SetupReport,
  formatSetupTable,
  shortHome,
} from "./eval-campaign/setup";
import {
  FakePackage,
  fakeRecord,
  fakeRecords,
  makeFakePackage,
} from "./eval-campaign/testing/fake-package";
import {
  makeScratchDirectory,
  removeScratchDirectories,
} from "./eval-campaign/testing/scratch";
import { CampaignCellVariables, experimentOf } from "./utils/experiments";
import { cellName, selectCells } from "./utils/eval-runner";

// The directories the tests of this file made are removed once they are
// over, whether they passed or failed.
afterAll(() => removeScratchDirectories());

/** The entry, relative to the root of the package. */
const ENTRY = path.join("scripts", "eval-bun", "eval.ts");

/**
 * The entry under Node, as the package runs its scripts of TypeScript:
 * transpiled as they are loaded.
 */
const UNDER_NODE: Launch = {
  command: process.execPath,
  prefix: ["-r", "ts-node/register/transpile-only"],
};

/** Where Bun stands on the PATH of the tests; null when it is not there. */
const BUN_AT = resolveOnPath("bun", process.env.PATH);

/** Whether Bun is on the PATH of the tests: the entry runs under Bun only when it is. */
const WITH_BUN = BUN_AT !== null;

/** The entry under Bun: by its place, as a PATH of the tests alone may hold it. */
const UNDER_BUN: Launch = { command: BUN_AT ?? "bun", prefix: [] };

/** A moment the clocks of the tests stand at. */
const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);

/** The moment the clocks name, as the log of the campaign writes it. */
const STAMP = "[2026-12-05T10:00:00.000Z] ";

/** An hour, in milliseconds. */
const HOUR = 3_600_000;

/** The three cells of the experiment on the oracle, on the simulated pair. */
const ORACLE = selectCells(experimentOf(4), {
  ledger: "fabric-fabric",
}) as readonly [
  CampaignCellVariables,
  CampaignCellVariables,
  CampaignCellVariables,
];

/** What a process ended with, as a test reads it. */
interface Answered {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** What the command wrote, in process. */
interface Written {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
}

/**
 * Makes the fake interpreter of a fake package answer that it imports
 * matplotlib.
 */
function withMatplotlib(fake: FakePackage): void {
  writeFileSync(path.join(fake.worktree, "matplotlib-version"), "3.11.2\n");
}

/** Puts a report in the directory of the reports of the fake. */
function withAReport(fake: FakePackage): void {
  mkdirSync(fake.reportDir, { recursive: true });
  writeFileSync(
    path.join(fake.reportDir, "besu-to-fabric-K1000-C1-N4-Q3.json"),
    "{}\n",
  );
}

/**
 * Puts a copy of the fake interpreter somewhere else than the environment of
 * the campaign.
 */
function anotherInterpreter(fake: FakePackage): string {
  const file = path.join(fake.worktree, "elsewhere", "bin", "python");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    readFileSync(path.join(fake.worktree, "bin", "fake-python.sh"), "utf8"),
  );
  chmodSync(file, 0o755);
  return file;
}

/**
 * The environment of a fake package, as the command takes it from its process:
 * its PATH, and its runner and its Node in the place of those of the package.
 */
function environmentOf(
  fake: FakePackage,
  now: () => number = () => T0,
): Environment {
  return {
    packageRoot: fake.root,
    pathValue: fake.pathValue,
    launch: fake.launch,
    node: fake.plainNode,
    beganAt: T0,
    now,
  };
}

/** Runs the command in process, on what it was asked for. */
async function run(
  argv: readonly string[],
  environment: Environment,
): Promise<Written> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await evalCommand(
    argv,
    {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    },
    environment,
  );
  return { code, out, err };
}

/** What the command printed on a stream, as one text. */
const textOf = (lines: readonly string[]): string => lines.join("\n");

/**
 * The lines the campaign writes on the standard error for an invocation
 * with one chunk of experiment 4 that ends with the code 0.
 */
function campaignLines(fake: FakePackage): readonly string[] {
  return [
    `${STAMP}the invocation begins with: run --experiment 4 --ledger fabric-fabric --chunk-minutes 10 --report-dir ${fake.reportDir}; no budget of time`,
    `${STAMP}chunk 1 of experiment 4: ${fake.launch.command} scripts/eval/run-experiment.ts --experiment 4 --chunk-minutes 10 --ledger fabric-fabric --report-dir ${fake.reportDir}`,
    `${STAMP}chunk 1 of experiment 4 ended with the code 0 in 0.0 s`,
    `${STAMP}the invocation ends with the code 0: every experiment asked for is settled.`,
  ];
}

/** The arguments of such an invocation, as the entry reads them. */
const askOf = (fake: FakePackage): readonly string[] => [
  "run",
  "--experiment",
  "4",
  "--ledger",
  "fabric-fabric",
  "--report-dir",
  fake.reportDir,
];

/** The sentence with which run refuses to start when its checks do not pass. */
const RUN_REFUSES =
  "The setup does not pass, and the campaign does not start: run setup for what to run before it.";

/** The names of the steps the fakes were asked to run, in their order. */
const stepsRan = (fake: FakePackage): readonly string[] =>
  fake.renderCalls().map((call) => call.split(" ")[0] as string);

/** The names of the checks in a table the command printed, in their order. */
function checksPrinted(out: readonly string[]): readonly string[] {
  const names: string[] = [];
  for (const line of out.slice(2)) {
    if (line === "") {
      break;
    }
    names.push(line.trimEnd().split(/ {2,}/)[0] as string);
  }
  return names;
}

/** What the setup wrote, read off its file. */
function setupWritten(reportDir: string): SetupReport {
  return JSON.parse(
    readFileSync(path.join(reportDir, SETUP_FILE), "utf8"),
  ) as SetupReport;
}

describe("The command, in process", () => {
  describe("says how it is called", () => {
    it("for --help, alone and after a subcommand, with the code 0", async () => {
      const environment = environmentOf(makeFakePackage("command-help"));
      // The usage is written line by line.
      const usage = USAGE.split("\n");
      for (const argv of [
        ["--help"],
        ["-h"],
        ["run", "--help"],
        ["clean", "-h"],
        ["all", "-h"],
      ]) {
        expect(await run(argv, environment)).toEqual({
          code: 0,
          out: usage,
          err: [],
        });
      }
    });

    it("for a command that is not one, and for none, with the code 2, the reason first", async () => {
      const environment = environmentOf(makeFakePackage("command-refused"));
      const unknown = await run(["no-such-command"], environment);
      expect(unknown).toEqual({
        code: 2,
        out: [],
        err: ["unknown command no-such-command", "", ...USAGE.split("\n")],
      });

      const none = await run([], environment);
      expect(none.code).toBe(2);
      expect(textOf(none.err)).toMatch(
        /^a command is required: setup, run, render, report, clean or all\n\n/,
      );

      const refused = await run(["run", "--experiment", "9"], environment);
      expect(refused.code).toBe(2);
      expect(textOf(refused.err)).toMatch(
        /^--experiment is 1, 2, 3, 4 or all, got 9\n\n/,
      );
    });
  });

  describe("setup", () => {
    it("checks, prints the table, writes setup.json, and ends with the code 0", async () => {
      const fake = makeFakePackage("command-setup");
      withMatplotlib(fake);

      const done = await run(
        ["setup", "--report-dir", fake.reportDir],
        environmentOf(fake),
      );

      expect(done.code).toBe(0);
      const file = path.join(fake.reportDir, SETUP_FILE);
      expect(done.out[0]).toMatch(
        /^Check +Found +Result +Note, or what to run$/,
      );
      expect(done.out).toHaveLength(2 + CHECKS.length + 2);
      expect(done.out.at(-2)).toBe("");
      expect(done.out.at(-1)).toBe(`The table is in ${file}.`);
      expect(done.err).toEqual([]);
      const written = setupWritten(fake.reportDir);
      expect(written.passes).toBe(true);
      expect(written.checks.map((check) => check.name)).toEqual(CHECKS);
    });

    it("ends with the code 2 when a check does not pass, and the table says what to run", async () => {
      const fake = makeFakePackage("command-setup-fails", {
        contracts: false,
      });
      withMatplotlib(fake);

      const done = await run(
        ["setup", "--report-dir", fake.reportDir],
        environmentOf(fake),
      );

      expect(done.code).toBe(2);
      expect(textOf(done.out)).toMatch(
        /^Contracts +.*AresEscrow\.json is not there +fails +.*bash scripts\/compile-contracts\.sh/m,
      );
      expect(done.out.at(-1)).toBe(
        `The table is in ${path.join(fake.reportDir, SETUP_FILE)}.`,
      );
    });

    it("returns the table, and says it could not be written, when the directory of the reports is a file", async () => {
      const fake = makeFakePackage("command-setup-no-dir");
      withMatplotlib(fake);
      const aFile = fake.write("a-file", "not a directory\n");

      const done = await run(
        ["setup", "--report-dir", aFile],
        environmentOf(fake),
      );

      expect(done.code).toBe(2);
      expect(done.err).toEqual([]);
      expect(checksPrinted(done.out)).toEqual(CHECKS);
      expect(done.out.slice(-2)).toEqual([
        "",
        `The table could not be written to ${path.join(
          aFile,
          SETUP_FILE,
        )}: ${aFile} cannot be made: a file of that name is there; give with --report-dir a directory that can be written.`,
      ]);
      expect(existsSync(path.join(aFile, SETUP_FILE))).toBe(false);
    });
  });

  describe("run", () => {
    it("checks what its chunks need alone: Node and the contracts on the simulated pair, though forge and the interpreter are not there", async () => {
      const fake = makeFakePackage("command-run-simulated", {
        tools: ["node"],
        python: false,
      });
      fake.plan({ records: fakeRecords(ORACLE, "done") });

      const done = await run(askOf(fake), environmentOf(fake));

      expect(done.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(1);
      // The checks that pass are not printed.
      expect(done.out[0]).toMatch(/^1 of 1 experiment settled/);
    });

    it("checks for forge and anvil when a cell on the local node is selected", async () => {
      const fake = makeFakePackage("command-run-node", {
        tools: ["node"],
        python: false,
      });
      fake.plan({});

      const done = await run(
        [
          "run",
          "--experiment",
          "4",
          "--only",
          "K1000-C10-N4-Q3",
          "--report-dir",
          fake.reportDir,
        ],
        environmentOf(fake),
      );

      expect(done.code).toBe(2);
      expect(checksPrinted(done.out)).toEqual(["Node", "Foundry", "Contracts"]);
      expect(done.out).toHaveLength(2 + 3 + 1);
      expect(done.err).toEqual([RUN_REFUSES]);
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(existsSync(path.join(fake.reportDir, CAMPAIGN_LOG_FILE))).toBe(
        false,
      );
    });

    it("does not start when the contracts are missing: the code 2, the table, and no chunk", async () => {
      const fake = makeFakePackage("command-run-refused", {
        contracts: false,
      });
      withMatplotlib(fake);
      fake.plan({});

      const done = await run(askOf(fake), environmentOf(fake));

      expect(done.code).toBe(2);
      expect(done.out[0]).toMatch(
        /^Check +Found +Result +Note, or what to run$/,
      );
      expect(checksPrinted(done.out)).toEqual(["Node", "Contracts"]);
      expect(done.out).toHaveLength(2 + 2 + 1);
      expect(done.err).toEqual([RUN_REFUSES]);
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(existsSync(path.join(fake.reportDir, CAMPAIGN_LOG_FILE))).toBe(
        false,
      );
    });

    it("runs the campaign, writes where it stands, why it stopped and where its log is, and ends with the code 0", async () => {
      const fake = makeFakePackage("command-run");
      withMatplotlib(fake);
      fake.plan({ records: fakeRecords(ORACLE, "done") });

      const done = await run(askOf(fake), environmentOf(fake));

      expect(done.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(1);
      expect(fake.runnerCalls()[0]?.argv).toEqual([
        "--experiment",
        "4",
        "--chunk-minutes",
        "10",
        "--ledger",
        "fabric-fabric",
        "--report-dir",
        fake.reportDir,
      ]);
      const text = textOf(done.out);
      expect(text).toMatch(
        /^1 of 1 experiment settled; 3 of 3 cells done, 0 failed, 0 remaining; 1 chunk in this invocation, /,
      );
      expect(text).toContain("Stopped: every experiment asked for is settled.");
      // The log and the state are announced: they are there.
      expect(done.out.slice(-2)).toEqual([
        `The log is in ${path.join(fake.reportDir, CAMPAIGN_LOG_FILE)}.`,
        `The state of the campaign is in ${path.join(
          fake.reportDir,
          CAMPAIGN_STATE_FILE,
        )}.`,
      ]);
      // The progress of the campaign is on the standard error, and nowhere
      // else: the line of the start, the command of the chunk and how it
      // ended, and the line of the end, stamped.
      expect(done.err).toEqual(campaignLines(fake));
      // The checks that passed are not printed, and nothing of the setup
      // is written: the campaign writes its own state.
      expect(done.out[0]).toMatch(/^1 of 1 experiment settled/);
      expect(existsSync(path.join(fake.reportDir, SETUP_FILE))).toBe(false);
    });

    it("announces no log when the campaign was refused before it wrote one", async () => {
      const fake = makeFakePackage("command-run-no-log");
      withMatplotlib(fake);
      fake.plan({});

      const done = await run(
        ["run", "--experiment", "4", "--only", "zzz-no-such-cell"],
        environmentOf(fake),
      );

      expect(done.code).toBe(2);
      expect(done.out).toEqual([]);
      expect(done.err).toEqual([
        "no cell of experiment 4 is selected by --only zzz-no-such-cell",
      ]);
      expect(existsSync(path.join(fake.reportDir, CAMPAIGN_LOG_FILE))).toBe(
        false,
      );
      expect(existsSync(path.join(fake.reportDir, CAMPAIGN_STATE_FILE))).toBe(
        false,
      );
    });

    it("ends with the code 1 when a cell is still failed after it was tried once more, and says which", async () => {
      const fake = makeFakePackage("command-run-failed");
      const [first, second, third] = ORACLE;
      fake.plan(
        {
          records: [
            fakeRecord(first, "done"),
            fakeRecord(second, "failed", "boom"),
            fakeRecord(third, "failed", "bang"),
          ],
          exit: 1,
        },
        {
          records: [
            fakeRecord(second, "done"),
            fakeRecord(third, "failed", "bang again"),
          ],
          exit: 1,
        },
        // Never taken: the cell was tried once more already.
        { records: fakeRecords(ORACLE, "done") },
      );

      const done = await run(askOf(fake), environmentOf(fake));

      expect(done.code).toBe(1);
      expect(textOf(done.out)).toContain(
        `Stopped: 1 cell is still failed after it was tried once more: ${cellName(third)}: bang again.`,
      );
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(existsSync(path.join(fake.reportDir, SETUP_FILE))).toBe(false);
    });

    it("ends with the code 0 when the cell that failed passed as it was tried once more", async () => {
      const fake = makeFakePackage("command-run-retried");
      const [first, second, third] = ORACLE;
      fake.plan(
        {
          records: [
            fakeRecord(first, "done"),
            fakeRecord(second, "failed", "boom"),
          ],
          exit: 1,
        },
        { records: fakeRecords([first, second, third], "done") },
      );

      const done = await run(askOf(fake), environmentOf(fake));

      expect(done.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(textOf(done.out)).toContain(
        "Stopped: every experiment asked for is settled.",
      );
    });

    it("ends with the code 2 when the runner ended a chunk with a code that is not its own, and keeps the code in the sentence", async () => {
      const fake = makeFakePackage("command-run-strange-code");
      fake.plan({ exit: 134 });

      const done = await run(askOf(fake), environmentOf(fake));

      expect(done.code).toBe(2);
      expect(textOf(done.out)).toContain(
        "Stopped: the runner ended chunk 1 of experiment 4 with the code 134, which is not one of its codes; the campaign stops.",
      );
    });

    it("ends with the code 2 when a chunk changed nothing, and says to give a larger chunk", async () => {
      const fake = makeFakePackage("command-run-no-progress");
      fake.plan({ records: fakeRecords(ORACLE.slice(0, 1), "done") }, {});

      const done = await run(askOf(fake), environmentOf(fake));

      expect(done.code).toBe(2);
      expect(textOf(done.out)).toContain(
        "Stopped: chunk 2 of experiment 4 ended with the code 0 and changed nothing. The campaign stops, as the chunk would end so again: give a larger --chunk-minutes.",
      );
    });

    it("ends with the code 2 when a state of the runner cannot be read, and says which", async () => {
      const fake = makeFakePackage("command-run-damaged");
      mkdirSync(fake.reportDir, { recursive: true });
      writeFileSync(
        path.join(fake.reportDir, "experiment-4-state.json"),
        "{}\n",
      );
      fake.plan({});

      const done = await run(askOf(fake), environmentOf(fake));

      expect(done.code).toBe(2);
      expect(done.err.at(-1)).toMatch(
        /experiment-4-state\.json is not a state of experiment 4 that this runner reads/,
      );
      expect(fake.runnerCalls()).toHaveLength(0);
    });

    it("ends with the code 2 when the directory of the reports cannot be made, and says which and what to give", async () => {
      const fake = makeFakePackage("command-run-no-dir");
      fake.plan({});
      const aFile = fake.write("a-file", "not a directory\n");

      const done = await run(
        [
          "run",
          "--experiment",
          "4",
          "--ledger",
          "fabric-fabric",
          "--report-dir",
          aFile,
        ],
        environmentOf(fake),
      );

      expect(done.code).toBe(2);
      expect(done.out).toEqual([]);
      expect(done.err).toEqual([
        `the directory of the reports, ${aFile}, cannot be made: a file of that name is there. Give with --report-dir a directory that can be written`,
      ]);
      expect(fake.runnerCalls()).toHaveLength(0);
    });
  });

  describe("render", () => {
    it("runs the steps, lists what they wrote, and ends with the code 0", async () => {
      const fake = makeFakePackage("command-render");
      withAReport(fake);
      withMatplotlib(fake);
      const outDir = path.join(fake.worktree, "the-paper");

      const done = await run(
        ["render", "--report-dir", fake.reportDir, "--out-dir", outDir],
        environmentOf(fake),
      );

      expect(done.code).toBe(0);
      expect(stepsRan(fake)).toEqual([
        "post-process",
        "extrapolation",
        "figures",
        "tables",
      ]);
      const text = textOf(done.out);
      expect(text).toContain(
        `The tables are in ${path.join(fake.reportDir, "csv")}.`,
      );
      expect(text).toContain("The steps wrote:");
      expect(text).toContain(path.join(outDir, "figures", "frame-cost.pdf"));
      expect(text).toContain(path.join(outDir, "tables", "cells.tex"));
    });

    it("checks Node, the interpreter and matplotlib; the interpreter and matplotlib alone when the post-processing is skipped", async () => {
      const fake = makeFakePackage("command-render-checks", { tools: [] });
      withAReport(fake);
      withMatplotlib(fake);

      const withNode = await run(
        ["render", "--report-dir", fake.reportDir],
        environmentOf(fake),
      );

      expect(withNode.code).toBe(2);
      expect(checksPrinted(withNode.out)).toEqual([
        "Node",
        "Python",
        "matplotlib",
      ]);
      expect(withNode.err).toEqual([
        "The setup does not pass, and nothing is rendered: run setup for what to run before it.",
      ]);
      expect(fake.renderCalls()).toEqual([]);

      const skipped = await run(
        ["render", "--report-dir", fake.reportDir, "--skip-post-process"],
        environmentOf(fake),
      );

      expect(skipped.code).toBe(0);
      expect(stepsRan(fake)).toEqual(["extrapolation", "figures", "tables"]);
    });

    it("runs the steps with the interpreter --python names", async () => {
      const fake = makeFakePackage("command-render-python", {
        python: false,
      });
      withAReport(fake);
      withMatplotlib(fake);
      const elsewhere = anotherInterpreter(fake);

      const ofTheCampaign = await run(
        ["render", "--report-dir", fake.reportDir, "--skip-post-process"],
        environmentOf(fake),
      );
      expect(ofTheCampaign.code).toBe(2);
      expect(checksPrinted(ofTheCampaign.out)).toEqual([
        "Python",
        "matplotlib",
      ]);

      const named = await run(
        [
          "render",
          "--report-dir",
          fake.reportDir,
          "--skip-post-process",
          "--python",
          elsewhere,
        ],
        environmentOf(fake),
      );

      expect(named.code).toBe(0);
      expect(stepsRan(fake)).toEqual(["extrapolation", "figures", "tables"]);
    });

    it("ends with the code 2 for a directory that holds nothing to render", async () => {
      const fake = makeFakePackage("command-render-nothing");
      withMatplotlib(fake);

      const done = await run(
        ["render", "--report-dir", fake.reportDir],
        environmentOf(fake),
      );

      expect(done.code).toBe(2);
      expect(textOf(done.err)).toMatch(
        /holds no report and no table: there is nothing to render/,
      );
      expect(fake.renderCalls()).toEqual([]);
    });

    it("ends with the code 2, and with no error of the system, when the directory of the reports is a file", async () => {
      const fake = makeFakePackage("command-render-file");
      withMatplotlib(fake);
      const aFile = fake.write("a-file", "not a directory\n");

      const done = await run(
        ["render", "--report-dir", aFile, "--skip-post-process"],
        environmentOf(fake),
      );

      expect(done.code).toBe(2);
      expect(done.out).toEqual([]);
      expect(done.err).toEqual([
        `the directory of the reports, ${aFile}, holds no report and no table: there is nothing to render. Run the campaign first: bun run scripts/eval-bun/eval.ts run --report-dir ${aFile}`,
      ]);
    });
  });

  describe("all", () => {
    const askAllOf = (fake: FakePackage): readonly string[] => [
      "all",
      "--experiment",
      "4",
      "--ledger",
      "fabric-fabric",
      "--report-dir",
      fake.reportDir,
    ];

    it("is setup, then run, then render, each on the standard output in its turn", async () => {
      const fake = makeFakePackage("command-all");
      withMatplotlib(fake);
      // A cell of the campaign measured writes a report: the fake runner
      // writes the state alone, so the report is put there for it.
      withAReport(fake);
      fake.plan({ records: fakeRecords(ORACLE, "done") });

      const done = await run(askAllOf(fake), environmentOf(fake));

      expect(done.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(1);
      expect(stepsRan(fake)).toEqual([
        "post-process",
        "extrapolation",
        "figures",
        "tables",
      ]);
      // Where each part begins on the standard output, in their order.
      const text = textOf(done.out);
      const at = [
        text.indexOf("Check "),
        text.indexOf(
          `The table is in ${path.join(fake.reportDir, SETUP_FILE)}.`,
        ),
        text.indexOf("1 of 1 experiment settled"),
        text.indexOf("Stopped: every experiment asked for is settled."),
        text.indexOf(`The tables are in ${path.join(fake.reportDir, "csv")}.`),
        text.indexOf("The steps wrote:"),
      ];
      expect(at.every((place) => place >= 0)).toBe(true);
      expect(at).toEqual([...at].sort((left, right) => left - right));
      // On the standard error: the progress of the campaign, then what the
      // renderers of the fake note there.
      expect(done.err).toEqual([
        ...campaignLines(fake),
        "extrapolation: a note on the standard error",
        "figures: a note on the standard error",
        "tables: a note on the standard error",
      ]);
      expect(setupWritten(fake.reportDir).passes).toBe(true);
    });

    it("renders nothing, and ends with the code 1, when a cell is still failed", async () => {
      const fake = makeFakePackage("command-all-failed");
      withMatplotlib(fake);
      const [first, second, third] = ORACLE;
      fake.plan(
        {
          records: [
            fakeRecord(first, "done"),
            fakeRecord(second, "failed", "boom"),
            fakeRecord(third, "failed", "bang"),
          ],
          exit: 1,
        },
        {
          records: [
            fakeRecord(second, "done"),
            fakeRecord(third, "failed", "bang again"),
          ],
          exit: 1,
        },
      );

      const done = await run(askAllOf(fake), environmentOf(fake));

      expect(done.code).toBe(1);
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(fake.renderCalls()).toEqual([]);
      expect(textOf(done.out)).toContain(
        `Stopped: 1 cell is still failed after it was tried once more: ${cellName(third)}: bang again.`,
      );
      expect(textOf(done.out)).not.toContain("The steps wrote:");
    });

    it("renders once the cell that failed passed as it was tried once more, and ends with the code 0", async () => {
      const fake = makeFakePackage("command-all-retried");
      withMatplotlib(fake);
      withAReport(fake);
      const [first, second, third] = ORACLE;
      fake.plan(
        {
          records: [
            fakeRecord(first, "done"),
            fakeRecord(second, "failed", "boom"),
          ],
          exit: 1,
        },
        { records: fakeRecords([first, second, third], "done") },
      );

      const done = await run(askAllOf(fake), environmentOf(fake));

      expect(done.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(stepsRan(fake)).toEqual([
        "post-process",
        "extrapolation",
        "figures",
        "tables",
      ]);
    });

    it("renders nothing, and ends with the code 4, when the budget is spent", async () => {
      const fake = makeFakePackage("command-all-budget");
      withMatplotlib(fake);
      let now = T0;
      const [first, second, third] = ORACLE;
      fake.plan(
        { records: fakeRecords([first], "done") },
        { records: fakeRecords([second, third], "done") },
      );
      const out: string[] = [];
      // An hour passes while the first chunk runs.
      const code = await evalCommand(
        [...askAllOf(fake), "--max-hours", "1"],
        {
          out: (line) => out.push(line),
          err: (line) => {
            if (line.includes("ended with the code 0")) {
              now = T0 + HOUR;
            }
          },
        },
        environmentOf(fake, () => now),
      );

      expect(code).toBe(4);
      expect(fake.runnerCalls()).toHaveLength(1);
      expect(fake.renderCalls()).toEqual([]);
      expect(textOf(out)).toContain(
        "Stopped: 2 cells remain and the budget of 1 h is spent; run the command again and it takes up where it stopped.",
      );
    });

    it("runs neither the campaign nor the renderers when the setup does not pass, and ends with the code 2", async () => {
      const fake = makeFakePackage("command-all-refused", {
        contracts: false,
      });
      withMatplotlib(fake);
      fake.plan({});

      const done = await run(
        ["all", "--report-dir", fake.reportDir],
        environmentOf(fake),
      );

      expect(done.code).toBe(2);
      expect(checksPrinted(done.out)).toEqual(CHECKS);
      expect(done.out.at(-1)).toBe(
        `The table is in ${path.join(fake.reportDir, SETUP_FILE)}.`,
      );
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(fake.renderCalls()).toEqual([]);
    });

    it("asks the interpreter --python names, of the setup and of the renderers", async () => {
      const fake = makeFakePackage("command-all-python");
      const elsewhere = anotherInterpreter(fake);
      withMatplotlib(fake);
      withAReport(fake);
      fake.plan({ records: fakeRecords(ORACLE, "done") });

      const done = await run(
        [...askAllOf(fake), "--python", elsewhere],
        environmentOf(fake),
      );

      expect(done.code).toBe(0);
      expect(setupWritten(fake.reportDir).python).toBe(elsewhere);
      expect(textOf(done.out)).toContain(`Python 3.14.6, at ${elsewhere}`);
      expect(stepsRan(fake)).toEqual([
        "post-process",
        "extrapolation",
        "figures",
        "tables",
      ]);
    });
  });

  describe("clean", () => {
    /**
     * What a clean is given: two places under a directory made for them,
     * a directory of states under each that stopped changing an hour
     * before the moment of the tests, and a listing of the processes that
     * says that no anvil runs. Those of the system are never read.
     */
    function given(label: string): {
      readonly environment: Environment;
      readonly directories: readonly string[];
    } {
      const root = makeScratchDirectory(`command-clean-${label}`);
      const byDefault = path.join(root, "by-default");
      const temporary = path.join(root, "temporary");
      mkdirSync(byDefault);
      mkdirSync(temporary);
      const directories = [
        path.join(byDefault, "anvil-state-07-12-2026-11-99zzzzzz"),
        path.join(temporary, "ares-anvil-abc123"),
      ];
      for (const directory of directories) {
        mkdirSync(directory);
        writeFileSync(path.join(directory, "1x0.json"), "s");
        utimesSync(directory, T0 / 1000 - HOUR / 1000, T0 / 1000 - HOUR / 1000);
      }
      const processes: Run = (command, args) => {
        expect([command, ...args]).toEqual(["ps", ...PS_ARGUMENTS]);
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
        };
      };
      return {
        environment: {
          packageRoot: root,
          pathValue: undefined,
          cachePlaces: { "by-default": byDefault, package: temporary },
          processes,
          beganAt: T0,
          now: () => T0,
        },
        directories,
      };
    }

    it("lists what the two places hold, removes nothing, and ends with the code 0", async () => {
      const { environment, directories } = given("list");

      const done = await run(["clean"], environment);

      expect(done.code).toBe(0);
      expect(done.err).toEqual([]);
      expect(done.out[0]).toBe(
        "The caches of states that anvil kept on the disk, read under:",
      );
      expect(done.out.at(-1)).toBe("Nothing is removed without --apply.");
      for (const directory of directories) {
        expect(done.out.join("\n")).toContain(path.basename(directory));
        expect(existsSync(directory)).toBe(true);
      }
    });

    it("with --apply, removes what no anvil holds, and ends with the code 0", async () => {
      const { environment, directories } = given("apply");

      const done = await run(["clean", "--apply"], environment);

      expect(done.code).toBe(0);
      expect(done.err).toEqual([]);
      expect(done.out).toContain("Removed 2 directories (2 B):");
      for (const directory of directories) {
        expect(existsSync(directory)).toBe(false);
      }
    });

    it("takes no option but --apply, and no directory of the reports", async () => {
      const { environment } = given("no-reports");
      const refused = await run(
        ["clean", "--report-dir", "/tmp/reports"],
        environment,
      );
      expect(refused.code).toBe(2);
      expect(refused.out).toEqual([]);
      expect(textOf(refused.err)).toMatch(
        /^--report-dir is an option of setup, run, render, report and all, not of clean\n\n/,
      );
    });
  });

  describe("takes the package and the PATH of its process", () => {
    it("the root of the package is the one the entry stands in", () => {
      expect(PACKAGE_ROOT).toBe(path.resolve(__dirname, "../../../.."));
      expect(
        existsSync(
          path.join(PACKAGE_ROOT, "scripts", "eval", "run-experiment.ts"),
        ),
      ).toBe(true);
      expect(existsSync(path.join(PACKAGE_ROOT, ENTRY))).toBe(true);
    });
  });
});

// ---- The entry, in processes of its own -------------------------------------

/** How many characters the version of the fake forge holds: more than a pipe can. */
const BIG = 1_000_000;

/** A script of a shell, runnable, that runs the lines given. */
function shellTool(file: string, ...lines: string[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${lines.join("\n")}\n`);
  chmodSync(file, 0o755);
}

/**
 * A PATH for the entry, in a directory of the tests: a forge whose version
 * is a line larger than a pipe, a node and an anvil that answer, and an
 * interpreter of Python that answers what the setup asks. Nothing else is
 * on it.
 */
function toolsOfThePipe(directory: string): {
  readonly bin: string;
  readonly python: string;
} {
  const bin = path.join(directory, "bin");
  shellTool(path.join(bin, "forge"), `echo '${"x".repeat(BIG)}'`);
  shellTool(path.join(bin, "anvil"), "echo 'anvil Version: 1.9.0-Homebrew'");
  shellTool(path.join(bin, "node"), "echo 'v24.22.1'");
  const python = path.join(directory, "python");
  shellTool(
    python,
    'case "$1" in',
    '  --version) echo "Python 3.14.6" ;;',
    '  -c) echo "3.11.2" ;;',
    "esac",
  );
  return { bin, python };
}

/**
 * Runs the entry in a process of its own, behind a slow reader: nothing of
 * its output is read for a moment, then everything is. Hands back what it
 * wrote, its code, and whether it was still running when the reading began.
 */
async function behindASlowReader(
  launch: Launch,
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly wasStillRunning: boolean;
}> {
  const child = spawn(launch.command, [...launch.prefix, ENTRY, ...argv], {
    cwd: PACKAGE_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once("close", (code) => resolve(code));
    child.once("error", reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const wasStillRunning = child.exitCode === null && child.signalCode === null;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  return { code: await ended, stdout, stderr, wasStillRunning };
}

/**
 * The test of the output larger than the pipe: the entry writes a table
 * larger than a pipe holds, and ends with its code; a reader that reads
 * late gets all of it.
 */
async function outputLargerThanThePipe(launch: Launch): Promise<void> {
  const directory = makeScratchDirectory("command-pipe");
  const tools = toolsOfThePipe(directory);
  const reportDir = path.join(directory, "reports");

  const done = await behindASlowReader(
    launch,
    ["setup", "--report-dir", reportDir, "--python", tools.python],
    { ...process.env, PATH: tools.bin },
  );

  // The process still had more to write than a pipe holds when the reading
  // began.
  expect(done.wasStillRunning).toBe(true);
  const written = setupWritten(reportDir);
  expect(written.checks.map((check) => check.name)).toEqual(CHECKS);
  expect(written.checks[1]?.found.startsWith("x")).toBe(true);
  // Everything was written, to the last line.
  expect(done.stdout).toContain("x".repeat(BIG));
  expect(done.stdout.length).toBeGreaterThan(BIG);
  expect(
    done.stdout.endsWith(
      `The table is in ${path.join(reportDir, SETUP_FILE)}.\n`,
    ),
  ).toBe(true);
  expect(done.code).toBe(written.passes ? 0 : 2);
  expect(done.stderr).toBe("");
}

describe("The entry, under Node, as the package runs its scripts", () => {
  /** Runs the entry with Node, from the package. */
  const runNode = (argv: readonly string[]): Answered =>
    spawnSync(UNDER_NODE.command, [...UNDER_NODE.prefix, ENTRY, ...argv], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
    });

  it("prints the usage and ends with the code 0 for --help", () => {
    const done = runNode(["--help"]);
    expect([done.status, done.stderr]).toEqual([0, ""]);
    expect(done.stdout).toBe(`${USAGE}\n`);
  });

  it("says the reason first, then the usage, and ends with the code 2, for a command that is not one", () => {
    const done = runNode(["no-such-command"]);
    expect(done.status).toBe(2);
    expect(done.stdout).toBe("");
    expect(done.stderr).toBe(`unknown command no-such-command\n\n${USAGE}\n`);
  });

  it("flushes an output larger than the pipe before it ends, to a reader that reads late", async () => {
    await outputLargerThanThePipe(UNDER_NODE);
  }, 60_000);
});

const describeUnderBun = WITH_BUN ? describe : describe.skip;

describeUnderBun(
  `The entry, under Bun${WITH_BUN ? "" : " (skipped: bun is not on the PATH)"}`,
  () => {
    /** Runs the entry with Bun, from the package. */
    const runBun = (argv: readonly string[]): Answered =>
      spawnSync(UNDER_BUN.command, [ENTRY, ...argv], {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
      });

    it("prints the usage and ends with the code 0 for --help", () => {
      const done = runBun(["--help"]);
      expect([done.status, done.stderr]).toEqual([0, ""]);
      expect(done.stdout).toBe(`${USAGE}\n`);
    });

    it("says the reason first, then the usage, and ends with the code 2, for a command that is not one", () => {
      const done = runBun(["no-such-command"]);
      expect(done.status).toBe(2);
      expect(done.stdout).toBe("");
      expect(done.stderr).toBe(`unknown command no-such-command\n\n${USAGE}\n`);
    });

    it("refuses a value that is not of its kind, and an option of another subcommand", () => {
      const badValue = runBun(["run", "--experiment", "9"]);
      expect(badValue.status).toBe(2);
      expect(badValue.stderr).toMatch(
        /^--experiment is 1, 2, 3, 4 or all, got 9\n\n/,
      );

      const elsewhere = runBun(["render", "--install"]);
      expect(elsewhere.status).toBe(2);
      expect(elsewhere.stderr).toMatch(
        /^--install is an option of setup and all, not of render\n\n/,
      );
    });

    it("flushes an output larger than the pipe before it ends, to a reader that reads late", async () => {
      await outputLargerThanThePipe(UNDER_BUN);
    }, 60_000);

    it("checks the package as it stands with setup: each row is what this machine holds, and the code follows the rows", () => {
      const directory = makeScratchDirectory("command-bun-setup");
      // The entry makes the directory of the reports under the directory
      // of the tests.
      const reportDir = path.join(directory, "reports", "eval");
      const done = runBun(["setup", "--report-dir", reportDir]);

      const file = path.join(reportDir, SETUP_FILE);
      expect(existsSync(file)).toBe(true);
      const written = setupWritten(reportDir);
      expect(written).toMatchObject({
        schemaVersion: 1,
        packageRoot: PACKAGE_ROOT,
        reportDir,
        python: defaultPython(PACKAGE_ROOT),
        install: false,
        smoke: false,
      });
      expect(written.checks.map((check) => check.name)).toEqual(CHECKS);
      const rowOf = (name: string): CheckRow => {
        const row = written.checks.find((check) => check.name === name);
        if (row === undefined) {
          throw new Error(`setup.json holds no row named ${name}`);
        }
        return row;
      };

      // What this machine holds, asked as the setup asks it.
      const asks = (command: string, args: readonly string[]): Answered =>
        spawnSync(command, [...args], {
          encoding: "utf8",
          timeout: 20_000,
        });
      const lineOf = (done: Answered): string | null => {
        if (done.status !== 0) {
          return null;
        }
        const line = firstLineOf(`${done.stdout}\n${done.stderr}`);
        return line === "" ? null : line;
      };

      // Node.
      const nodeVersion = /^v(\d+\.\d+\.\d+)/.exec(
        lineOf(asks("node", ["--version"])) ?? "",
      )?.[1];
      expect(rowOf("Node")).toEqual({
        name: "Node",
        found:
          nodeVersion === undefined
            ? expect.stringMatching(
                /^(node is not on the PATH|.* answers nothing to --version)$/,
              )
            : `${nodeVersion}, at ${shortHome(
                resolveOnPath("node", process.env.PATH) ?? "node",
              )}`,
        passes: nodeVersion !== undefined,
        note:
          nodeVersion === undefined || nodeVersion === CAMPAIGN_NODE_VERSION
            ? ""
            : `the campaign is pinned to Node ${CAMPAIGN_NODE_VERSION}; with nvm: nvm use ${CAMPAIGN_NODE_VERSION}`,
        toRun: nodeVersion === undefined ? expect.stringContaining("Node") : "",
      });

      // Foundry.
      const forge = lineOf(asks("forge", ["--version"]));
      const anvil = lineOf(asks("anvil", ["--version"]));
      const foundry = rowOf("Foundry");
      if (forge !== null && anvil !== null) {
        expect(foundry).toMatchObject({
          found: `${forge}; ${anvil}`,
          passes: true,
          note: "",
          toRun: "",
        });
      } else {
        expect(foundry.passes).toBe(false);
        expect(foundry.toRun).toContain("Foundry");
      }

      // The contracts: the artifact of the escrow, read here.
      let entries: number | null = null;
      try {
        const artifact = JSON.parse(
          readFileSync(path.join(PACKAGE_ROOT, ESCROW_ARTIFACT), "utf8"),
        ) as { abi?: unknown; bytecode?: { object?: unknown } };
        if (
          Array.isArray(artifact.abi) &&
          artifact.abi.length > 0 &&
          typeof artifact.bytecode?.object === "string" &&
          artifact.bytecode.object !== ""
        ) {
          entries = artifact.abi.length;
        }
      } catch {
        entries = null;
      }
      const contracts = rowOf("Contracts");
      expect(contracts.passes).toBe(entries !== null);
      expect(contracts.found).toBe(
        entries === null
          ? expect.stringContaining(ESCROW_ARTIFACT)
          : `${ESCROW_ARTIFACT}: ${String(entries)} ${entries === 1 ? "entry" : "entries"} of the ABI, and the bytecode`,
      );

      // The interpreter and its matplotlib.
      const python = defaultPython(PACKAGE_ROOT);
      let pythonIsThere = false;
      try {
        statSync(python);
        accessSync(python, constants.X_OK);
        pythonIsThere = true;
      } catch {
        pythonIsThere = false;
      }
      const pythonVersion = /^(Python \S+)/.exec(
        (pythonIsThere ? lineOf(asks(python, ["--version"])) : null) ?? "",
      )?.[1];
      const pythonRow = rowOf("Python");
      expect(pythonRow.passes).toBe(pythonVersion !== undefined);
      if (!pythonIsThere) {
        expect(pythonRow.found).toBe(`${shortHome(python)} is not there`);
      } else if (pythonVersion !== undefined) {
        expect(pythonRow.found).toBe(
          `${pythonVersion}, at ${shortHome(python)}`,
        );
      }
      const imported =
        pythonIsThere && pythonVersion !== undefined
          ? asks(python, ["-c", MATPLOTLIB_QUESTION])
          : null;
      const importedVersion =
        imported !== null && imported.status === 0
          ? /^\d+\.\d+(\.\d+)?/.exec(firstLineOf(imported.stdout))?.[0]
          : undefined;
      const matplotlib = rowOf("matplotlib");
      expect(matplotlib.passes).toBe(importedVersion !== undefined);
      if (importedVersion !== undefined) {
        expect(matplotlib.found).toBe(
          `${importedVersion}, by ${shortHome(python)}`,
        );
      } else if (!pythonIsThere) {
        expect(matplotlib.found).toBe(
          "not asked: the interpreter is not there",
        );
      }

      // The reports.
      expect(rowOf("Reports")).toEqual({
        name: "Reports",
        found: reportDir,
        passes: true,
        note: "",
        toRun: "",
      });

      // The code follows the rows, and the table is the rows.
      const every = written.checks.every((check) => check.passes);
      expect(written.passes).toBe(every);
      expect(done.status).toBe(every ? 0 : 2);
      expect(done.stderr).toBe("");
      expect(done.stdout).toBe(
        `${formatSetupTable(written.checks)}\n\nThe table is in ${file}.\n`,
      );
    }, 60_000);
  },
);
