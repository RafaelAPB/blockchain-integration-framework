/*
 * The reading of the arguments of the command
 * (src/test/typescript/experiments/eval-campaign/args.ts): every option of
 * every
 * subcommand, what is left out, the refusals, and the request for help.
 * Each refusal is one sentence and then the usage; the command ends with
 * the code 2 on it. The usage is read too: what each option does, what
 * the command starts, and how it ends.
 */

import { EVAL_LEDGERS, EXPERIMENTS } from "./utils/experiments";
import * as args from "./eval-campaign/args";

/** The message of the refusal of arguments, whole: the reason, then the usage. */
function refusalOf(argv: readonly string[]): string {
  try {
    args.parseArguments(argv);
  } catch (error) {
    expect((error as Error).name).toBe("UsageError");
    return (error as Error).message;
  }
  throw new Error(`the arguments were not refused: ${JSON.stringify(argv)}`);
}

/** The reason of a refusal, once the message is seen to be the reason and the usage. */
function reasonOf(argv: readonly string[]): string {
  const message = refusalOf(argv);
  expect(message.endsWith(`\n\n${args.USAGE}`)).toBe(true);
  return message.slice(0, message.length - args.USAGE.length - 2);
}

/** An option given to a subcommand that does not take it: the subcommand, the words, and the subcommands that do take it. */
const OPTION_OF_ANOTHER_SUBCOMMAND: readonly (readonly [
  string,
  readonly string[],
  string,
])[] = [
  ["setup", ["--experiment", "1"], "run, report and all"],
  ["setup", ["--ledger", "node"], "run, report and all"],
  ["setup", ["--chunk-minutes", "5"], "run and all"],
  ["setup", ["--max-hours", "5"], "run and all"],
  ["setup", ["--only", "digest"], "run, report and all"],
  ["setup", ["--out-dir", "/tmp/paper"], "render and all"],
  ["setup", ["--skip-post-process"], "render and all"],
  ["render", ["--install"], "setup and all"],
  ["render", ["--smoke"], "setup and all"],
  ["render", ["--experiment", "1"], "run, report and all"],
  ["render", ["--ledger", "node"], "run, report and all"],
  ["render", ["--chunk-minutes", "5"], "run and all"],
  ["render", ["--max-hours", "5"], "run and all"],
  ["render", ["--only", "digest"], "run, report and all"],
  ["run", ["--install"], "setup and all"],
  ["run", ["--smoke"], "setup and all"],
  ["run", ["--python", "/usr/bin/python3"], "setup, render and all"],
  ["run", ["--out-dir", "/tmp/paper"], "render and all"],
  ["setup", ["--remeasure", "digest"], "run and all"],
  ["setup", ["--max-load", "4"], "run and all"],
  ["report", ["--remeasure", "digest"], "run and all"],
  ["report", ["--max-load", "4"], "run and all"],
  ["report", ["--chunk-minutes", "5"], "run and all"],
  ["run", ["--skip-post-process"], "render and all"],
  ["setup", ["--apply"], "clean"],
  ["run", ["--apply"], "clean"],
  ["render", ["--apply"], "clean"],
  ["report", ["--apply"], "clean"],
  ["all", ["--apply"], "clean"],
  [
    "clean",
    ["--report-dir", "/tmp/reports"],
    "setup, run, render, report and all",
  ],
  ["clean", ["--install"], "setup and all"],
  ["clean", ["--experiment", "1"], "run, report and all"],
  ["clean", ["--out-dir", "/tmp/paper"], "render and all"],
];

describe("The arguments of the command", () => {
  describe("are read for each subcommand", () => {
    it("setup, with every option, and with none", () => {
      expect(
        args.parseArguments([
          "setup",
          "--report-dir",
          "/tmp/reports",
          "--install",
          "--smoke",
          "--python",
          "/usr/bin/python3",
        ]),
      ).toEqual({
        help: false,
        command: "setup",
        reportDir: "/tmp/reports",
        install: true,
        smoke: true,
        python: "/usr/bin/python3",
      });
      expect(args.parseArguments(["setup"])).toEqual({
        help: false,
        command: "setup",
        reportDir: undefined,
        install: false,
        smoke: false,
        python: undefined,
      });
    });

    it("run, with every option, and with none", () => {
      expect(
        args.parseArguments([
          "run",
          "--experiment",
          "3",
          "--ledger",
          "node",
          "--chunk-minutes",
          "30",
          "--max-hours",
          "2.5",
          "--only",
          "digest",
          "--report-dir",
          "/tmp/reports",
        ]),
      ).toEqual({
        help: false,
        command: "run",
        reportDir: "/tmp/reports",
        experiment: 3,
        ledger: "node",
        chunkMinutes: 30,
        maxHours: 2.5,
        only: "digest",
        remeasure: undefined,
        maxLoad: undefined,
        runs: undefined,
      });
      expect(args.parseArguments(["run"])).toEqual({
        help: false,
        command: "run",
        reportDir: undefined,
        experiment: undefined,
        ledger: undefined,
        chunkMinutes: undefined,
        maxHours: undefined,
        only: undefined,
        remeasure: undefined,
        maxLoad: undefined,
        runs: undefined,
      });

      // report takes the selection, and nothing that starts a chunk.
      expect(
        args.parseArguments([
          "report",
          "--experiment",
          "all",
          "--ledger",
          "node",
          "--only",
          "digest",
          "--runs",
          "3",
          "--report-dir",
          "/tmp/reports",
        ]),
      ).toEqual({
        help: false,
        command: "report",
        reportDir: "/tmp/reports",
        experiment: "all",
        ledger: "node",
        only: "digest",
        runs: 3,
      });
    });

    it("render, with every option, and with none", () => {
      expect(
        args.parseArguments([
          "render",
          "--report-dir",
          "/tmp/reports",
          "--out-dir",
          "/tmp/paper",
          "--skip-post-process",
          "--python",
          "/usr/bin/python3",
        ]),
      ).toEqual({
        help: false,
        command: "render",
        reportDir: "/tmp/reports",
        outDir: "/tmp/paper",
        skipPostProcess: true,
        python: "/usr/bin/python3",
      });
      expect(args.parseArguments(["render"])).toEqual({
        help: false,
        command: "render",
        reportDir: undefined,
        outDir: undefined,
        skipPostProcess: false,
        python: undefined,
      });
    });

    it("clean, with --apply, and with none: it takes no other option", () => {
      expect(args.parseArguments(["clean", "--apply"])).toEqual({
        help: false,
        command: "clean",
        apply: true,
      });
      expect(args.parseArguments(["clean"])).toEqual({
        help: false,
        command: "clean",
        apply: false,
      });
    });

    it("all, with the options of the three, in any order", () => {
      const expected = {
        help: false,
        command: "all",
        reportDir: "/tmp/reports",
        install: true,
        smoke: true,
        python: "/usr/bin/python3",
        experiment: "all",
        ledger: "simulated",
        chunkMinutes: 10,
        maxHours: 8,
        only: "H1-",
        remeasure: "H10-",
        maxLoad: 0,
        runs: 3,
        outDir: "/tmp/paper",
        skipPostProcess: true,
      };
      expect(
        args.parseArguments([
          "all",
          "--report-dir",
          "/tmp/reports",
          "--install",
          "--smoke",
          "--python",
          "/usr/bin/python3",
          "--experiment",
          "all",
          "--ledger",
          "simulated",
          "--chunk-minutes",
          "10",
          "--max-hours",
          "8",
          "--only",
          "H1-",
          "--remeasure",
          "H10-",
          "--max-load",
          "0",
          "--runs",
          "3",
          "--out-dir",
          "/tmp/paper",
          "--skip-post-process",
        ]),
      ).toEqual(expected);
      expect(
        args.parseArguments([
          "all",
          "--out-dir",
          "/tmp/paper",
          "--smoke",
          "--experiment",
          "all",
          "--install",
          "--ledger",
          "simulated",
          "--report-dir",
          "/tmp/reports",
          "--python",
          "/usr/bin/python3",
          "--chunk-minutes",
          "10",
          "--only",
          "H1-",
          "--skip-post-process",
          "--max-hours",
          "8",
          "--remeasure",
          "H10-",
          "--max-load",
          "0",
          "--runs",
          "3",
        ]),
      ).toEqual(expected);
    });

    it("a flag takes no value: two flags follow one another", () => {
      expect(
        args.parseArguments(["setup", "--install", "--smoke"]),
      ).toMatchObject({ install: true, smoke: true });
      expect(reasonOf(["setup", "--install", "yes"])).toBe(
        "unexpected argument yes: the options start with --",
      );
    });
  });

  describe("read the values of their kind", () => {
    it.each(EXPERIMENTS.map((entry) => entry.number))(
      "--experiment %s is the number of an experiment",
      (number) => {
        expect(
          args.parseArguments(["run", "--experiment", String(number)]),
        ).toMatchObject({ experiment: number });
      },
    );

    it("--experiment all is the four in order", () => {
      expect(args.parseArguments(["run", "--experiment", "all"])).toMatchObject(
        { experiment: "all" },
      );
    });

    it.each(["0", "5", "-1", "1.5", "one", "NaN", "Infinity"])(
      "refuses --experiment %p",
      (value) => {
        expect(reasonOf(["run", "--experiment", value])).toBe(
          "--experiment is 1, 2, 3, 4 or all, got " + value,
        );
      },
    );

    it.each(["1e0", "0x1", "01", " 1", "1 "])(
      "refuses --experiment %p: a number is read with a pattern, not as a bare reading of a number takes it",
      (value) => {
        expect(reasonOf(["run", "--experiment", value])).toBe(
          `--experiment is 1, 2, 3, 4 or all, got ${value}`,
        );
      },
    );

    it.each(EVAL_LEDGERS)(
      "--ledger %s is a ledger of the campaign",
      (ledger) => {
        expect(args.parseArguments(["run", "--ledger", ledger])).toMatchObject({
          ledger,
        });
      },
    );

    it("refuses a ledger that is not one of the campaign", () => {
      expect(reasonOf(["run", "--ledger", "cloud"])).toBe(
        "--ledger is simulated or node, got cloud",
      );
    });

    it.each([
      ["30", 30],
      ["0.5", 0.5],
      ["0.000001", 0.000001],
    ])("reads --chunk-minutes %s as %s minutes", (value, minutes) => {
      expect(
        args.parseArguments(["run", "--chunk-minutes", value]),
      ).toMatchObject({ chunkMinutes: minutes });
    });

    it.each(["0", "-5", "abc", "Infinity", "NaN", "1e1", "0x10", ".5", "5."])(
      "refuses --chunk-minutes %p",
      (value) => {
        expect(reasonOf(["run", "--chunk-minutes", value])).toBe(
          `--chunk-minutes is a number of minutes > 0, written with digits as 12 or 0.5, got ${value}`,
        );
      },
    );

    it("reads --max-load as a number of zero or more, and refuses the rest", () => {
      expect(args.parseArguments(["run", "--max-load", "0"])).toMatchObject({
        maxLoad: 0,
      });
      expect(args.parseArguments(["run", "--max-load", "2.5"])).toMatchObject({
        maxLoad: 2.5,
      });
      for (const value of ["-1", "abc", "Infinity", "1e1", ".5", "5."]) {
        expect(reasonOf(["run", "--max-load", value])).toBe(
          `--max-load is a number of zero or more, written with digits as 12 or 0.5, got ${value}`,
        );
      }
      expect(reasonOf(["run", "--remeasure", ""])).toBe(
        "--remeasure needs a text, got nothing",
      );
      expect(reasonOf(["run", "--max-load"])).toBe("--max-load needs a value");
    });

    it("reads --max-hours as a number of hours above zero, and refuses the rest", () => {
      expect(args.parseArguments(["run", "--max-hours", "8"])).toMatchObject({
        maxHours: 8,
      });
      expect(
        args.parseArguments(["run", "--max-hours", "0.000001"]),
      ).toMatchObject({ maxHours: 0.000001 });
      expect(reasonOf(["run", "--max-hours", "0"])).toBe(
        "--max-hours is a number of hours > 0, written with digits as 12 or 0.5, got 0",
      );
      expect(reasonOf(["run", "--max-hours", "one night"])).toBe(
        "--max-hours is a number of hours > 0, written with digits as 12 or 0.5, got one night",
      );
      expect(reasonOf(["run", "--max-hours", "1e0"])).toBe(
        "--max-hours is a number of hours > 0, written with digits as 12 or 0.5, got 1e0",
      );
    });

    it.each([
      ["run", "--only", ""],
      ["run", "--report-dir", "  "],
      ["setup", "--python", ""],
      ["render", "--python", ""],
      ["render", "--out-dir", ""],
      ["all", "--out-dir", ""],
      ["all", "--python", ""],
    ])("refuses an empty value of %s %s %p", (command, option) => {
      expect(reasonOf([command, option, ""])).toBe(
        `${option} needs a text, got nothing`,
      );
    });

    it("keeps a text as it was given", () => {
      expect(
        args.parseArguments(["run", "--only", "token-H1-K0-C1-N4-Q3"]),
      ).toMatchObject({ only: "token-H1-K0-C1-N4-Q3" });
    });
  });

  describe("are refused, with the reason and the usage", () => {
    it("when no command is given", () => {
      expect(reasonOf([])).toBe(
        "a command is required: setup, run, render, report, clean or all",
      );
    });

    it("when an option comes where the command is", () => {
      expect(reasonOf(["--install", "setup"])).toBe(
        "a command is required before --install: setup, run, render, report, clean or all",
      );
    });

    it("when the command is not one of the command", () => {
      expect(reasonOf(["no-such-command"])).toBe(
        "unknown command no-such-command",
      );
      expect(reasonOf(["Setup"])).toBe("unknown command Setup");
    });

    it("for an option no subcommand takes", () => {
      expect(reasonOf(["run", "--nope", "1"])).toBe("unknown option --nope");
      expect(reasonOf(["setup", "-x"])).toBe("unknown option -x");
    });

    it("for a word that is no option", () => {
      expect(reasonOf(["run", "simulated"])).toBe(
        "unexpected argument simulated: the options start with --",
      );
    });

    it.each(OPTION_OF_ANOTHER_SUBCOMMAND)(
      "when %s is given %s, which %s takes",
      (command, words, owner) => {
        expect(reasonOf([command, ...words])).toBe(
          `${words[0]} is an option of ${owner}, not of ${command}`,
        );
      },
    );

    it("when an option is named twice, a flag as an option with a value", () => {
      expect(reasonOf(["run", "--only", "a", "--only", "b"])).toBe(
        "--only is named twice",
      );
      expect(reasonOf(["setup", "--install", "--install"])).toBe(
        "--install is named twice",
      );
    });

    it("when an option is left without its value", () => {
      expect(reasonOf(["run", "--only"])).toBe("--only needs a value");
      expect(reasonOf(["run", "--report-dir", "/tmp", "--max-hours"])).toBe(
        "--max-hours needs a value",
      );
    });

    it("when the value of an option looks like an option", () => {
      expect(reasonOf(["run", "--only", "--ledger", "node"])).toBe(
        "--only needs a value, and --ledger looks like an option",
      );
    });

    it("as the reason first, then the usage: the reason is the first line", () => {
      const message = refusalOf([]);
      expect(message.split("\n")[0]).toBe(
        "a command is required: setup, run, render, report, clean or all",
      );
      expect(message.split("\n")[1]).toBe("");
      expect(message.split("\n")[2]).toBe(
        "usage: eval.ts <setup|run|render|report|clean|all> [options]",
      );
    });
  });

  describe("are read as a request for help", () => {
    it("--help alone, and -h alone", () => {
      expect(args.parseArguments(["--help"])).toEqual({
        help: true,
        command: undefined,
      });
      expect(args.parseArguments(["-h"])).toEqual({
        help: true,
        command: undefined,
      });
    });

    it.each(args.COMMANDS)(
      "after the command %s, by either spelling",
      (command) => {
        for (const spelling of ["--help", "-h"]) {
          expect(args.parseArguments([command, spelling])).toEqual({
            help: true,
            command,
          });
        }
      },
    );

    it("ends the reading: what comes after it is not looked at", () => {
      expect(
        args.parseArguments(["run", "--help", "--experiment", "9", "--nope"]),
      ).toEqual({ help: true, command: "run" });
    });

    it("does not undo a refusal that comes before it", () => {
      expect(reasonOf(["run", "--experiment", "9", "--help"])).toBe(
        "--experiment is 1, 2, 3, 4 or all, got 9",
      );
    });

    it("is the value of the option before it when that value looks like an option", () => {
      expect(reasonOf(["run", "--only", "--help"])).toBe(
        "--only needs a value, and --help looks like an option",
      );
    });
  });

  describe("say how the command is called", () => {
    it("with the subcommands and every option", () => {
      expect(args.COMMANDS).toEqual([
        "setup",
        "run",
        "render",
        "report",
        "clean",
        "all",
      ]);
      for (const word of [
        ...args.COMMANDS,
        "--report-dir",
        "--install",
        "--smoke",
        "--python",
        "--experiment",
        "--ledger",
        "--chunk-minutes",
        "--max-hours",
        "--only",
        "--remeasure",
        "--max-load",
        "--runs",
        "--out-dir",
        "--skip-post-process",
        "--apply",
        "--help",
      ]) {
        expect(args.USAGE).toContain(word);
      }
    });

    it("with the experiments and the ledgers of the campaign", () => {
      expect(args.USAGE).toContain(
        `--experiment <${EXPERIMENTS.map((entry) => entry.number).join("|")}|all>`,
      );
      expect(args.USAGE).toContain(`--ledger <${EVAL_LEDGERS.join("|")}>`);
    });

    it("with the systems it runs on, and no other", () => {
      expect(args.USAGE).toContain("on macOS and Linux");
    });

    it("with what setup does and starts, as it does more than look", () => {
      // Plain setup makes the directory of the reports and writes its table.
      expect(args.USAGE).toMatch(
        /setup {3}checks what the campaign needs and reports it: makes D, writes\n {10}D\/setup\.json, and starts nothing else unless asked/,
      );
      expect(args.USAGE).not.toContain("changes nothing unless asked");
      // What --install runs, and that it downloads.
      expect(args.USAGE).toContain(
        "--install                  setup: makes the environment of Python when it is\n" +
          "                             absent, installs the pinned modules of\n" +
          "                             scripts/eval/requirements.txt from the network,\n" +
          "                             and compiles the contracts when they are missing\n" +
          "                             (forge may download the compiler)",
      );
      for (const command of [
        "node --version, forge --version, anvil --version and",
        "<interpreter> --version, by the checks of the tools",
        '<interpreter> -c "import matplotlib; print(matplotlib.__version__)"',
        "python3 -m venv <worktree>/local/venv",
        "<interpreter> -m pip install -r <package>/scripts/eval/requirements.txt",
        "bash <package>/scripts/compile-contracts.sh",
        "node -r ts-node/register/transpile-only scripts/eval/run-experiment.ts",
        "node -r ts-node/register/transpile-only scripts/eval/post-process.ts",
        "<interpreter> scripts/eval/extrapolate.py --report-dir D",
        "<interpreter> scripts/eval/render-figures.py --report-dir D [--out-dir O]",
        "<interpreter> scripts/eval/render-tables.py --report-dir D",
        "it downloads from the",
        "network",
      ]) {
        expect(args.USAGE).toContain(command);
      }
    });

    it("with the interpreter --python names, and the subcommands that take it", () => {
      expect(args.USAGE).toContain(
        "--python <interpreter>     setup, render: the interpreter of Python to ask",
      );
    });

    it("with what the budget of time allows: a chunk that began ends", () => {
      expect(args.USAGE).toContain(
        "counted from the start of the command; no budget\n" +
          "                             when left out. The budget is looked at before\n" +
          "                             each chunk, and a chunk that began is allowed to\n" +
          "                             end: with --max-hours 1 and --chunk-minutes 30\n" +
          "                             an invocation may run close to 90 minutes",
      );
    });

    it("with what becomes of a cell that fails, and of an experiment nothing is asked of", () => {
      expect(args.USAGE).toContain(
        "fails does not stop the others: it is tried once more at the end",
      );
      expect(args.USAGE).toContain(
        "--only <text>              run, report: the cells whose name holds the text;\n" +
          "                             an experiment none of whose cells hold it is\n" +
          "                             shown with 0 cells and skipped",
      );
      // The selection is asked the same way of run and of report.
      expect(args.USAGE).toContain(
        "--experiment <n>|all       run, report: the experiment asked for; the four\n",
      );
      expect(args.USAGE).toContain(
        "--ledger <simulated|node>  run, report: the ledger of the cells asked for;\n",
      );
    });

    it("with the exit codes", () => {
      expect(args.USAGE).toContain(
        "The exit codes: 0 every experiment asked for is settled, and, for clean,\n" +
          "the cleaning asked for is done; 1 a cell is still failed after it was\n" +
          "tried once more, or a directory of states could not be removed; 2 the\n" +
          "arguments were refused, a check does not pass, a step of the rendering\n" +
          "ended with a code other than 0, the runner ended a chunk with a code that\n" +
          "is not its own (its 4 included: a cell remains whose probe no chunk of\n" +
          "the size given can hold), or, for clean, the processes of the system\n" +
          "could not be listed or a place of the caches could not be read; 3 a\n" +
          "ledger cannot run; 4 the time budget was spent before the end; 5 a sweep\n" +
          "is suspended, which a chunk ends with and the campaign goes on from,\n" +
          "since the chunk that follows resumes it. A chunk or a step that a signal",
      );
    });

    it("with what clean does and starts, which is ps alone", () => {
      expect(args.USAGE).toContain(
        "clean   lists the caches of states that anvil kept on the disk, under its\n" +
          "          directory by default and under the temporary directory of the\n" +
          "          system, and says what holds each; with --apply, stops the anvils\n" +
          "          of the package whose parent is gone and removes the directories\n" +
          "          that no anvil holds; it starts nothing but ps\n" +
          "          [--apply]",
      );
      expect(args.USAGE).toContain(
        "--apply                    clean: removes the directories of states that no\n" +
          "                             anvil holds and that stopped changing a minute\n" +
          "                             ago or earlier, and stops first the anvils of\n" +
          "                             the package whose parent is gone; without it\n" +
          "                             they are listed, and nothing is removed",
      );
      expect(args.USAGE).toContain(
        "ps -axo pid=,ppid=,command=, by clean, to know the anvils that run and\n" +
          "  which directory each holds.",
      );
    });

    it("with what becomes of a sweep that does not fit a chunk, of a block asked to be measured again and of a run under load, and with what report prints", () => {
      expect(args.USAGE).toContain(
        "A sweep does not have to fit a chunk. When the budget of a chunk is spent\n" +
          "the runner takes no slot more, the slot that runs is allowed to end, and\n" +
          "the chunk ends with the code 5: the sweep is suspended.",
      );
      expect(args.USAGE).toContain(
        "--remeasure <text>         run: the cells whose name holds the text are\n" +
          "                             measured again as if they had never run",
      );
      expect(args.USAGE).toContain(
        "--max-load <n>             run: a measured run that began under a 1-minute\n" +
          "                             load at or above n is noted in the log, in the\n" +
          "                             notes of its cell and in those of its\n" +
          "                             manifest; the number of logical processors of\n" +
          "                             the machine when left out. No run is skipped\n" +
          "                             and none is measured again for it",
      );
      expect(args.USAGE).toContain(
        "report  prints, for every experiment asked for and every ledger, a\n" +
          "          markdown table of where its blocks stand: the blocks done, the\n" +
          "          blocks that remain and the time they are estimated at from their\n" +
          "          probes; it starts nothing and writes nothing",
      );
    });
  });
});
