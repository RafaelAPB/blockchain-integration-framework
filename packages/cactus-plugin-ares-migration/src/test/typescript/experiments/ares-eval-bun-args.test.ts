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
  ["setup", ["--ledger", "evm-evm"], "run, report and all"],
  ["setup", ["--chunk-minutes", "5"], "run and all"],
  ["setup", ["--max-hours", "5"], "run and all"],
  ["setup", ["--only", "digest"], "run, report and all"],
  ["setup", ["--out-dir", "/tmp/paper"], "render and all"],
  ["setup", ["--skip-post-process"], "render and all"],
  ["render", ["--install"], "setup and all"],
  ["render", ["--smoke"], "setup and all"],
  ["render", ["--experiment", "1"], "run, report and all"],
  ["render", ["--ledger", "evm-evm"], "run, report and all"],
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
          "evm-evm",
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
        ledger: "evm-evm",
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
          "evm-evm",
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
        ledger: "evm-evm",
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
        ledger: "evm-fabric",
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
          "evm-fabric",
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
          "evm-fabric",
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
        "--ledger is evm-evm, evm-fabric, fabric-evm or fabric-fabric, got cloud",
      );
      expect(reasonOf(["run", "--ledger", "simulated"])).toBe(
        "--ledger is evm-evm, evm-fabric, fabric-evm or fabric-fabric, got simulated",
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

  describe("parallelism, core, block, and batch options & usage", () => {
    it("reads --workers, --cores, --max-blocks, --max-batches, --warmups, --runs, and --confidence", () => {
      expect(
        args.parseArguments([
          "run",
          "--experiment",
          "1",
          "--workers",
          "8",
          "--cores",
          "16",
          "--max-blocks",
          "12",
          "--max-batches",
          "3",
          "--warmups",
          "0",
          "--runs",
          "5",
          "--confidence",
          "0.9",
        ]),
      ).toMatchObject({
        command: "run",
        experiment: 1,
        workers: 8,
        cores: 16,
        maxBlocks: 12,
        maxBatches: 3,
        warmups: 0,
        runs: 5,
        confidence: 0.9,
      });
      expect(
        args.parseArguments([
          "render",
          "--report-dir",
          "/tmp/r",
          "--confidence",
          "0.95",
        ]),
      ).toMatchObject({
        command: "render",
        reportDir: "/tmp/r",
        confidence: 0.95,
      });
      expect(
        args.parseArguments([
          "all",
          "--workers",
          "2",
          "--cores",
          "4",
          "--max-blocks",
          "5",
          "--max-batches",
          "1",
          "--warmups",
          "2",
          "--confidence",
          "0.99",
        ]),
      ).toMatchObject({
        command: "all",
        workers: 2,
        cores: 4,
        maxBlocks: 5,
        maxBatches: 1,
        warmups: 2,
        confidence: 0.99,
      });
    });

    it("refuses invalid values of --workers, --cores, --max-blocks, --max-batches, --warmups, and --confidence", () => {
      expect(reasonOf(["run", "--workers", "0"])).toBe(
        "--workers is a whole number of workers >= 1, got 0",
      );
      expect(reasonOf(["run", "--cores", "0"])).toBe(
        "--cores is a whole number of cores >= 1, got 0",
      );
      expect(reasonOf(["run", "--max-blocks", "0"])).toBe(
        "--max-blocks is a whole number of blocks >= 1, got 0",
      );
      expect(reasonOf(["run", "--max-batches", "-1"])).toBe(
        "--max-batches is a whole number of batches >= 1, got -1",
      );
      expect(reasonOf(["run", "--warmups", "-1"])).toBe(
        "--warmups is a whole number of warm-ups >= 0, got -1",
      );
      expect(reasonOf(["run", "--confidence", "1.0"])).toBe(
        "--confidence is a confidence level in (0, 1) written as 0.95, got 1.0",
      );
    });

    it("lists subcommands and flags in USAGE", () => {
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
        "--max-blocks",
        "--max-batches",
        "--workers",
        "--cores",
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
      expect(args.USAGE).toContain(
        `--experiment <${EXPERIMENTS.map((entry) => entry.number).join("|")}|all>`,
      );
      expect(args.USAGE).toContain(`--ledger <${EVAL_LEDGERS.join("|")}>`);
    });
  });
});
