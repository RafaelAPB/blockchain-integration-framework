/*
 * The rendering of what the campaign measured: the post-processing of the
 * reports into tables of CSV (scripts/eval/post-process.ts), the
 * extrapolation of the cost (scripts/eval/extrapolate.py), then the two
 * entry points of Python, which draw from the tables alone: the figures
 * (render-figures.py) and the tables of the paper (render-tables.py).
 *
 * Each step runs in the foreground, and what it prints is handed on as it
 * prints it. A step that fails ends the rendering with the code 2, the
 * code of the step kept in the sentence: the codes of the command say
 * what became of the work, and a step has codes of its own (a trace of
 * Python ends with 1, which the command gives for a cell that failed). A
 * step whose script is absent is refused, with its path. A step that
 * ends with 0 is a success whatever it skipped, as it names what it
 * skipped in its index. A directory that holds no report and no table is
 * refused before a step runs.
 *
 * A signal that stops the command is passed on to the step that runs; the
 * rendering then ends with the code of the signal. A signal that ends a
 * step without having reached the command is a failure of the step.
 *
 * When the steps are over, the paths they wrote are listed: a file is one
 * of them when it changed under the directory of the reports, or under
 * the directory of the output, while a step ran.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { EXPERIMENTS } from "../utils/experiments";
import { stateFileName, SUPERSEDED_DIRECTORY } from "../utils/eval-runner";
import { CAMPAIGN_STATE_FILE, POST_PROCESS_SCRIPT } from "./campaign";
import { EXIT, exitOfSignal } from "./codes";
import {
  Launch,
  NODE,
  PYTHON_ENV,
  ProcessResult,
  SignalSource,
  startChild,
  watchSignals,
} from "./process";
import { HARDWARE_FILE } from "./hardware";
import { SETUP_FILE } from "./setup";

/** The script of the extrapolation, relative to the package. */
export const EXTRAPOLATE_SCRIPT = "scripts/eval/extrapolate.py";

/** The entry point of the figures, relative to the package. */
export const RENDER_FIGURES_SCRIPT = "scripts/eval/render-figures.py";

/** The entry point of the tables of the paper, relative to the package. */
export const RENDER_TABLES_SCRIPT = "scripts/eval/render-tables.py";

/**
 * The files of JSON in the directory of the reports that are no report:
 * the state of the campaign and the table of the setup, which this
 * command writes, and the states of the experiments, which the runner
 * writes. A file being written whole under a temporary name ends with
 * .partial, and is no report either.
 */
const NOT_A_REPORT: ReadonlySet<string> = new Set<string>([
  CAMPAIGN_STATE_FILE,
  SETUP_FILE,
  HARDWARE_FILE,
  ...EXPERIMENTS.map((experiment) => stateFileName(experiment.number)),
]);

/** What the rendering was asked for. */
export interface RenderOptions {
  readonly packageRoot: string;
  readonly reportDir: string;
  /** Where the figures and the tables go; the renderers decide (D/output) when undefined. */
  readonly outDir: string | undefined;
  /** The interpreter of Python the entry points run with. */
  readonly python: string;
  readonly skipPostProcess: boolean;
  readonly confidence?: number;
  /** How Node is started, before the script of the post-processing; Node as the package runs its scripts when omitted. */
  readonly node?: Launch;
  /** The clock, in milliseconds since the epoch; Date.now when omitted. */
  readonly now?: () => number;
  /** Where a signal that stops the command reaches it; the process when omitted. */
  readonly signals?: SignalSource;
  /** How long a step that was sent a signal is given to end, in milliseconds; the grace period of the process module when omitted. */
  readonly signalGraceMs?: number;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
}

/** What became of an invocation of the rendering. */
export interface RenderOutcome {
  /** The code the command ends with: 0, 2, or the code of a signal that reached the command. */
  readonly code: number;
  /** The paths the steps wrote, absolute, from the smallest to the largest. */
  readonly written: readonly string[];
}

/** A step of the rendering. */
export interface Step {
  /** What the step is, as a sentence names it: the figures, the post-processing. */
  readonly name: string;
  /** How the step is started, before its script. */
  readonly launch: Launch;
  /** The script of the step, then what it is asked. */
  readonly args: readonly string[];
  /** The script of the package the step runs, relative to it. */
  readonly script: string;
  /** True of a step that runs with the interpreter of Python. */
  readonly withPython: boolean;
}

/** The files directly in a directory, by their name; none when the directory is not there, or is a file. */
function filesIn(directory: string): readonly string[] {
  let entries: readonly string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return [];
  }
  return entries.filter((name) => {
    try {
      return statSync(path.join(directory, name)).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Whether a directory holds something to render: a report, or a table of
 * CSV under csv/. A report is a file of JSON directly in the directory
 * that this command and the runner did not write there; what a report
 * holds, the post-processing and the renderers decide. What a remeasure
 * set aside under superseded/ is in no table and in no figure: only the
 * files directly in the directory count.
 */
export function holdsSomethingToRender(reportDir: string): boolean {
  const reports = filesIn(reportDir).filter(
    (name) =>
      name.endsWith(".json") &&
      !NOT_A_REPORT.has(name) &&
      !/^experiment-\d+-worker-\d+-state\.json$/.test(name),
  );
  const tables = filesIn(path.join(reportDir, "csv")).filter((name) =>
    name.endsWith(".csv"),
  );
  return reports.length > 0 || tables.length > 0;
}

/** The files under a directory, at every depth, that changed since a moment; none when the directory is not there. What was set aside under superseded/ is not walked: nothing reads it. */
export function filesChangedUnder(
  directory: string,
  sinceMs: number,
): readonly string[] {
  if (!existsSync(directory)) {
    return [];
  }
  const changed: string[] = [];
  const walk = (at: string): void => {
    let entries: readonly string[];
    try {
      entries = readdirSync(at);
    } catch {
      return;
    }
    for (const name of entries) {
      const file = path.join(at, name);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(file);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        if (name !== SUPERSEDED_DIRECTORY) {
          walk(file);
        }
      } else if (stats.isFile() && stats.mtimeMs >= sinceMs) {
        changed.push(file);
      }
    }
  };
  walk(directory);
  return changed;
}

/** The steps of the rendering for one invocation, in the order they run. */
export function stepsOf(options: RenderOptions): readonly Step[] {
  const out = options.outDir === undefined ? [] : ["--out-dir", options.outDir];
  const conf =
    options.confidence === undefined
      ? []
      : ["--confidence", String(options.confidence)];
  const withPython = (
    name: string,
    script: string,
    asked: readonly string[],
  ): Step => ({
    name,
    launch: { command: options.python, prefix: [] },
    args: [script, ...asked],
    script,
    withPython: true,
  });
  return [
    ...(options.skipPostProcess
      ? []
      : [
          {
            name: "the post-processing",
            launch: options.node ?? NODE,
            args: [
              POST_PROCESS_SCRIPT,
              "--report-dir",
              options.reportDir,
              ...conf,
            ],
            script: POST_PROCESS_SCRIPT,
            withPython: false,
          },
        ]),
    withPython("the extrapolation", EXTRAPOLATE_SCRIPT, [
      "--report-dir",
      options.reportDir,
      ...conf,
    ]),
    withPython("the figures", RENDER_FIGURES_SCRIPT, [
      "--report-dir",
      options.reportDir,
      ...out,
      ...conf,
    ]),
    withPython("the tables of the paper", RENDER_TABLES_SCRIPT, [
      "--report-dir",
      options.reportDir,
      ...out,
      ...conf,
    ]),
  ];
}

/** Runs the rendering, step after step, and lists what the steps wrote. */
export async function render(options: RenderOptions): Promise<RenderOutcome> {
  const now = options.now ?? Date.now;
  const out = options.out ?? (() => undefined);
  const err = options.err ?? (() => undefined);
  const reportDir = path.resolve(options.reportDir);
  const outDir =
    options.outDir === undefined ? undefined : path.resolve(options.outDir);
  const written = new Set<string>();
  const outcome = (code: number): RenderOutcome => ({
    code,
    written: [...written].sort(),
  });

  if (!holdsSomethingToRender(reportDir)) {
    err(
      `the directory of the reports, ${reportDir}, holds no report and no table: there is nothing to render. Run the campaign first: bun run scripts/eval-bun/eval.ts run --report-dir ${reportDir}`,
    );
    return outcome(EXIT.refused);
  }

  const watch = watchSignals(options.signals, options.signalGraceMs);
  try {
    for (const step of stepsOf({ ...options, reportDir, outDir })) {
      const script = path.join(options.packageRoot, step.script);
      if (!existsSync(script)) {
        err(
          `${step.script} is not there: ${step.name} cannot run. Its path: ${script}`,
        );
        return outcome(EXIT.refused);
      }
      const stepStartedMs = now();
      const child = startChild({
        ...step.launch,
        args: step.args,
        cwd: options.packageRoot,
        env: step.withPython ? PYTHON_ENV : undefined,
        now,
        onLine: (stream, line) => (stream === "stdout" ? out(line) : err(line)),
      });
      watch.guard(child);
      let result: ProcessResult;
      try {
        result = await child.result;
      } finally {
        watch.release(child);
      }
      for (const directory of [reportDir, outDir]) {
        if (directory !== undefined) {
          for (const file of filesChangedUnder(directory, stepStartedMs)) {
            written.add(file);
          }
        }
      }
      const received = watch.received();
      if (result.signal !== null) {
        err(
          `the signal ${result.signal} ended ${step.name} as it runs; the rendering stops here.`,
        );
        return outcome(
          received === null ? EXIT.refused : exitOfSignal(received),
        );
      }
      if (result.exitCode !== 0) {
        err(
          `${step.name} ended with the code ${String(result.exitCode)}; the rendering stops here.`,
        );
        return outcome(EXIT.refused);
      }
      if (received !== null) {
        err(
          `the rendering is stopped by ${received}, after ${step.name} ended`,
        );
        return outcome(exitOfSignal(received));
      }
    }
    return outcome(EXIT.settled);
  } finally {
    watch.stop();
  }
}
