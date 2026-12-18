/*
 * The arguments of the command: how it is called, as it says so itself
 * when it is called otherwise, and the reading of what it was asked for.
 * The decisions of what an option means live with the subcommand that
 * takes it; this file reads the words and refuses what it cannot read.
 *
 * An option that is unknown, that belongs to another subcommand, that is
 * named twice, that has no value or whose value is not of its kind is
 * refused: the reason and the usage are the error, the reason first, and
 * the command ends with the code 2. Nothing is read from the environment
 * and no file is opened here: the parser is a function of the words alone.
 *
 * The parser gives what was asked for and nothing more: an option that
 * was left out is undefined, and the subcommand decides what that means.
 */

import type { EvalLedger } from "../utils/eval-reporter";

/** The subcommands of the command. */
export const COMMANDS: readonly Command[] = [
  "setup",
  "run",
  "render",
  "report",
  "clean",
  "all",
];

/** A subcommand of the command. */
export type Command = "setup" | "run" | "render" | "report" | "clean" | "all";

/**
 * The numbers of the experiments as the usage names them; a test holds them to
 * those of the campaign (experiments.ts).
 */
const EXPERIMENT_NUMBERS = [1, 2, 3, 4] as const;

/**
 * The ledgers as the usage names them; a test holds them to those of the
 * campaign (experiments.ts).
 */
const LEDGERS: readonly EvalLedger[] = [
  "evm-evm",
  "evm-fabric",
  "fabric-evm",
  "fabric-fabric",
];

/**
 * Words as a sentence lists them, the last two joined by `or`:
 * `1, 2, 4 or all`, `simulated or node`.
 */
function listed(words: readonly string[]): string {
  return words.length <= 1
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} or ${String(words.at(-1))}`;
}

/**
 * The numbers of the experiments as the usage of a subcommand lists them:
 * `1|2|3|4`.
 */
const NUMBERS_IN_A_USAGE = EXPERIMENT_NUMBERS.join("|");

/** The ledgers as the usage of a subcommand lists them: `simulated|node`. */
const LEDGERS_IN_A_USAGE = LEDGERS.join("|");

/** The experiments as a refusal lists them: `1, 2, 3, 4 or all`. */
const EXPERIMENTS_LISTED = listed([...EXPERIMENT_NUMBERS.map(String), "all"]);

/** The ledgers as a refusal lists them: `simulated or node`. */
const LEDGERS_LISTED = listed(LEDGERS);

/** The subcommands as a refusal lists them: `setup, run, render, report, clean or all`. */
const COMMANDS_LISTED = listed(COMMANDS);

/** How the command is called, as it says so when it is called otherwise and when it is asked for help. */
export const USAGE = `usage: eval.ts <${COMMANDS.join("|")}> [options]

The command of the evaluation campaign, on macOS and Linux. D is the
directory of the reports, where the cells, the log and the state of the
campaign go: local/reports/eval at the root of the worktree, or the
directory --report-dir names.

  setup   checks what the campaign needs and reports it: makes D, writes
          D/setup.json, and starts nothing else unless asked
          [--report-dir <dir>] [--install] [--smoke] [--python <interpreter>]
  run     checks what its chunks need, then runs the campaign, chunk after
          chunk, until every experiment asked for is settled; a cell that
          fails does not stop the others: it is tried once more at the end
          [--experiment <${NUMBERS_IN_A_USAGE}|all>] [--ledger <${LEDGERS_IN_A_USAGE}>]
          [--chunk-minutes <n>] [--max-hours <h>] [--max-blocks <n>]
          [--max-batches <n>] [--workers <n>] [--cores <n>]
          [--only <text>] [--remeasure <text>] [--max-load <n>]
          [--warmups <n>] [--runs <n>] [--confidence <level>]
          [--report-dir <dir>]
  render  checks what its steps need, then writes the tables under D/csv,
          the extrapolation, the figures and the tables of the paper
          [--report-dir <dir>] [--out-dir <dir>] [--skip-post-process]
          [--confidence <level>] [--python <interpreter>]
  report  prints, for every experiment asked for and every ledger, a
          markdown table of where its blocks stand: the blocks done, the
          blocks that remain and the time they are estimated at from their
          probes; it starts nothing and writes nothing
          [--experiment <${NUMBERS_IN_A_USAGE}|all>] [--ledger <${LEDGERS_IN_A_USAGE}>]
          [--only <text>] [--warmups <n>] [--runs <n>] [--report-dir <dir>]
  clean   lists the caches of states that anvil kept on the disk, under its
          directory by default and under the temporary directory of the
          system, and says what holds each; with --apply, stops the anvils
          of the package whose parent is gone and removes the directories
          that no anvil holds; it starts nothing but ps
          [--apply]
  all     setup, then run, then render, with the options of the three

  --report-dir <dir>         D
  --install                  setup: makes the environment of Python when it is
                             absent, installs the pinned modules of
                             scripts/eval/requirements.txt from the network,
                             and compiles the contracts when they are missing
                             (forge may download the compiler)
  --smoke                    setup: runs the smallest cell once, into a
                             temporary directory that is removed after
  --python <interpreter>     setup, render: the interpreter of Python to ask
                             and to draw with, in place of
                             local/venv/bin/python
  --experiment <n>|all       run, report: the experiment asked for; the four
                             in order with all, and when left out
  --ledger <pair>            run, report: the ledger pair asked for
                             (evm-evm, evm-fabric, fabric-evm or fabric-fabric);
                             all pairs of the grid when left out
  --chunk-minutes <n>        run: what one chunk may take, in minutes; 10
                             when left out
  --max-hours <h>            run: what one invocation may take, in hours,
                             counted from the start of the command; no budget
                             when left out. The budget is looked at before
                             each chunk, and a chunk that began is allowed to
                             end: with --max-hours 1 and --chunk-minutes 30
                             an invocation may run close to 90 minutes
  --only <text>              run, report: the cells whose name holds the text;
                             an experiment none of whose cells hold it is
                             shown with 0 cells and skipped
  --remeasure <text>         run: the cells whose name holds the text are
                             measured again as if they had never run: what
                             each left under D (its report, its manifest,
                             the log of its runs, and the journal of a sweep
                             of its that is suspended) is moved under
                             D/superseded/<UTC time stamp>/, never deleted,
                             and the state of the experiment records it;
                             asked of the first chunk of each experiment
                             that holds a cell so named, and a text that
                             names no cell of the experiments asked for is
                             refused
  --max-load <n>             run: a measured run that began under a 1-minute
                             load at or above n is noted in the log, in the
                             notes of its cell and in those of its
                             manifest; the number of logical processors of
                             the machine when left out. No run is skipped
                             and none is measured again for it
  --warmups <n>              run, report: warm-up runs per cell before the
                             measured runs (whole number >= 0); 1 when left out
  --runs <n>                 run, report: measured repetitions per cell
                             (positive whole number); 10 when left out
  --confidence <level>       run, render: target confidence level in (0, 1)
                             for intervals (0.95 when left out; outputs also
                             report the exact confidence obtained from runs)
  --workers <n>              run: parallel worker processes running disjoint
                             blocks concurrently (positive whole number); 1
                             when left out
  --cores <n>                run: logical CPU cores allocated (pinned via
                             taskset on Linux and split across --workers);
                             all calibrated cores when left out
  --max-blocks <n>           run: maximum blocks (cells) to settle in this
                             invocation before exiting with 4 if more remain
  --max-batches <n>          run: maximum chunk batches to execute in this
                             invocation before exiting with 4 if more remain
  --out-dir <dir>            render: where the figures and the tables go;
                             D/output when left out
  --skip-post-process        render: the tables under D/csv are not written
                             again
  --apply                    clean: removes the directories of states that no
                             anvil holds and that stopped changing a minute
                             ago or earlier, and stops first the anvils of
                             the package whose parent is gone; without it
                             they are listed, and nothing is removed
  --help                     prints this text

What the command starts, when it does more than read a file:
  node --version, forge --version, anvil --version and
  <interpreter> --version, by the checks of the tools;
  <interpreter> -c "import matplotlib; print(matplotlib.__version__)", by
  the check of matplotlib;
  python3 -m venv <worktree>/local/venv, when --install finds the
  environment of Python absent and python3 on the PATH;
  <interpreter> -m pip install -r <package>/scripts/eval/requirements.txt,
  when --install finds matplotlib not imported: it downloads from the
  network;
  bash <package>/scripts/compile-contracts.sh, when --install finds the
  contracts missing and forge on the PATH: forge may download the compiler;
  node -r ts-node/register/transpile-only scripts/eval/run-experiment.ts
  --experiment N --chunk-minutes M [--ledger L] [--only TEXT]
  [--remeasure TEXT] [--max-load N] --report-dir D, by run for every chunk
  and by setup --smoke once;
  node -r ts-node/register/transpile-only scripts/eval/post-process.ts
  --report-dir D, by render unless --skip-post-process is given;
  <interpreter> scripts/eval/extrapolate.py --report-dir D,
  <interpreter> scripts/eval/render-figures.py --report-dir D [--out-dir O]
  and <interpreter> scripts/eval/render-tables.py --report-dir D
  [--out-dir O], by render;
  ps -axo pid=,ppid=,command=, by clean, to know the anvils that run and
  which directory each holds.
The cells run in the runner alone, with Node.

A sweep does not have to fit a chunk. When the budget of a chunk is spent
the runner takes no slot more, the slot that runs is allowed to end, and
the chunk ends with the code 5: the sweep is suspended. Every run is kept
in a journal beside the reports (D/experiment-<n>-sweep-<k>.journal.jsonl)
as it ends, and the chunk that follows takes the sweep up after the run
that ended last; a run that was in flight is measured again. A sweep is
resumed only under the code and the options it began with, which its
journal records: under others the sweep starts again from its first run,
and the journal is kept under D/superseded/.

The exit codes: 0 every experiment asked for is settled, and, for clean,
the cleaning asked for is done; 1 a cell is still failed after it was
tried once more, or a directory of states could not be removed; 2 the
arguments were refused, a check does not pass, a step of the rendering
ended with a code other than 0, the runner ended a chunk with a code that
is not its own (its 4 included: a cell remains whose probe no chunk of
the size given can hold), or, for clean, the processes of the system
could not be listed or a place of the caches could not be read; 3 a
ledger cannot run; 4 the time budget was spent before the end; 5 a sweep
is suspended, which a chunk ends with and the campaign goes on from,
since the chunk that follows resumes it. A chunk or a step that a signal
ended, after that signal reached the command, gives the code of the shell
for it: 128 and the number of the signal.`;

/** The error of arguments that are refused: the reason, then the usage. */
export class UsageError extends Error {
  /** The reason the arguments were refused, as a sentence. */
  readonly reason: string;

  constructor(reason: string) {
    super(`${reason}\n\n${USAGE}`);
    this.name = "UsageError";
    this.reason = reason;
  }
}

/** What the command was asked for when it was asked for help; the command asked for, when there is one. */
export interface HelpRequest {
  readonly help: true;
  readonly command: Command | undefined;
}

/** What setup was asked for. */
export interface SetupOptions {
  readonly help: false;
  readonly command: "setup";
  readonly reportDir: string | undefined;
  readonly install: boolean;
  readonly smoke: boolean;
  readonly python: string | undefined;
}

/** What run was asked for. */
export interface RunOptions {
  readonly help: false;
  readonly command: "run";
  readonly reportDir: string | undefined;
  /** The number of the experiment, `all` for the four in order; undefined for all. */
  readonly experiment: number | "all" | undefined;
  readonly ledger: EvalLedger | undefined;
  readonly chunkMinutes: number | undefined;
  readonly maxHours: number | undefined;
  readonly only: string | undefined;
  /** A text the name of a block must contain for the block to be measured again; undefined when none was asked for. */
  readonly remeasure: string | undefined;
  /** The 1-minute load at or above which a measured run is noted; undefined for the number of logical processors. */
  readonly maxLoad: number | undefined;
  /** Warm-up repetitions per cell; undefined for `CAMPAIGN.warmups` (1). */
  readonly warmups?: number;
  /** Measured repetitions per cell; undefined for `CAMPAIGN.runs` (10). */
  readonly runs: number | undefined;
  /** Target confidence level in (0, 1); undefined for `CAMPAIGN.confidence` (0.95). */
  readonly confidence?: number;
  /** Optional disjoint parallel worker count (`>= 1`). */
  readonly workers?: number;
  /** Optional logical CPU core count (`>= 1`) allocated / pinned across workers. */
  readonly cores?: number;
  /** Optional cap on blocks (cells) settled in this invocation (`>= 1`). */
  readonly maxBlocks?: number;
  /** Optional cap on chunk batches executed in this invocation (`>= 1`). */
  readonly maxBatches?: number;
}

/** What report was asked for. */
export interface ReportOptions {
  readonly help: false;
  readonly command: "report";
  readonly reportDir: string | undefined;
  readonly experiment: number | "all" | undefined;
  readonly ledger: EvalLedger | undefined;
  readonly only: string | undefined;
  readonly warmups?: number;
  readonly runs: number | undefined;
}

/** What clean was asked for. */
export interface CleanOptions {
  readonly help: false;
  readonly command: "clean";
  /** Whether the directories of states that nothing holds are removed; listed alone otherwise. */
  readonly apply: boolean;
}

/** What render was asked for. */
export interface RenderOptions {
  readonly help: false;
  readonly command: "render";
  readonly reportDir: string | undefined;
  readonly outDir: string | undefined;
  readonly skipPostProcess: boolean;
  readonly python: string | undefined;
  readonly confidence?: number;
}

/** What all was asked for: the options of the three. */
export interface AllOptions {
  readonly help: false;
  readonly command: "all";
  readonly reportDir: string | undefined;
  readonly install: boolean;
  readonly smoke: boolean;
  readonly python: string | undefined;
  readonly experiment: number | "all" | undefined;
  readonly ledger: EvalLedger | undefined;
  readonly chunkMinutes: number | undefined;
  readonly maxHours: number | undefined;
  readonly only: string | undefined;
  readonly remeasure: string | undefined;
  readonly maxLoad: number | undefined;
  readonly warmups?: number;
  readonly runs: number | undefined;
  readonly confidence?: number;
  readonly workers?: number;
  readonly cores?: number;
  readonly maxBlocks?: number;
  readonly maxBatches?: number;
  readonly outDir: string | undefined;
  readonly skipPostProcess: boolean;
}

/** What the command was asked for: help, or the options of a subcommand. */
export type ParsedArguments =
  | HelpRequest
  | SetupOptions
  | RunOptions
  | ReportOptions
  | CleanOptions
  | RenderOptions
  | AllOptions;

/**
 * The options of a subcommand: what is left once a request for help is told
 * apart.
 */
export type CommandOptions = Exclude<ParsedArguments, HelpRequest>;

/**
 * Reads the value of an option; refuses it with the reason when the value
 * is not of the kind of the option.
 */
type Reader = (value: string, option: string) => string | number;

/**
 * An option: its name, the subcommands that take it, and how its value is read;
 * an option without a reader is a flag.
 */
interface OptionSpec {
  readonly name: string;
  readonly of: readonly Command[];
  readonly read?: Reader;
}

/** A path or a text: not empty, and not a text of spaces alone. */
const text: Reader = (value, option) => {
  if (value.trim() === "") {
    throw new UsageError(`${option} needs a text, got nothing`);
  }
  return value;
};

/**
 * A number of zero or more, written with digits alone (`12`, `0.5`): what
 * the load of a machine may be. The `1e1` and the `-1` that a bare reading
 * of a number takes are refused.
 */
const notNegative: Reader = (value, option) => {
  if (!/^\d+(\.\d+)?$/.test(value)) {
    throw new UsageError(
      `${option} is a number of zero or more, written with digits as 12 or 0.5, got ${value}`,
    );
  }
  return Number(value);
};

/**
 * A number above zero, written with digits alone (`12`, `0.5`): what a
 * duration may be. The `1e2` and the `0x10` that a bare reading of a
 * number accepts are refused.
 */
function positive(unit: string): Reader {
  return (value, option) => {
    if (!/^\d+(\.\d+)?$/.test(value) || Number(value) <= 0) {
      throw new UsageError(
        `${option} is a number of ${unit} > 0, written with digits as 12 or 0.5, got ${value}`,
      );
    }
    return Number(value);
  };
}

/** A whole number of 0 or more, written with digits alone (`0`, `1`, `5`). */
function nonNegativeInteger(unit: string): Reader {
  return (value, option) => {
    if (!/^(0|[1-9]\d*)$/.test(value)) {
      throw new UsageError(
        `${option} is a whole number of ${unit} >= 0, got ${value}`,
      );
    }
    return Number(value);
  };
}

/** A probability strictly between 0 and 1 (`0.95`, `0.9`). */
const confidenceLevelReader: Reader = (value, option) => {
  if (!/^0\.\d+$/.test(value) || Number(value) <= 0 || Number(value) >= 1) {
    throw new UsageError(
      `${option} is a confidence level in (0, 1) written as 0.95, got ${value}`,
    );
  }
  return Number(value);
};

/** A whole number of 1 or more, written with digits alone (`3`, `20`). */
function positiveInteger(unit: string): Reader {
  return (value, option) => {
    if (!/^[1-9]\d*$/.test(value)) {
      throw new UsageError(
        `${option} is a whole number of ${unit} >= 1, got ${value}`,
      );
    }
    return Number(value);
  };
}

/** A number of an experiment, or all. */
const experiment: Reader = (value, option) => {
  if (value === "all") {
    return value;
  }
  const number = Number(value);
  if (
    !/^[1-4]$/.test(value) ||
    !EXPERIMENT_NUMBERS.includes(number as (typeof EXPERIMENT_NUMBERS)[number])
  ) {
    throw new UsageError(`${option} is ${EXPERIMENTS_LISTED}, got ${value}`);
  }
  return number;
};

/** A ledger of the campaign. */
const ledger: Reader = (value, option) => {
  if (!(LEDGERS as readonly string[]).includes(value)) {
    throw new UsageError(`${option} is ${LEDGERS_LISTED}, got ${value}`);
  }
  return value;
};

const SETUP: readonly Command[] = ["setup", "all"];
const RUN: readonly Command[] = ["run", "all"];
const RENDER: readonly Command[] = ["render", "all"];
const EVERY: readonly Command[] = ["setup", "run", "render", "report", "all"];
/** Every subcommand, clean included; clean names no directory of reports, so it takes no --report-dir. */
const ALL_COMMANDS: readonly Command[] = [...EVERY, "clean"];

/** The options of the command, with the subcommands that take them. */
const OPTIONS: readonly OptionSpec[] = [
  { name: "--report-dir", of: EVERY, read: text },
  { name: "--install", of: SETUP },
  { name: "--smoke", of: SETUP },
  { name: "--python", of: ["setup", "render", "all"], read: text },
  { name: "--experiment", of: ["run", "report", "all"], read: experiment },
  { name: "--ledger", of: ["run", "report", "all"], read: ledger },
  { name: "--chunk-minutes", of: RUN, read: positive("minutes") },
  { name: "--max-hours", of: RUN, read: positive("hours") },
  { name: "--only", of: ["run", "report", "all"], read: text },
  { name: "--remeasure", of: RUN, read: text },
  { name: "--max-load", of: RUN, read: notNegative },
  {
    name: "--warmups",
    of: ["run", "report", "all"],
    read: nonNegativeInteger("warm-ups"),
  },
  {
    name: "--runs",
    of: ["run", "report", "all"],
    read: positiveInteger("runs"),
  },
  {
    name: "--confidence",
    of: ["run", "render", "all"],
    read: confidenceLevelReader,
  },
  {
    name: "--workers",
    of: RUN,
    read: positiveInteger("workers"),
  },
  {
    name: "--cores",
    of: RUN,
    read: positiveInteger("cores"),
  },
  {
    name: "--max-blocks",
    of: RUN,
    read: positiveInteger("blocks"),
  },
  {
    name: "--max-batches",
    of: RUN,
    read: positiveInteger("batches"),
  },
  { name: "--out-dir", of: RENDER, read: text },
  { name: "--skip-post-process", of: RENDER },
  { name: "--apply", of: ["clean"] },
  { name: "--help", of: ALL_COMMANDS },
  { name: "-h", of: ALL_COMMANDS },
];

/** The subcommands an option belongs to, as a sentence names them: `setup and all`, `setup, render and all`. */
function subcommandsOf(option: OptionSpec): string {
  return option.of.length <= 1
    ? option.of.join("")
    : `${option.of.slice(0, -1).join(", ")} and ${String(option.of.at(-1))}`;
}

/**
 * Reads the arguments of the command. The first word is the subcommand;
 * the rest are options, each a flag or a name followed by its value. A
 * request for help ends the reading: the words before it are read, and
 * those after it are not looked at.
 */
export function parseArguments(argv: readonly string[]): ParsedArguments {
  const [first, ...rest] = argv;
  if (first === "--help" || first === "-h") {
    return { help: true, command: undefined };
  }
  if (first === undefined) {
    throw new UsageError(`a command is required: ${COMMANDS_LISTED}`);
  }
  if (first.startsWith("-")) {
    throw new UsageError(
      `a command is required before ${first}: ${COMMANDS_LISTED}`,
    );
  }
  const command = first as Command;
  if (!COMMANDS.includes(command)) {
    throw new UsageError(`unknown command ${command}`);
  }

  const values = new Map<string, string | number | true>();
  for (let at = 0; at < rest.length; at += 1) {
    const word = rest[at] as string;
    if (word === "--help" || word === "-h") {
      return { help: true, command };
    }
    const option = OPTIONS.find((entry) => entry.name === word);
    if (option === undefined) {
      throw new UsageError(
        word.startsWith("-")
          ? `unknown option ${word}`
          : `unexpected argument ${word}: the options start with --`,
      );
    }
    if (!option.of.includes(command)) {
      throw new UsageError(
        `${word} is an option of ${subcommandsOf(option)}, not of ${command}`,
      );
    }
    if (values.has(word)) {
      throw new UsageError(`${word} is named twice`);
    }
    if (option.read === undefined) {
      values.set(word, true);
      continue;
    }
    const value = rest[at + 1];
    if (value === undefined) {
      throw new UsageError(`${word} needs a value`);
    }
    if (value.startsWith("--")) {
      throw new UsageError(
        `${word} needs a value, and ${value} looks like an option`,
      );
    }
    values.set(word, option.read(value, word));
    at += 1;
  }

  const textOf = (name: string): string | undefined => {
    const value = values.get(name);
    return typeof value === "string" ? value : undefined;
  };
  const numberOrTextOf = (name: string): number | string | undefined => {
    const value = values.get(name);
    return typeof value === "number" || typeof value === "string"
      ? value
      : undefined;
  };
  const flagOf = (name: string): boolean => values.get(name) === true;
  const reportDir = textOf("--report-dir");

  switch (command) {
    case "setup":
      return {
        help: false,
        command,
        reportDir,
        install: flagOf("--install"),
        smoke: flagOf("--smoke"),
        python: textOf("--python"),
      };
    case "run": {
      const warmups = numberOrTextOf("--warmups") as number | undefined;
      const confidence = numberOrTextOf("--confidence") as number | undefined;
      const workers = numberOrTextOf("--workers") as number | undefined;
      const cores = numberOrTextOf("--cores") as number | undefined;
      const maxBlocks = numberOrTextOf("--max-blocks") as number | undefined;
      const maxBatches = numberOrTextOf("--max-batches") as number | undefined;
      return {
        help: false,
        command,
        reportDir,
        experiment: numberOrTextOf("--experiment") as
          | number
          | "all"
          | undefined,
        ledger: textOf("--ledger") as EvalLedger | undefined,
        chunkMinutes: numberOrTextOf("--chunk-minutes") as number | undefined,
        maxHours: numberOrTextOf("--max-hours") as number | undefined,
        only: textOf("--only"),
        remeasure: textOf("--remeasure"),
        maxLoad: numberOrTextOf("--max-load") as number | undefined,
        ...(warmups === undefined ? {} : { warmups }),
        runs: numberOrTextOf("--runs") as number | undefined,
        ...(confidence === undefined ? {} : { confidence }),
        ...(workers === undefined ? {} : { workers }),
        ...(cores === undefined ? {} : { cores }),
        ...(maxBlocks === undefined ? {} : { maxBlocks }),
        ...(maxBatches === undefined ? {} : { maxBatches }),
      };
    }
    case "report": {
      const warmups = numberOrTextOf("--warmups") as number | undefined;
      return {
        help: false,
        command,
        reportDir,
        experiment: numberOrTextOf("--experiment") as
          | number
          | "all"
          | undefined,
        ledger: textOf("--ledger") as EvalLedger | undefined,
        only: textOf("--only"),
        ...(warmups === undefined ? {} : { warmups }),
        runs: numberOrTextOf("--runs") as number | undefined,
      };
    }
    case "clean":
      return {
        help: false,
        command,
        apply: flagOf("--apply"),
      };
    case "render": {
      const confidence = numberOrTextOf("--confidence") as number | undefined;
      return {
        help: false,
        command,
        reportDir,
        outDir: textOf("--out-dir"),
        skipPostProcess: flagOf("--skip-post-process"),
        python: textOf("--python"),
        ...(confidence === undefined ? {} : { confidence }),
      };
    }
    case "all": {
      const warmups = numberOrTextOf("--warmups") as number | undefined;
      const confidence = numberOrTextOf("--confidence") as number | undefined;
      const workers = numberOrTextOf("--workers") as number | undefined;
      const cores = numberOrTextOf("--cores") as number | undefined;
      const maxBlocks = numberOrTextOf("--max-blocks") as number | undefined;
      const maxBatches = numberOrTextOf("--max-batches") as number | undefined;
      return {
        help: false,
        command,
        reportDir,
        install: flagOf("--install"),
        smoke: flagOf("--smoke"),
        python: textOf("--python"),
        experiment: numberOrTextOf("--experiment") as
          | number
          | "all"
          | undefined,
        ledger: textOf("--ledger") as EvalLedger | undefined,
        chunkMinutes: numberOrTextOf("--chunk-minutes") as number | undefined,
        maxHours: numberOrTextOf("--max-hours") as number | undefined,
        only: textOf("--only"),
        remeasure: textOf("--remeasure"),
        maxLoad: numberOrTextOf("--max-load") as number | undefined,
        ...(warmups === undefined ? {} : { warmups }),
        runs: numberOrTextOf("--runs") as number | undefined,
        ...(confidence === undefined ? {} : { confidence }),
        ...(workers === undefined ? {} : { workers }),
        ...(cores === undefined ? {} : { cores }),
        ...(maxBlocks === undefined ? {} : { maxBlocks }),
        ...(maxBatches === undefined ? {} : { maxBatches }),
        outDir: textOf("--out-dir"),
        skipPostProcess: flagOf("--skip-post-process"),
      };
    }
  }
}
