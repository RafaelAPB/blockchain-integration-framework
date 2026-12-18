/*
 * The command of the evaluation campaign behind its entry (eval.ts): what
 * each subcommand does with what it was asked for, and the code the
 * command ends with. The entry hands the words of the command to the
 * parser, and what the parser read to the module of the subcommand.
 *
 *   setup   checks what the campaign needs; installs, and runs the smoke
 *           cell, when asked
 *   run     checks what its chunks need, then runs the campaign
 *   render  checks what its steps need, then runs the post-processing,
 *           the extrapolation and the renderers
 *   report  prints where the experiments stand, read off their state
 *           files: per experiment and per ledger, a markdown table of the
 *           blocks done, of those that remain and of the time they are
 *           estimated at from their probes; it starts nothing
 *   clean   lists the caches of states that anvil kept on the disk, under its
 *           directory by default and under the temporary directory of the
 *           system, and says what holds each; with --apply, stops the anvils
 *           of the package whose parent is gone and removes the directories
 *           that no anvil holds; it starts no child but `ps`
 *   all     setup, then run, then render; the renderers run over a
 *           campaign that ended
 *
 * A sweep that does not fit a chunk is suspended when the budget of the
 * chunk is spent and resumed by the chunk that follows: the chunk ends
 * with the code 5, the campaign goes on from it, and the invocation ends
 * with the code of what stopped it: 0 when every experiment asked for is
 * settled, 4 when the budget of --max-hours is spent before the chunk that
 * would resume the sweep, or the code of a signal that reached it. The
 * command itself never ends with the code 5.
 *
 * A subcommand refuses to start when a check of what it needs does not
 * pass: a chunk or a step would fail for a reason that is not in the
 * cells. The directory of the reports is, by default, the one the runner
 * writes to.
 *
 * The command writes a line at a time. A text of many lines (a table, the
 * usage) is written line by line.
 */

import { existsSync } from "node:fs";
import path from "node:path";

import type { EvalLedger } from "../utils/eval-reporter";
import { defaultReportDir } from "../utils/eval-reporter";
import {
  CleanOptions,
  CommandOptions,
  ParsedArguments,
  ReportOptions,
  USAGE,
  UsageError,
  parseArguments,
} from "./args";
import {
  CampaignOptions,
  CampaignOutcome,
  experimentsAskedFor,
  reportStanding,
  runCampaign,
  selectionsAskedFor,
  selectsTheLocalNode,
} from "./campaign";
import {
  CachePlaces,
  cleanCaches,
  cleanDockerLeftovers,
  placesOf,
} from "./clean";
import { EXIT } from "./codes";
import { defaultPython, Launch, resolveOnPath, Run } from "./process";
import { RenderOutcome, render } from "./render";
import { CheckName, checkSetup, formatSetupTable, runSetup } from "./setup";

/** The root of the package, where the scripts it runs are found: four directories above this file. */
export const PACKAGE_ROOT = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
);

/** Where the command writes: a line at a time, on the standard output or on the standard error. */
export interface Io {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** What the command takes from its process: where the package is, what the PATH is, how its children are started, and the clock. A test gives one of its own. */
export interface Environment {
  readonly packageRoot: string;
  readonly pathValue: string | undefined;
  /**
   * How the runner is started; Node, as the package runs its scripts, and
   * scripts/eval/run-experiment.ts when undefined.
   */
  readonly launch?: Launch;
  /**
   * How Node is started before a script of the package; Node as the package
   * runs its scripts when undefined.
   */
  readonly node?: Launch;
  /**
   * The moment the process began, in milliseconds since the epoch, from
   * which the budget of the campaign is counted; the start of the process
   * when undefined.
   */
  readonly beganAt?: number;
  /**
   * The two places where anvil keeps the states of its blocks on the disk,
   * which clean reads; those of the system when undefined.
   */
  readonly cachePlaces?: CachePlaces;
  /**
   * How the processes of the system are listed for clean, with their number,
   * the number of their parent and their command; `ps` when undefined.
   */
  readonly processes?: Run;
  /** Optional runner for Docker container/network cleanup in `clean`. */
  readonly docker?: Run;
  readonly now: () => number;
}

const ENVIRONMENT: Environment = {
  packageRoot: PACKAGE_ROOT,
  pathValue: process.env.PATH,
  now: Date.now,
};

/** What setup was asked for: whether it installs, and whether it runs the smoke cell. */
interface SetupAsk {
  readonly install: boolean;
  readonly smoke: boolean;
}

/** What run was asked for. */
interface RunAsk {
  /**
   * The number of the experiment, `all` for the four in order; undefined for
   * all.
   */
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
}

/** What render was asked for: where the output goes, and whether the tables are written again. */
interface RenderAsk {
  readonly outDir: string | undefined;
  readonly skipPostProcess: boolean;
  readonly confidence?: number;
}

/** Where the reports of an invocation go, and the interpreter of Python it names. */
interface Where {
  readonly reportDir: string;
  readonly python: string;
}

/** Writes a text of many lines (a table, the usage) as the command writes: a line at a time. */
function writeText(sink: (line: string) => void, text: string): void {
  for (const line of text.split("\n")) {
    sink(line);
  }
}

/** The moment the invocation began: the one the environment names, or the start of the process. */
function beganAtOf(environment: Environment): number {
  return (
    environment.beganAt ??
    environment.now() - Math.round(process.uptime() * 1000)
  );
}

/** The checks run makes before its first chunk: Node and the compiled contracts, and forge and anvil when a cell on the local node is selected. */
function checksOfRun(ask: RunAsk): readonly CheckName[] {
  const onTheLocalNode = selectsTheLocalNode(
    selectionsAskedFor(
      experimentsAskedFor(ask.experiment),
      ask.ledger,
      ask.only,
      ask.runs,
      ask.warmups,
      ask.confidence,
    ),
  );
  return onTheLocalNode
    ? ["Node", "Foundry", "Contracts"]
    : ["Node", "Contracts"];
}

/** The checks render makes before its first step: Node for the post-processing, and the interpreter of Python and its matplotlib for the steps of Python. */
function checksOfRender(ask: RenderAsk): readonly CheckName[] {
  const ofPython: readonly CheckName[] = ["Python", "matplotlib"];
  return ask.skipPostProcess ? ofPython : ["Node", ...ofPython];
}

/**
 * The checks a subcommand makes before it starts. When one does not pass,
 * their table is written and the sentence that says why nothing ran.
 * Returns whether they pass.
 */
function checksPass(
  names: readonly CheckName[],
  where: Where,
  io: Io,
  environment: Environment,
  refusing: string,
): boolean {
  const rows = checkSetup(
    {
      packageRoot: environment.packageRoot,
      reportDir: where.reportDir,
      python: where.python,
      pathValue: environment.pathValue,
    },
    names,
  );
  if (rows.every((row) => row.passes)) {
    return true;
  }
  writeText(io.out, formatSetupTable(rows));
  io.out("");
  io.err(refusing);
  return false;
}

/**
 * Runs the setup, with the steps it was asked for, and prints what it
 * found. Returns its code: 0 when every check passes, 2 when one does not,
 * and the code of a signal that stopped it.
 */
async function printSetup(
  ask: SetupAsk,
  where: Where,
  io: Io,
  environment: Environment,
): Promise<number> {
  const setup = await runSetup({
    packageRoot: environment.packageRoot,
    reportDir: where.reportDir,
    python: where.python,
    pathValue: environment.pathValue,
    install: ask.install,
    smoke: ask.smoke,
    launch: environment.launch,
    now: environment.now,
    err: io.err,
  });
  if (setup.stopped !== null) {
    io.err(`Stopped: ${setup.stopped}.`);
    return setup.code;
  }
  writeText(io.out, setup.table);
  io.out("");
  if (setup.written) {
    io.out(`The table is in ${setup.file}.`);
  } else {
    // The row of the reports says why the directory cannot be made, and
    // what to run.
    const reports = setup.rows.find((row) => row.name === "Reports");
    io.out(
      `The table could not be written to ${setup.file}: ${reports?.found ?? "the directory of the reports cannot be made"}; ${reports?.toRun ?? "give another directory with --report-dir"}.`,
    );
  }
  return setup.code;
}

/** What the campaign of an invocation is asked for. */
function campaignOf(
  ask: RunAsk,
  where: Where,
  io: Io,
  environment: Environment,
): CampaignOptions {
  return {
    experiments: experimentsAskedFor(ask.experiment),
    reportDir: where.reportDir,
    packageRoot: environment.packageRoot,
    chunkMinutes: ask.chunkMinutes,
    maxHours: ask.maxHours,
    beganAt: beganAtOf(environment),
    ledger: ask.ledger,
    only: ask.only,
    remeasure: ask.remeasure,
    maxLoad: ask.maxLoad,
    warmups: ask.warmups,
    runs: ask.runs,
    confidence: ask.confidence,
    workers: ask.workers,
    cores: ask.cores,
    maxBlocks: ask.maxBlocks,
    maxBatches: ask.maxBatches,
    launch: environment.launch,
    now: environment.now,
    out: io.out,
    err: io.err,
  };
}

/**
 * report: where the experiments stand, as markdown, on the standard
 * output. The state files are read and nothing is started, so there is no
 * check to pass; a state file that is not one the runner wrote is said,
 * and gives the code 2.
 */
function reportCommand(ask: ReportOptions, where: Where, io: Io): number {
  writeText(
    io.out,
    reportStanding({
      experiments: experimentsAskedFor(ask.experiment),
      reportDir: where.reportDir,
      ledger: ask.ledger,
      only: ask.only,
      warmups: ask.warmups,
      runs: ask.runs,
    }),
  );
  io.out("");
  io.out(`The states were read under ${where.reportDir}.`);
  return EXIT.settled;
}

/**
 * clean: the caches of states that anvil kept on the disk, each with what
 * holds it; with --apply, the anvils of the package whose parent is gone
 * are stopped and the directories that nothing holds are removed. There is
 * no check to pass: the subcommand starts no child but `ps`.
 */
async function cleanCommand(
  ask: CleanOptions,
  io: Io,
  environment: Environment,
): Promise<number> {
  const outcome = await cleanCaches({
    places: environment.cachePlaces ?? placesOf(),
    apply: ask.apply,
    run: environment.processes,
    now: environment.now,
  });
  for (const line of outcome.lines) {
    io.out(line);
  }
  const dockerExecutable =
    environment.docker !== undefined
      ? "docker"
      : resolveOnPath("docker", environment.pathValue);
  if (dockerExecutable !== null && outcome.code !== EXIT.refused) {
    const dockerOutcome = cleanDockerLeftovers({
      apply: ask.apply,
      dockerExecutable,
      run: environment.docker,
    });
    for (const line of dockerOutcome.lines) {
      io.out(line);
    }
    if (dockerOutcome.code !== EXIT.settled && outcome.code === EXIT.settled) {
      return dockerOutcome.code;
    }
  }
  return outcome.code;
}

/** Writes where the campaign stands, why it stopped, and where its log and its state are, when they are there. */
function printCampaign(campaign: CampaignOutcome, io: Io): void {
  writeText(io.out, campaign.table);
  io.out("");
  io.out(`Stopped: ${campaign.stopped}`);
  if (existsSync(campaign.logFile)) {
    io.out(`The log is in ${campaign.logFile}.`);
  }
  if (existsSync(campaign.stateFile)) {
    io.out(`The state of the campaign is in ${campaign.stateFile}.`);
  }
}

/**
 * Writes what the steps of the rendering wrote: the files when they wrote
 * any, or that they wrote none when they all ran. A rendering that stopped
 * wrote nothing and says why on the standard error: nothing is added.
 */
function printWritten(result: RenderOutcome, io: Io): void {
  if (result.written.length === 0 && result.code !== EXIT.settled) {
    return;
  }
  io.out("");
  if (result.written.length === 0) {
    io.out("The steps wrote no file.");
    return;
  }
  io.out("The steps wrote:");
  for (const file of result.written) {
    io.out(`  ${file}`);
  }
}

/** run: the checks pass or nothing starts; the campaign, then where it stands. */
async function runCommand(
  ask: RunAsk,
  where: Where,
  io: Io,
  environment: Environment,
): Promise<number> {
  const passes = checksPass(
    checksOfRun(ask),
    where,
    io,
    environment,
    "The setup does not pass, and the campaign does not start: run setup for what to run before it.",
  );
  if (!passes) {
    return EXIT.refused;
  }
  const campaign = await runCampaign(campaignOf(ask, where, io, environment));
  printCampaign(campaign, io);
  return campaign.code;
}

/** render: the steps in their order, then what they wrote. The checks were made before. */
async function renderSteps(
  ask: RenderAsk,
  where: Where,
  io: Io,
  environment: Environment,
): Promise<number> {
  const result = await render({
    packageRoot: environment.packageRoot,
    reportDir: where.reportDir,
    outDir: ask.outDir === undefined ? undefined : path.resolve(ask.outDir),
    python: where.python,
    skipPostProcess: ask.skipPostProcess,
    confidence: ask.confidence,
    node: environment.node,
    now: environment.now,
    out: io.out,
    err: io.err,
  });
  printWritten(result, io);
  return result.code;
}

/** render: the checks pass or nothing starts; then the steps. */
async function renderCommand(
  ask: RenderAsk,
  where: Where,
  io: Io,
  environment: Environment,
): Promise<number> {
  const passes = checksPass(
    checksOfRender(ask),
    where,
    io,
    environment,
    "The setup does not pass, and nothing is rendered: run setup for what to run before it.",
  );
  return passes ? renderSteps(ask, where, io, environment) : EXIT.refused;
}

/** What the subcommand asked for does. */
async function dispatch(
  options: CommandOptions,
  io: Io,
  environment: Environment,
): Promise<number> {
  // clean names no directory of the reports and asks for no interpreter.
  if (options.command === "clean") {
    return cleanCommand(options, io, environment);
  }
  const where: Where = {
    reportDir:
      options.reportDir === undefined
        ? defaultReportDir()
        : path.resolve(options.reportDir),
    python:
      "python" in options && options.python !== undefined
        ? path.resolve(options.python)
        : defaultPython(environment.packageRoot),
  };
  switch (options.command) {
    case "setup":
      return printSetup(options, where, io, environment);
    case "run":
      return runCommand(options, where, io, environment);
    case "report":
      return reportCommand(options, where, io);
    case "render":
      return renderCommand(options, where, io, environment);
    case "all": {
      const setup = await printSetup(options, where, io, environment);
      if (setup !== EXIT.settled) {
        return setup;
      }
      const campaign = await runCampaign(
        campaignOf(options, where, io, environment),
      );
      printCampaign(campaign, io);
      // The setup passed its six checks, which are those of the rendering
      // and more.
      return campaign.code === EXIT.settled
        ? renderSteps(options, where, io, environment)
        : campaign.code;
    }
  }
}

/**
 * The command. Arguments that are refused give the reason, the usage and
 * the code 2; a request for help gives the usage and the code 0. An error
 * thrown on the way (a state file that cannot be read, a child that cannot
 * be started) is said, and gives the code 2: nothing ran as asked.
 */
export async function evalCommand(
  argv: readonly string[],
  io: Io,
  environment: Environment = ENVIRONMENT,
): Promise<number> {
  let options: ParsedArguments;
  try {
    options = parseArguments(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      writeText(io.err, error.message);
      return EXIT.refused;
    }
    throw error;
  }
  if (options.help) {
    writeText(io.out, USAGE);
    return EXIT.settled;
  }
  try {
    return await dispatch(options, io, environment);
  } catch (error: unknown) {
    writeText(io.err, error instanceof Error ? error.message : String(error));
    return EXIT.refused;
  }
}
