/*
 * The child processes of the command: the runner of a chunk, a step of the
 * installation, the smoke cell, the post-processing, a renderer. Each is
 * started in the foreground and its output is read line by line, so that
 * a line of a child reaches the log and the terminal as the child prints
 * it. Nothing is kept running behind the command: a child that the command
 * no longer wants is ended with a signal, and the command waits for it.
 *
 * A signal that stops the command is passed on to the child that runs
 * (watchSignals below): the child is given a short time to end, and is
 * killed when it has not.
 *
 * The module runs under Node as under Bun, with the built-in modules of
 * Node alone.
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/**
 * How a process is started: its executable and the arguments that come before
 * those of a call.
 */
export interface Launch {
  readonly command: string;
  readonly prefix: readonly string[];
}

/**
 * What became of a process: its exit code when it exited, the signal that ended
 * it otherwise. One of the two is null.
 */
export interface ProcessEnd {
  readonly exitCode: number | null;
  readonly signal: string | null;
}

/** What a process printed, line by line, and how long it ran. */
export interface ProcessResult extends ProcessEnd {
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
  readonly durationMs: number;
}

/** What a short process answered: a version, the presence of a module. */
export interface Captured extends ProcessEnd {
  readonly stdout: string;
  readonly stderr: string;
  /** True when the process had not ended when the time given to it was spent, and was ended for it. */
  readonly timedOut: boolean;
}

/**
 * Runs a process to its end and hands back what it printed. The checks of the
 * setup take it as a parameter, so that a test can answer in its place.
 */
export type Run = (command: string, args: readonly string[]) => Captured;

/** A line of a child, with the stream it came from. */
export type LineSink = (stream: "stdout" | "stderr", line: string) => void;

/**
 * What starts a child: its launch, the arguments of the call, where it runs,
 * and what receives its lines.
 */
export interface ChildSpec extends Launch {
  readonly args: readonly string[];
  readonly cwd: string;
  /**
   * Added to the environment of the command; a variable named here replaces the
   * one of the command.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly onLine: LineSink;
  /** The clock, in milliseconds since the epoch; Date.now when omitted. */
  readonly now?: () => number;
}

/** A child that runs: what it comes to, and the way to end it. */
export interface Child {
  /**
   * What the child came to. It is rejected when the child could not be started.
   */
  readonly result: Promise<ProcessResult>;
  /** Ends the child with a signal. */
  readonly stop: (signal: NodeJS.Signals) => void;
}

/**
 * The streams of a child: nothing is written to its standard input, and both of
 * its outputs are read.
 */
const STDIO: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];

/**
 * Starts a child and reads its output line by line until it ends. Every
 * line is handed to the sink as it is complete, and kept by stream for
 * when the child is over. A line with no end of line at the end of the
 * output is a line of its own.
 */
export function startChild(spec: ChildSpec): Child {
  const now = spec.now ?? Date.now;
  const startedMs = now();
  const stdout: string[] = [];
  const stderr: string[] = [];
  const argv = [...spec.prefix, ...spec.args];
  const mergedEnv: Record<string, string | undefined> = {
    ...process.env,
    ...spec.env,
  };
  if (
    spec.command === "node" &&
    !(mergedEnv.NODE_OPTIONS ?? "").includes("--max-old-space-size=")
  ) {
    mergedEnv.NODE_OPTIONS = [
      mergedEnv.NODE_OPTIONS,
      "--max-old-space-size=8192",
    ]
      .filter((part): part is string => Boolean(part && part.trim() !== ""))
      .join(" ");
  }
  const child = spawn(spec.command, argv, {
    cwd: spec.cwd,
    env: mergedEnv,
    stdio: STDIO,
  });
  let settled = false;
  let resolveEnd: (end: ProcessResult) => void = () => undefined;
  let rejectEnd: (error: Error) => void = () => undefined;
  const result = new Promise<ProcessResult>((resolve, reject) => {
    resolveEnd = resolve;
    rejectEnd = reject;
  });
  const read = (
    stream: NodeJS.ReadableStream,
    keep: (line: string) => void,
  ): void => {
    let rest = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const parts = `${rest}${chunk}`.split("\n");
      rest = parts.pop() ?? "";
      for (const part of parts) {
        keep(withoutCarriageReturn(part));
      }
    });
    stream.on("end", () => {
      if (rest !== "") {
        keep(withoutCarriageReturn(rest));
        rest = "";
      }
    });
  };
  read(child.stdout, (line) => {
    stdout.push(line);
    spec.onLine("stdout", line);
  });
  read(child.stderr, (line) => {
    stderr.push(line);
    spec.onLine("stderr", line);
  });
  child.once("error", (error: NodeJS.ErrnoException) => {
    if (settled) {
      return;
    }
    settled = true;
    rejectEnd(
      new Error(`${spec.command} could not be started: ${error.message}`),
    );
  });
  child.once("close", (exitCode, signal) => {
    if (settled) {
      return;
    }
    settled = true;
    resolveEnd({
      exitCode,
      signal,
      stdout,
      stderr,
      durationMs: now() - startedMs,
    });
  });
  return {
    result,
    stop: (signal) => {
      child.kill(signal);
    },
  };
}

/** A line without its return of carriage, which a process may write before its end of line. */
function withoutCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/**
 * How long a process of the checks may take, in milliseconds: a version is
 * printed at once, and a process that prints none is one that hangs.
 */
export const CAPTURE_TIMEOUT_MS = 20_000;

/**
 * Runs a process to its end within a time, and hands back what it printed,
 * as one text per stream. A process that has not ended when the time is
 * spent is ended with a signal, and is said to have timed out.
 */
export function captureWithin(timeoutMs: number): Run {
  return (command, args) => {
    const done = spawnSync(command, [...args], {
      encoding: "utf8",
      timeout: timeoutMs,
    });
    const error = done.error as NodeJS.ErrnoException | undefined;
    return {
      exitCode: done.status,
      signal: done.signal,
      stdout: done.stdout ?? "",
      stderr: done.stderr ?? "",
      timedOut:
        error?.code === "ETIMEDOUT" ||
        (done.status === null && done.signal !== null),
    };
  };
}

/** Runs a process to its end, within the time a check gives it. */
export const capture: Run = captureWithin(CAPTURE_TIMEOUT_MS);

/** The first line with something in it, of a text; empty when there is none. */
export function firstLineOf(text: string): string {
  const line = text.split("\n").find((entry) => entry.trim() !== "");
  return line === undefined ? "" : line.trim();
}

/** Whether a file is there and can be run: a file, and one that the process may execute. */
export function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) {
      return false;
    }
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a command stands on a PATH: the first directory of it that holds
 * the command as a file that can be run, as an absolute path; null when
 * none does. An empty directory of the PATH is the working directory, and
 * is passed over: a command is run from where the PATH says, never from
 * where the command happens to stand.
 */
export function resolveOnPath(
  command: string,
  pathValue: string | undefined,
): string | null {
  const directories = (pathValue ?? "")
    .split(path.delimiter)
    .filter((directory) => directory !== "");
  for (const directory of directories) {
    const file = path.resolve(directory, command);
    if (isExecutableFile(file)) {
      return file;
    }
  }
  return null;
}

/**
 * The interpreter of the environment of Python of the campaign: local/venv at
 * the root of the worktree, which is two directories above the package.
 */
export function defaultPython(packageRoot: string): string {
  return path.resolve(
    packageRoot,
    "..",
    "..",
    "local",
    "venv",
    "bin",
    "python",
  );
}

/**
 * Node as the scripts of TypeScript of the package are run: transpiled as
 * they are loaded and never type-checked, as the scripts of package.json
 * run them. It is the process the validation runs measured in.
 */
export const NODE: Launch = {
  command: "node",
  prefix: ["-r", "ts-node/register/transpile-only"],
};

/**
 * The launch of a script of TypeScript of the package: Node, and the script
 * after what precedes it.
 */
export function nodeLaunch(script: string): Launch {
  return { command: NODE.command, prefix: [...NODE.prefix, script] };
}

/**
 * The environment a process of Python is given: its lines reach the log as it
 * prints them, unless the environment of the command already says otherwise.
 */
export const PYTHON_ENV: Readonly<Record<string, string>> = {
  PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED ?? "1",
};

/**
 * The signals that stop the command: the two a terminal sends, and the one a
 * supervisor sends.
 */
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** A signal that stops the command. */
export type StopSignal = (typeof STOP_SIGNALS)[number];

/**
 * Where a signal that stops the command reaches it; the process of the
 * command, unless a test gives an emitter of its own. A signal reaches its
 * listener with no argument: the listener knows the signal it listens for.
 */
export interface SignalSource {
  on(event: StopSignal, listener: () => void): unknown;
  off(event: StopSignal, listener: () => void): unknown;
}

/**
 * How long a child that was sent a signal is given to end, in milliseconds,
 * before it is killed: a child may be busy and end a moment after it is
 * told to, and one that ignores the signal is killed.
 */
export const SIGNAL_GRACE_MS = 5_000;

/**
 * The watch of the signals that stop the command, over the children it
 * starts one after the other. The first signal is remembered, and every
 * child guarded from then on receives it; a second kills the child at
 * once.
 */
export interface SignalWatch {
  /** The first signal that reached the command since the watch began, when one did. */
  received(): StopSignal | null;
  /**
   * From now on the child receives the signal: at once when one already
   * reached the command, as one comes otherwise. It is killed when it has
   * not ended after the grace period.
   */
  guard(child: Child): void;
  /** The child is no longer guarded: it ended, or the command no longer waits for it. */
  release(child: Child): void;
  /** Takes the listeners off. */
  stop(): void;
}

/** The watch of the signals that stop the command, on the source they reach it by; told when the first one comes, when a callback is given. */
export function watchSignals(
  source: SignalSource = process,
  graceMs: number = SIGNAL_GRACE_MS,
  onReceived?: (signal: StopSignal) => void,
): SignalWatch {
  let received: StopSignal | null = null;
  let guarded: Child | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  const clearKill = (): void => {
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };
  const send = (signal: StopSignal): void => {
    if (guarded === null) {
      return;
    }
    guarded.stop(signal);
    clearKill();
    killTimer = setTimeout(() => {
      killTimer = null;
      guarded?.stop("SIGKILL");
    }, graceMs);
  };
  const listeners = STOP_SIGNALS.map((signal) => {
    const listener = (): void => {
      if (received !== null) {
        // A second signal: the child is killed at once.
        clearKill();
        guarded?.stop("SIGKILL");
        return;
      }
      received = signal;
      onReceived?.(signal);
      send(signal);
    };
    return [signal, listener] as const;
  });
  for (const [signal, listener] of listeners) {
    source.on(signal, listener);
  }
  return {
    received: () => received,
    guard: (child) => {
      guarded = child;
      if (received !== null) {
        send(received);
      }
    },
    release: (child) => {
      if (guarded === child) {
        guarded = null;
        clearKill();
      }
    },
    stop: () => {
      for (const [signal, listener] of listeners) {
        source.off(signal, listener);
      }
      clearKill();
      guarded = null;
    },
  };
}
