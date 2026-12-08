/*
 * The rendering (eval-campaign/render.ts) against fake renderers in a fake
 * package: a post-processing that writes the tables of CSV, an
 * extrapolation, a renderer of the figures and one of the tables that
 * write a file and say so, each ending as a file tells it to. The tests
 * prove the order of the steps, what each is asked, what is listed as
 * written, and when the rendering stops: a script that is absent, a step
 * that exits with a code of its own, a directory that holds nothing to
 * render, a signal that reaches the command.
 */

import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { CAMPAIGN_STATE_FILE } from "../eval-campaign/campaign";
import {
  EXTRAPOLATE_SCRIPT,
  RENDER_FIGURES_SCRIPT,
  RENDER_TABLES_SCRIPT,
  RenderOptions,
  Step,
  filesChangedUnder,
  holdsSomethingToRender,
  render,
  stepsOf,
} from "../eval-campaign/render";
import {
  FakePackage,
  makeFakePackage,
} from "../eval-campaign/testing/fake-package";
import {
  makeScratchDirectory,
  removeScratchDirectories,
} from "../eval-campaign/testing/scratch";
import { SETUP_FILE } from "../eval-campaign/setup";

// The directories the tests of this file made are removed once they are
// over, whether they passed or failed.
afterAll(() => removeScratchDirectories());

/** A moment before any file of the tests. */
const LONG_AGO = new Date("2020-01-01T00:00:00.000Z");

/** The three signals that stop the command. */
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** The name of a report, as a cell of the campaign writes one. */
const A_REPORT = "besu-to-fabric-token-H100-K0-C10-N4-Q3.json";

/**
 * Puts a report in the directory of the reports of the fake: a file of JSON,
 * dated from before, so that it is never listed as written by a step.
 */
function withAReport(fake: FakePackage): string {
  mkdirSync(fake.reportDir, { recursive: true });
  const report = path.join(fake.reportDir, A_REPORT);
  writeFileSync(report, "{}\n");
  utimesSync(report, LONG_AGO, LONG_AGO);
  return report;
}

/** Tells a step of the fake how to end, by a file it reads. */
const exitWith = (fake: FakePackage, step: string, code: number): void =>
  writeFileSync(path.join(fake.worktree, "calls", `${step}.exit`), `${code}\n`);

/** The names of the steps that ran, in their order. */
const stepsRan = (fake: FakePackage): readonly string[] =>
  fake.renderCalls().map((call) => call.split(" ")[0] as string);

/** Runs the rendering on the fake package, with what it was asked for. */
function renderThe(
  fake: FakePackage,
  asked: Partial<RenderOptions> = {},
): ReturnType<typeof render> {
  return render({
    packageRoot: fake.root,
    reportDir: fake.reportDir,
    outDir: undefined,
    python: fake.python,
    skipPostProcess: false,
    node: fake.plainNode,
    ...asked,
  });
}

/**
 * Puts in the fake a post-processing that says it began and then does not
 * end by itself. It ends on SIGTERM as the system makes it, or handles
 * SIGTERM itself: it goes on though the signal reached it, or it ends
 * with the code 0 as the signal tells it to.
 */
const TERM_DEFAULT = "default";
const TERM_IGNORED = "ignored";
const TERM_HANDLED = "handled";

function slowPostProcess(
  fake: FakePackage,
  onTerm: typeof TERM_DEFAULT | typeof TERM_IGNORED | typeof TERM_HANDLED,
): void {
  fake.write(
    path.join("scripts", "eval", "post-process.ts"),
    [
      onTerm === TERM_HANDLED
        ? 'process.on("SIGTERM", () => { console.log("the post-processing: ends as the signal tells it to"); process.exit(0); });'
        : "",
      onTerm === TERM_IGNORED ? 'process.on("SIGTERM", () => undefined);' : "",
      'console.log("the post-processing: began");',
      "setInterval(() => undefined, 1_000);",
    ].join("\n"),
  );
}

describe("The rendering", () => {
  describe("runs its steps in their order, each with what it was asked", () => {
    it("the post-processing, the extrapolation, the figures, and the tables of the paper", async () => {
      const fake = makeFakePackage("render-all");
      withAReport(fake);
      const out: string[] = [];
      const err: string[] = [];

      const result = await renderThe(fake, {
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });

      expect(result.code).toBe(0);
      expect(fake.renderCalls()).toEqual([
        `post-process --report-dir ${fake.reportDir}`,
        `extrapolation --report-dir ${fake.reportDir} --out-dir `,
        `figures --report-dir ${fake.reportDir} --out-dir `,
        `tables --report-dir ${fake.reportDir} --out-dir `,
      ]);
      // What the steps printed on the standard output, in their order.
      expect(out).toEqual([
        `The tables are in ${path.join(fake.reportDir, "csv")}.`,
        "extrapolation: drawn, one panel skipped for lack of data",
        "figures: drawn, one panel skipped for lack of data",
        "tables: drawn, one panel skipped for lack of data",
      ]);
      expect(err).toEqual([
        "extrapolation: a note on the standard error",
        "figures: a note on the standard error",
        "tables: a note on the standard error",
      ]);
    });

    it("lists what the steps wrote: the tables, the extrapolation, the figures and the tables of the paper", async () => {
      const fake = makeFakePackage("render-written");
      const report = withAReport(fake);

      const result = await renderThe(fake);

      const under = (relative: string): string =>
        path.join(fake.reportDir, relative);
      expect(result.written).toEqual(
        [
          under("csv/calls.csv"),
          under("csv/cells.csv"),
          under("csv/events.csv"),
          under("csv/exit.csv"),
          under("csv/receipts.csv"),
          under("csv/runs.csv"),
          under("extrapolation.csv"),
          under("output/figures/data/frame-cost-a.csv"),
          under("output/figures/frame-cost.pdf"),
          under("output/figures/index.md"),
          under("output/tables/cells.md"),
          under("output/tables/cells.tex"),
          under("output/tables/index.md"),
        ].sort(),
      );
      // The report that was there is not one of them.
      expect(result.written).not.toContain(report);
    });

    it("hands the directory of the output to the two renderers, and to them alone", async () => {
      const fake = makeFakePackage("render-out-dir");
      withAReport(fake);
      const outDir = path.join(fake.worktree, "the-paper");

      const result = await renderThe(fake, { outDir });

      expect(result.code).toBe(0);
      expect(fake.renderCalls()).toEqual([
        `post-process --report-dir ${fake.reportDir}`,
        `extrapolation --report-dir ${fake.reportDir} --out-dir `,
        `figures --report-dir ${fake.reportDir} --out-dir ${outDir}`,
        `tables --report-dir ${fake.reportDir} --out-dir ${outDir}`,
      ]);
      // Every file of the figures and of the tables is under the directory
      // of the output, and nothing else is: the tables of the post-processing
      // and the extrapolation stay under the directory of the reports.
      const under = (directory: string, relative: string): string =>
        path.join(directory, relative);
      expect(result.written).toEqual(
        [
          under(fake.reportDir, "csv/calls.csv"),
          under(fake.reportDir, "csv/cells.csv"),
          under(fake.reportDir, "csv/events.csv"),
          under(fake.reportDir, "csv/exit.csv"),
          under(fake.reportDir, "csv/receipts.csv"),
          under(fake.reportDir, "csv/runs.csv"),
          under(fake.reportDir, "extrapolation.csv"),
          under(outDir, "figures/data/frame-cost-a.csv"),
          under(outDir, "figures/frame-cost.pdf"),
          under(outDir, "figures/index.md"),
          under(outDir, "tables/cells.md"),
          under(outDir, "tables/cells.tex"),
          under(outDir, "tables/index.md"),
        ].sort(),
      );
    });

    it("does not write the tables again with --skip-post-process, and goes on with the rest", async () => {
      const fake = makeFakePackage("render-skip");
      withAReport(fake);

      const result = await renderThe(fake, { skipPostProcess: true });

      expect(result.code).toBe(0);
      expect(stepsRan(fake)).toEqual(["extrapolation", "figures", "tables"]);
      expect(
        result.written.some((file) =>
          file.startsWith(path.join(fake.reportDir, "csv")),
        ),
      ).toBe(false);
    });

    it("renders a directory that holds tables alone when the tables are not written again", async () => {
      const fake = makeFakePackage("render-tables-alone");
      mkdirSync(path.join(fake.reportDir, "csv"), { recursive: true });
      writeFileSync(
        path.join(fake.reportDir, "csv", "runs.csv"),
        "cell,ledger\n",
      );

      const result = await renderThe(fake, { skipPostProcess: true });

      expect(result.code).toBe(0);
      expect(fake.renderCalls()).toHaveLength(3);
    });
  });

  describe("stops with the code 2", () => {
    it("when the script of a renderer is not there, naming its path, and runs no step after it", async () => {
      const fake = makeFakePackage("render-absent", {
        renderers: ["extrapolate.py", "render-tables.py"],
      });
      withAReport(fake);
      const err: string[] = [];

      const result = await renderThe(fake, { err: (line) => err.push(line) });

      expect(result.code).toBe(2);
      expect(err.at(-1)).toBe(
        `${RENDER_FIGURES_SCRIPT} is not there: the figures cannot run. Its path: ${path.join(fake.root, RENDER_FIGURES_SCRIPT)}`,
      );
      expect(stepsRan(fake)).toEqual(["post-process", "extrapolation"]);
    });

    it("when the script of the extrapolation is not there: it is a step like the others", async () => {
      const fake = makeFakePackage("render-no-extrapolation", {
        renderers: ["render-figures.py", "render-tables.py"],
      });
      withAReport(fake);
      const err: string[] = [];

      const result = await renderThe(fake, { err: (line) => err.push(line) });

      expect(result.code).toBe(2);
      expect(err.at(-1)).toBe(
        `${EXTRAPOLATE_SCRIPT} is not there: the extrapolation cannot run. Its path: ${path.join(fake.root, EXTRAPOLATE_SCRIPT)}`,
      );
      expect(stepsRan(fake)).toEqual(["post-process"]);
      // What ran before is written all the same.
      expect(result.written).toContain(
        path.join(fake.reportDir, "csv", "runs.csv"),
      );
    });

    it("when a renderer exits with 2, and runs no step after it", async () => {
      const fake = makeFakePackage("render-exits-2");
      withAReport(fake);
      exitWith(fake, "figures", 2);
      const err: string[] = [];

      const result = await renderThe(fake, { err: (line) => err.push(line) });

      expect(result.code).toBe(2);
      expect(err.at(-1)).toBe(
        "the figures ended with the code 2; the rendering stops here.",
      );
      expect(stepsRan(fake)).toEqual([
        "post-process",
        "extrapolation",
        "figures",
      ]);
      // What ran before is written all the same.
      expect(result.written).toContain(
        path.join(fake.reportDir, "extrapolation.csv"),
      );
    });

    it.each([
      ["figures", "the figures", 1],
      ["tables", "the tables of the paper", 7],
    ])(
      "when %s ends with the code %i: the code is kept in the sentence, and is never the code of the command",
      async (step, name, code) => {
        const fake = makeFakePackage("render-own-code");
        withAReport(fake);
        exitWith(fake, step, code);
        const err: string[] = [];

        const result = await renderThe(fake, {
          err: (line) => err.push(line),
        });

        expect(result.code).toBe(2);
        expect(err.at(-1)).toBe(
          `${name} ended with the code ${String(code)}; the rendering stops here.`,
        );
        expect(stepsRan(fake).at(-1)).toBe(step);
      },
    );

    it("when the post-processing exits with 2, before any entry point of Python runs", async () => {
      const fake = makeFakePackage("render-post-process-2");
      withAReport(fake);
      exitWith(fake, "post-process", 2);
      const err: string[] = [];

      const result = await renderThe(fake, { err: (line) => err.push(line) });

      expect(result.code).toBe(2);
      expect(err.at(-1)).toBe(
        "the post-processing ended with the code 2; the rendering stops here.",
      );
      expect(stepsRan(fake)).toEqual(["post-process"]);
    });

    it("before any step runs, for a directory that holds no report and no table", async () => {
      const fake = makeFakePackage("render-nothing");
      mkdirSync(fake.reportDir, { recursive: true });
      writeFileSync(
        path.join(fake.reportDir, "a-note.txt"),
        "nothing of a cell\n",
      );
      const err: string[] = [];
      const out: string[] = [];

      const result = await renderThe(fake, {
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });

      expect(result.code).toBe(2);
      expect(result.written).toEqual([]);
      expect(err).toEqual([
        `the directory of the reports, ${fake.reportDir}, holds no report and no table: there is nothing to render. Run the campaign first: bun run scripts/eval-bun/eval.ts run --report-dir ${fake.reportDir}`,
      ]);
      expect(out).toEqual([]);
      expect(fake.renderCalls()).toEqual([]);
    });

    it("for a directory that is not there at all", async () => {
      const fake = makeFakePackage("render-absent-dir");
      const absent = path.join(fake.worktree, "no-such-directory");

      const result = await renderThe(fake, {
        reportDir: absent,
        skipPostProcess: true,
      });

      expect(result.code).toBe(2);
      expect(existsSync(absent)).toBe(false);
      expect(fake.renderCalls()).toEqual([]);
    });
  });

  describe("passes a signal that reaches the command on to the step that runs", () => {
    it("the step is ended, and the rendering stops with the code of the signal: no step follows", async () => {
      const fake = makeFakePackage("render-signal");
      withAReport(fake);
      slowPostProcess(fake, TERM_DEFAULT);
      const signals = new EventEmitter();
      const said: string[] = [];

      const result = await renderThe(fake, {
        signals,
        out: (line) => {
          said.push(line);
          if (line === "the post-processing: began") {
            signals.emit("SIGTERM");
          }
        },
        err: (line) => said.push(line),
      });

      expect(result.code).toBe(143);
      expect(said.at(-1)).toBe(
        "the signal SIGTERM ended the post-processing as it runs; the rendering stops here.",
      );
      expect(fake.renderCalls()).toEqual([]);
      expect(result.written).toEqual([]);
      for (const listened of SIGNALS) {
        expect(signals.listenerCount(listened)).toBe(0);
      }
    });

    it("a step that handles the signal itself, and ends with the code 0: the rendering stops all the same", async () => {
      const fake = makeFakePackage("render-signal-handled");
      withAReport(fake);
      slowPostProcess(fake, TERM_HANDLED);
      const signals = new EventEmitter();
      const said: string[] = [];

      const result = await renderThe(fake, {
        signals,
        out: (line) => {
          said.push(line);
          if (line === "the post-processing: began") {
            signals.emit("SIGTERM");
          }
        },
        err: (line) => said.push(line),
      });

      expect(result.code).toBe(143);
      expect(said.at(-2)).toBe(
        "the post-processing: ends as the signal tells it to",
      );
      expect(said.at(-1)).toBe(
        "the rendering is stopped by SIGTERM, after the post-processing ended",
      );
      expect(fake.renderCalls()).toEqual([]);
    });

    it("a step that does not end on the signal passed on is killed after the grace period", async () => {
      const fake = makeFakePackage("render-signal-ignored");
      withAReport(fake);
      slowPostProcess(fake, TERM_IGNORED);
      const signals = new EventEmitter();
      const said: string[] = [];

      const result = await renderThe(fake, {
        signals,
        signalGraceMs: 300,
        out: (line) => {
          said.push(line);
          if (line === "the post-processing: began") {
            signals.emit("SIGTERM");
          }
        },
        err: (line) => said.push(line),
      });

      expect(result.code).toBe(143);
      expect(said.at(-1)).toBe(
        "the signal SIGKILL ended the post-processing as it runs; the rendering stops here.",
      );
      expect(fake.renderCalls()).toEqual([]);
    });

    it("a signal that ends a step without having reached the command is a failure of the step", async () => {
      const fake = makeFakePackage("render-signal-own");
      withAReport(fake);
      // The post-processing ends itself with a signal.
      fake.write(
        path.join("scripts", "eval", "post-process.ts"),
        'console.log("the post-processing: began"); process.kill(process.pid, "SIGKILL");\n',
      );
      const said: string[] = [];

      const result = await renderThe(fake, { err: (line) => said.push(line) });

      expect(result.code).toBe(2);
      expect(said.at(-1)).toBe(
        "the signal SIGKILL ended the post-processing as it runs; the rendering stops here.",
      );
      expect(fake.renderCalls()).toEqual([]);
    });
  });

  describe("cannot run what it is told to run", () => {
    it("the interpreter of Python that is not there", async () => {
      const fake = makeFakePackage("render-no-python");
      withAReport(fake);

      await expect(
        renderThe(fake, {
          python: path.join(fake.worktree, "no-such-python"),
          skipPostProcess: true,
        }),
      ).rejects.toThrow(/no-such-python could not be started/);
    });
  });

  describe("is told its steps", () => {
    it("four in their order, three when the tables are not written again", () => {
      const fake = makeFakePackage("render-steps");
      const of = (skipPostProcess: boolean): readonly Step[] =>
        stepsOf({
          packageRoot: fake.root,
          reportDir: "/tmp/reports",
          outDir: "/tmp/paper",
          python: fake.python,
          skipPostProcess,
          node: fake.plainNode,
        });
      const steps = of(false);
      expect(steps.map((step) => step.name)).toEqual([
        "the post-processing",
        "the extrapolation",
        "the figures",
        "the tables of the paper",
      ]);
      expect(steps.map((step) => step.withPython)).toEqual([
        false,
        true,
        true,
        true,
      ]);
      // The post-processing is a script of TypeScript: Node before it, as
      // the rendering was told to start Node.
      expect(steps[0]).toEqual({
        name: "the post-processing",
        launch: { command: process.execPath, prefix: [] },
        args: ["scripts/eval/post-process.ts", "--report-dir", "/tmp/reports"],
        script: "scripts/eval/post-process.ts",
        withPython: false,
      });
      expect(steps[1]?.args).toEqual([
        EXTRAPOLATE_SCRIPT,
        "--report-dir",
        "/tmp/reports",
      ]);
      expect(steps[2]?.args).toEqual([
        RENDER_FIGURES_SCRIPT,
        "--report-dir",
        "/tmp/reports",
        "--out-dir",
        "/tmp/paper",
      ]);
      expect(steps[3]?.args).toEqual([
        RENDER_TABLES_SCRIPT,
        "--report-dir",
        "/tmp/reports",
        "--out-dir",
        "/tmp/paper",
      ]);
      expect(steps[2]?.launch).toEqual({ command: fake.python, prefix: [] });
      expect(of(true).map((step) => step.name)).toEqual([
        "the extrapolation",
        "the figures",
        "the tables of the paper",
      ]);
      // Node as the package runs its scripts when the rendering is told
      // none.
      expect(
        stepsOf({
          packageRoot: fake.root,
          reportDir: "/tmp/reports",
          outDir: undefined,
          python: fake.python,
          skipPostProcess: false,
        })[0]?.launch,
      ).toEqual({
        command: "node",
        prefix: ["-r", "ts-node/register/transpile-only"],
      });
    });
  });

  describe("looks at the directory of the reports", () => {
    it("as holding something to render with a file of JSON or a table of CSV, and not otherwise", () => {
      const directory = makeScratchDirectory("render-look");
      mkdirSync(path.join(directory, "csv"));
      expect(holdsSomethingToRender(directory)).toBe(false);
      writeFileSync(path.join(directory, "a-note.txt"), "nothing of a cell\n");
      expect(holdsSomethingToRender(directory)).toBe(false);
      writeFileSync(path.join(directory, "csv", "runs.csv"), "cell,ledger\n");
      expect(holdsSomethingToRender(directory)).toBe(true);
      mkdirSync(path.join(directory, "nested"));
      expect(holdsSomethingToRender(path.join(directory, "nested"))).toBe(
        false,
      );
      writeFileSync(path.join(directory, "nested", "a.manifest.json"), "{}\n");
      expect(holdsSomethingToRender(path.join(directory, "nested"))).toBe(true);
      expect(
        holdsSomethingToRender(path.join(directory, "no-such-directory")),
      ).toBe(false);
    });

    it("the state of the campaign, the table of the setup, the states of the runner and a file being written are no report", () => {
      const directory = makeScratchDirectory("render-look-state");
      for (const name of [
        CAMPAIGN_STATE_FILE,
        SETUP_FILE,
        "experiment-1-state.json",
        "experiment-2-state.json",
        "experiment-3-state.json",
        "experiment-4-state.json",
        `${CAMPAIGN_STATE_FILE}.partial`,
        "experiment-1-state.json.partial",
        `${A_REPORT}.partial`,
      ]) {
        writeFileSync(path.join(directory, name), "{}\n");
      }

      expect(holdsSomethingToRender(directory)).toBe(false);

      writeFileSync(path.join(directory, A_REPORT), "{}\n");
      expect(holdsSomethingToRender(directory)).toBe(true);
    });

    it("and a directory where a campaign only wrote its own files is refused before any step runs", async () => {
      const fake = makeFakePackage("render-campaign-alone");
      mkdirSync(fake.reportDir, { recursive: true });
      writeFileSync(
        path.join(fake.reportDir, CAMPAIGN_STATE_FILE),
        '{"schemaVersion": 2}\n',
      );
      writeFileSync(
        path.join(fake.reportDir, "experiment-1-state.json"),
        '{"cells": []}\n',
      );
      writeFileSync(path.join(fake.reportDir, SETUP_FILE), "{}\n");
      writeFileSync(path.join(fake.reportDir, "campaign.log"), "a line\n");
      const err: string[] = [];

      const result = await renderThe(fake, { err: (line) => err.push(line) });

      expect(result.code).toBe(2);
      expect(err).toEqual([
        `the directory of the reports, ${fake.reportDir}, holds no report and no table: there is nothing to render. Run the campaign first: bun run scripts/eval-bun/eval.ts run --report-dir ${fake.reportDir}`,
      ]);
      expect(fake.renderCalls()).toEqual([]);
    });

    it("and lists the files under a directory that changed since a moment, at every depth", () => {
      const directory = makeScratchDirectory("render-changed");
      mkdirSync(path.join(directory, "deeper"));
      const before = path.join(directory, "before.txt");
      const after = path.join(directory, "deeper", "after.txt");
      writeFileSync(before, "before\n");
      utimesSync(before, LONG_AGO, LONG_AGO);
      const since = Date.now() - 1_000;
      writeFileSync(after, "after\n");
      expect(filesChangedUnder(directory, since)).toEqual([after]);
      expect(filesChangedUnder(directory, Date.now() + 60_000)).toEqual([]);
      expect(
        filesChangedUnder(path.join(directory, "no-such-directory"), since),
      ).toEqual([]);
    });
  });
});
