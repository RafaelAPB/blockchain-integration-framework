/*
 * The child processes of the command
 * (src/test/typescript/experiments/eval-campaign/process.ts): a child whose
 * output is
 * read line by line and handed on as it comes, a command looked for on a
 * PATH, the interpreter of Python, a short process of the checks, and the
 * signals that stop the command, passed on to the child that runs. Then
 * the plain text tables (report.ts), the codes the command ends with
 * (codes.ts) and the directories the tests make (testing/scratch.ts).
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";

import * as codes from "./eval-campaign/codes";
import * as tools from "./eval-campaign/process";
import type { ChildSpec, ProcessResult } from "./eval-campaign/process";
import * as report from "./eval-campaign/report";
import * as scratch from "./eval-campaign/testing/scratch";

const PACKAGE_ROOT = path.resolve(__dirname, "../../../..");

// The directories the tests of this file made are removed once they are
// over, whether they passed or failed.
afterAll(() => scratch.removeScratchDirectories());

/** A script of Node in a directory of the test, runnable with the Node of the test. */
function script(directory: string, name: string, body: string): string {
  const file = path.join(directory, name);
  writeFileSync(file, `${body}\n`);
  return file;
}

/** Starts the Node of the test with a line of code. */
function nodeOf(
  body: string,
  spec: Partial<ChildSpec> = {},
): Promise<ProcessResult> {
  return tools.startChild({
    command: process.execPath,
    prefix: ["-e", body],
    args: [],
    cwd: os.tmpdir(),
    onLine: () => undefined,
    ...spec,
  }).result;
}

/** Resolves once the condition holds, looked at every ten milliseconds; fails when it does not within the time given. */
async function until(condition: () => boolean, ms = 5_000): Promise<void> {
  const startedMs = Date.now();
  while (!condition()) {
    if (Date.now() - startedMs > ms) {
      throw new Error("the condition did not come to hold in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("A child of the command", () => {
  it("has its output read line by line, and handed over as it is complete", async () => {
    const handed: string[] = [];
    const result = await nodeOf(
      "console.log('first'); console.error('then'); process.stdout.write('last, with no end of line');",
      { onLine: (stream, line) => handed.push(`${stream}: ${line}`) },
    );
    expect(handed).toEqual([
      "stdout: first",
      "stderr: then",
      "stdout: last, with no end of line",
    ]);
    expect(result).toMatchObject({
      exitCode: 0,
      signal: null,
      stdout: ["first", "last, with no end of line"],
      stderr: ["then"],
    });
  });

  it("reads a line of Windows as one line, without its return of carriage", async () => {
    const result = await nodeOf("process.stdout.write('a\\r\\nb\\r\\n')");
    expect(result.stdout).toEqual(["a", "b"]);
  });

  it("is told apart by the code it exits with, and by the signal that ends it", async () => {
    const exited = await nodeOf("process.exit(7)");
    expect(exited).toMatchObject({ exitCode: 7, signal: null });

    const child = tools.startChild({
      command: process.execPath,
      prefix: ["-e", "setInterval(() => undefined, 1_000)"],
      args: [],
      cwd: os.tmpdir(),
      onLine: () => undefined,
    });
    child.stop("SIGKILL");
    expect(await child.result).toMatchObject({
      exitCode: null,
      signal: "SIGKILL",
    });
  });

  it("is rejected when it cannot be started, with what the system said", async () => {
    const directory = scratch.makeScratchDirectory("process");
    await expect(
      nodeOf("0", { command: path.join(directory, "no-such-command") }),
    ).rejects.toThrow(/no-such-command could not be started/);
  });

  it("hands a line over as the child prints it, not once the child is over", async () => {
    const directory = scratch.makeScratchDirectory("process");
    // The child prints a line, then waits for a file that the test writes
    // once it has the line. Were the line handed over only once the child
    // is over, the child would wait for nothing, give up, and say so.
    const go = path.join(directory, "go");
    const file = script(
      directory,
      "waits.js",
      [
        'const fs = require("node:fs");',
        'console.log("first");',
        `const go = ${JSON.stringify(go)};`,
        "const end = Date.now() + 10_000;",
        "const wait = () => {",
        '  if (fs.existsSync(go)) { console.log("the file is there"); }',
        '  else if (Date.now() > end) { console.log("gave up waiting"); process.exit(3); }',
        "  else { setTimeout(wait, 5); }",
        "};",
        "wait();",
      ].join("\n"),
    );
    const handed: string[] = [];
    const result = await tools.startChild({
      command: process.execPath,
      prefix: [file],
      args: [],
      cwd: directory,
      onLine: (_stream, line) => {
        handed.push(line);
        if (line === "first") {
          writeFileSync(go, "go\n");
        }
      },
    }).result;
    expect(handed).toEqual(["first", "the file is there"]);
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: ["first", "the file is there"],
    });
  });

  it("is measured with the clock the command was given", async () => {
    let now = 1_000;
    const result = await nodeOf("0", {
      now: () => {
        now += 250;
        return now;
      },
    });
    expect(result.durationMs).toBeGreaterThan(0);
    expect(result.durationMs % 250).toBe(0);
  });

  it("runs with the arguments of its launch before those of the call, in the directory given", async () => {
    const directory = scratch.makeScratchDirectory("process");
    const file = script(
      directory,
      "echo.js",
      "console.log(process.argv.slice(2).join(' ') + ' @ ' + process.cwd());",
    );
    const result = await nodeOf("0", {
      prefix: [file, "--from-the-launch"],
      args: ["--a", "1", "two words"],
      cwd: directory,
    });
    // The working directory is given as the system resolves it: a symbolic
    // link on the way is not kept.
    expect(result.stdout).toEqual([
      `--from-the-launch --a 1 two words @ ${realpathSync(directory)}`,
    ]);
  });

  it("is given the environment of the command, and what is added to it", async () => {
    process.env.ARES_EVAL_BUN_TEST = "of the command";
    try {
      const result = await nodeOf(
        "console.log(process.env.ARES_EVAL_BUN_TEST, process.env.ARES_EVAL_BUN_ADDED)",
        { env: { ARES_EVAL_BUN_ADDED: "added" } },
      );
      expect(result.stdout).toEqual(["of the command added"]);
    } finally {
      delete process.env.ARES_EVAL_BUN_TEST;
    }
  });
});

describe("The signals that stop the command", () => {
  /** A child that prints a line once it listens to SIGTERM, ignores it, and runs until it is ended. */
  const ignoring =
    "process.on('SIGTERM', () => console.log('SIGTERM ignored')); console.log('listening'); setInterval(() => undefined, 1_000);";

  it("are the two a terminal sends and the one a supervisor sends, with a grace period of five seconds", () => {
    expect(tools.STOP_SIGNALS).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
    expect(tools.SIGNAL_GRACE_MS).toBe(5_000);
  });

  it("are passed on to the child that runs, and the first is remembered", async () => {
    const source = new EventEmitter();
    const watch = tools.watchSignals(source, 2_000);
    try {
      const child = tools.startChild({
        command: process.execPath,
        prefix: ["-e", "setInterval(() => undefined, 1_000)"],
        args: [],
        cwd: os.tmpdir(),
        onLine: () => undefined,
      });
      watch.guard(child);
      source.emit("SIGTERM");
      expect(watch.received()).toBe("SIGTERM");
      expect(await child.result).toMatchObject({
        exitCode: null,
        signal: "SIGTERM",
      });
      // A later signal does not replace the first.
      source.emit("SIGINT");
      expect(watch.received()).toBe("SIGTERM");
    } finally {
      watch.stop();
    }
  });

  it("end a child that ignores the signal: it is killed once the grace period is over", async () => {
    const source = new EventEmitter();
    const watch = tools.watchSignals(source, 300);
    try {
      const lines: string[] = [];
      const child = tools.startChild({
        command: process.execPath,
        prefix: ["-e", ignoring],
        args: [],
        cwd: os.tmpdir(),
        onLine: (_stream, line) => lines.push(line),
      });
      watch.guard(child);
      await until(() => lines.includes("listening"));
      source.emit("SIGTERM");
      const result = await child.result;
      // The child said it ignored the signal, and was killed all the same.
      expect(lines).toContain("SIGTERM ignored");
      expect(result).toMatchObject({ exitCode: null, signal: "SIGKILL" });
    } finally {
      watch.stop();
    }
  });

  it("reach a child guarded after they came: it is sent the signal at once", async () => {
    const source = new EventEmitter();
    const watch = tools.watchSignals(source, 2_000);
    try {
      source.emit("SIGINT");
      const child = tools.startChild({
        command: process.execPath,
        prefix: ["-e", "setInterval(() => undefined, 1_000)"],
        args: [],
        cwd: os.tmpdir(),
        onLine: () => undefined,
      });
      watch.guard(child);
      expect(await child.result).toMatchObject({
        exitCode: null,
        signal: "SIGINT",
      });
    } finally {
      watch.stop();
    }
  });

  it("kill the child at once when a second one comes", async () => {
    const source = new EventEmitter();
    const watch = tools.watchSignals(source, 60_000);
    try {
      const lines: string[] = [];
      const child = tools.startChild({
        command: process.execPath,
        prefix: ["-e", ignoring],
        args: [],
        cwd: os.tmpdir(),
        onLine: (_stream, line) => lines.push(line),
      });
      watch.guard(child);
      await until(() => lines.includes("listening"));
      source.emit("SIGTERM");
      await until(() => lines.includes("SIGTERM ignored"));
      // The grace period is a minute: only the second signal ends the child.
      source.emit("SIGINT");
      expect(await child.result).toMatchObject({
        exitCode: null,
        signal: "SIGKILL",
      });
    } finally {
      watch.stop();
    }
  });

  it("no longer reach the child once it is released, and the listeners are taken off", async () => {
    const source = new EventEmitter();
    const watch = tools.watchSignals(source, 2_000);
    const child = tools.startChild({
      command: process.execPath,
      prefix: ["-e", "setTimeout(() => console.log('not stopped'), 300)"],
      args: [],
      cwd: os.tmpdir(),
      onLine: () => undefined,
    });
    watch.guard(child);
    watch.release(child);
    source.emit("SIGTERM");
    watch.stop();
    for (const signal of tools.STOP_SIGNALS) {
      expect(source.listenerCount(signal)).toBe(0);
    }
    // The child was released before the signal: it ends as it would have.
    expect(await child.result).toMatchObject({ exitCode: 0, signal: null });
  });
});

describe("A short process of the checks", () => {
  it("is run to its end, and what it printed is given as one text per stream", () => {
    expect(
      tools.capture(process.execPath, [
        "-e",
        "console.log('out'); console.error('err'); process.exit(3)",
      ]),
    ).toEqual({
      exitCode: 3,
      signal: null,
      stdout: "out\n",
      stderr: "err\n",
      timedOut: false,
    });
  });

  it("is one that timed out when it had not ended within the time given, and was ended for it", () => {
    expect(
      tools.captureWithin(300)(process.execPath, [
        "-e",
        "setTimeout(() => undefined, 60_000)",
      ]),
    ).toMatchObject({ exitCode: null, timedOut: true });
    expect(
      tools.captureWithin(300)(process.execPath, [
        "-e",
        "console.log('quick')",
      ]),
    ).toEqual({
      exitCode: 0,
      signal: null,
      stdout: "quick\n",
      stderr: "",
      timedOut: false,
    });
    // The time a check gives is twenty seconds.
    expect(tools.CAPTURE_TIMEOUT_MS).toBe(20_000);
  });

  it("is one that ended with no code when it cannot run", () => {
    expect(
      tools.capture(path.join(os.tmpdir(), "no-such-command"), []),
    ).toMatchObject({ exitCode: null, stdout: "", stderr: "" });
  });

  it("has its first line with something in it read", () => {
    expect(tools.firstLineOf("  \n second line  \n\n")).toBe("second line");
    expect(tools.firstLineOf("\n \n")).toBe("");
  });
});

describe("A command looked for on a PATH", () => {
  const directory = scratch.makeScratchDirectory("path");
  const first = path.join(directory, "first");
  const second = path.join(directory, "second");
  mkdirSync(first);
  mkdirSync(second);
  writeFileSync(path.join(first, "runnable"), "#!/bin/sh\n");
  chmodSync(path.join(first, "runnable"), 0o755);
  writeFileSync(path.join(first, "plain"), "not runnable\n");
  writeFileSync(path.join(second, "plain"), "#!/bin/sh\n");
  chmodSync(path.join(second, "plain"), 0o755);
  writeFileSync(path.join(second, "runnable"), "#!/bin/sh\n");
  chmodSync(path.join(second, "runnable"), 0o755);

  it("stands in the first directory of the PATH that holds it as a file that can run", () => {
    expect(
      tools.resolveOnPath("runnable", `${first}${path.delimiter}${second}`),
    ).toBe(path.join(first, "runnable"));
    expect(
      tools.resolveOnPath("plain", `${first}${path.delimiter}${second}`),
    ).toBe(path.join(second, "plain"));
    expect(
      tools.resolveOnPath("absent", `${first}${path.delimiter}${second}`),
    ).toBeNull();
    expect(tools.resolveOnPath("runnable", undefined)).toBeNull();
  });

  it("is looked for under its name alone: no suffix is added to it", () => {
    // A file named as another system names its commands is not the command.
    writeFileSync(path.join(first, "runnable.cmd"), "#!/bin/sh\n");
    chmodSync(path.join(first, "runnable.cmd"), 0o755);
    expect(tools.resolveOnPath("runnable.cmd", first)).toBe(
      path.join(first, "runnable.cmd"),
    );
    writeFileSync(path.join(second, "only-suffixed.exe"), "#!/bin/sh\n");
    chmodSync(path.join(second, "only-suffixed.exe"), 0o755);
    expect(tools.resolveOnPath("only-suffixed", second)).toBeNull();
  });

  it("is never looked for in the working directory: an empty directory of the PATH is passed over", () => {
    // A file that can run stands in the working directory, and the PATH
    // is one empty directory, which POSIX reads as the working directory.
    const working = scratch.makeScratchDirectory("path-working");
    writeFileSync(path.join(working, "runnable"), "#!/bin/sh\n");
    chmodSync(path.join(working, "runnable"), 0o755);
    const before = process.cwd();
    process.chdir(working);
    try {
      expect(tools.resolveOnPath("runnable", path.delimiter)).toBeNull();
      expect(tools.resolveOnPath("runnable", "")).toBeNull();
    } finally {
      process.chdir(before);
    }
  });

  it("is a file that can run: a directory, a file without the right, or no file is not one", () => {
    expect(tools.isExecutableFile(path.join(first, "runnable"))).toBe(true);
    expect(tools.isExecutableFile(path.join(first, "plain"))).toBe(false);
    expect(tools.isExecutableFile(first)).toBe(false);
    expect(tools.isExecutableFile(path.join(directory, "absent"))).toBe(false);
  });
});

describe("The interpreter of Python and the scripts of TypeScript", () => {
  it("the environment of Python stands two directories above the package", () => {
    expect(
      tools.defaultPython(
        path.join(
          os.tmpdir(),
          "worktree",
          "packages",
          "cactus-plugin-ares-migration",
        ),
      ),
    ).toBe(
      path.join(os.tmpdir(), "worktree", "local", "venv", "bin", "python"),
    );
  });

  it("a script of TypeScript runs with Node, transpiled as it is loaded", () => {
    expect(tools.nodeLaunch("scripts/eval/run-experiment.ts")).toEqual({
      command: "node",
      prefix: [
        "-r",
        "ts-node/register/transpile-only",
        "scripts/eval/run-experiment.ts",
      ],
    });
  });

  it("the lines of Python reach the log as they are printed, unless the environment of the command says otherwise", () => {
    // The environment is read as the module loads, as the command starts:
    // a copy of the module is loaded for each environment.
    const ofTheCommand = process.env.PYTHONUNBUFFERED;
    try {
      const environmentOf = (
        value: string | undefined,
      ): Readonly<Record<string, string>> => {
        if (value === undefined) {
          delete process.env.PYTHONUNBUFFERED;
        } else {
          process.env.PYTHONUNBUFFERED = value;
        }
        let loaded: typeof tools | undefined;
        jest.isolateModules(() => {
          loaded = jest.requireActual<typeof tools>("./eval-campaign/process");
        });
        return (loaded as typeof tools).PYTHON_ENV;
      };
      expect(environmentOf(undefined)).toEqual({ PYTHONUNBUFFERED: "1" });
      expect(environmentOf("0")).toEqual({ PYTHONUNBUFFERED: "0" });
    } finally {
      if (ofTheCommand === undefined) {
        delete process.env.PYTHONUNBUFFERED;
      } else {
        process.env.PYTHONUNBUFFERED = ofTheCommand;
      }
    }
  });
});

describe("A table of the command", () => {
  it("aligns the columns, two spaces apart, with a rule under its head", () => {
    expect(
      report.formatTable(
        ["Check", "Found"],
        [
          ["Node", "24.22.1"],
          ["Foundry", "x"],
        ],
      ),
    ).toBe(
      [
        "Check    Found",
        "-------  -------",
        "Node     24.22.1",
        "Foundry  x",
      ].join("\n"),
    );
  });

  it("stands the numbers of a column on the right", () => {
    expect(
      report.formatTable(
        ["Cells", "Done", "Title"],
        [
          ["190", "42", "Cost by state size"],
          ["6", "3", "Oracle"],
        ],
        { right: [0, 1] },
      ),
    ).toBe(
      [
        "Cells  Done  Title",
        "-----  ----  ------------------",
        "  190    42  Cost by state size",
        "    6     3  Oracle",
      ].join("\n"),
    );
  });

  it("gives a short row empty cells, and leaves no space at the end of a line", () => {
    const table = report.formatTable(["A", "B", "C"], [["only"], ["x", "y"]]);
    expect(table.split("\n")).toEqual([
      "A     B  C",
      "----  -  -",
      "only",
      "x     y",
    ]);
  });

  it("leaves the cells of a row past the head out", () => {
    expect(report.formatTable(["A"], [["one", "two"]]).split("\n")).toEqual([
      "A",
      "---",
      "one",
    ]);
  });

  it("is its head and its rule when there is no row", () => {
    expect(report.formatTable(["Experiment", "Cells"], [])).toBe(
      "Experiment  Cells\n----------  -----",
    );
  });
});

describe("The codes the command ends with", () => {
  it("are those of the contract, in this order of gravity", () => {
    expect(codes.EXIT).toEqual({
      settled: 0,
      cellFailed: 1,
      refused: 2,
      ledgerBlocked: 3,
      budgetSpent: 4,
      // The one code the campaign goes on from: a chunk ends with it, and
      // the command itself ends with the code of what stopped it.
      sweepSuspended: 5,
    });
  });

  it("the code of a signal is the one a shell gives: 128 and the number of the signal", () => {
    expect(codes.exitOfSignal("SIGINT")).toBe(130);
    expect(codes.exitOfSignal("SIGKILL")).toBe(137);
    expect(codes.exitOfSignal("SIGTERM")).toBe(143);
    expect(codes.exitOfSignal("SIGHUP")).toBe(129);
    expect(codes.exitOfSignal("not a signal the system knows")).toBe(128);
  });
});

describe("A moment as the command names it", () => {
  it("is in ISO 8601 form, to the millisecond, in UTC", () => {
    expect(report.formatTime(Date.UTC(2026, 11, 5, 14, 3, 22, 123))).toBe(
      "2026-12-05T14:03:22.123Z",
    );
  });
});

describe("The directories of the tests", () => {
  it("are made under the temporary directory of the system, each under a name of its own", () => {
    const first = scratch.makeScratchDirectory("scratch-made");
    const second = scratch.makeScratchDirectory("scratch-made");
    for (const directory of [first, second]) {
      expect(path.dirname(directory)).toBe(path.resolve(os.tmpdir()));
      expect(path.basename(directory)).toMatch(/^ares-eval-bun-scratch-made-/);
      expect(statSync(directory).isDirectory()).toBe(true);
    }
    expect(second).not.toBe(first);
  });

  it("are removed together, and a directory that was not remembered stays", () => {
    const remembered = scratch.makeScratchDirectory("scratch-removed");
    // A directory made in another way than through the module: the
    // removal does not touch it until a test remembers it.
    const unremembered = path.join(
      os.tmpdir(),
      `ares-eval-bun-scratch-unremembered-${String(process.pid)}-${String(Date.now())}`,
    );
    mkdirSync(unremembered);
    try {
      scratch.removeScratchDirectories();
      expect(existsSync(remembered)).toBe(false);
      expect(existsSync(unremembered)).toBe(true);
      // What was removed is forgotten: a second removal has nothing to do.
      expect(() => scratch.removeScratchDirectories()).not.toThrow();
    } finally {
      scratch.rememberScratchDirectory(unremembered);
    }
  });

  it("are the only ones removed: a directory elsewhere, or named otherwise, is refused", () => {
    const refused = (directory: string): void => {
      expect(() => scratch.rememberScratchDirectory(directory)).toThrow(
        /is not a directory of the tests/,
      );
    };
    // Under the directory of the package, named as the tests name theirs.
    refused(path.join(PACKAGE_ROOT, "ares-eval-bun-elsewhere"));
    // Under the temporary directory of the system, named otherwise.
    refused(path.join(os.tmpdir(), "not-of-the-tests"));
    // Under a directory of the tests, not directly under the one of the
    // system.
    refused(
      path.join(os.tmpdir(), "ares-eval-bun-outer", "ares-eval-bun-inner"),
    );
  });
});
