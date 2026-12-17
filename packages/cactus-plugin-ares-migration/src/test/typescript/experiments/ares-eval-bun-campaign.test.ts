/*
 * The campaign (eval-campaign/campaign.ts) against a fake runner: a script
 * of Node put in the root of a fake package, where the command looks for
 * the runner, that reads its arguments and ends as a file tells it to,
 * with the codes 0, 1, 2, 3 and 4, with a code of its own, or with a
 * signal. No cell runs here, but in the one test that starts the real
 * runner over a cell that does not exist. The tests prove that the
 * campaign goes on where it must and stops where it must, that it takes
 * up where it stopped, what it writes after every chunk, and what it
 * says.
 */

import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  CAMPAIGN_LOG_FILE,
  CAMPAIGN_STATE_FILE,
  RUNNER_LAUNCH,
  CampaignJournal,
  CampaignOptions,
  CampaignOutcome,
  ExperimentCounts,
  ExperimentJournal,
  chunkArguments,
  countsOf,
  experimentsAskedFor,
  runCampaign,
  selectionsAskedFor,
  selectsTheLocalNode,
  smallestCell,
} from "./eval-campaign/campaign";
import { startChild } from "./eval-campaign/process";
import {
  FAKE_TIME,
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
import {
  CellRecord,
  emptyState,
  ExperimentState,
  RUNNER_SCHEMA_VERSION,
  cellName,
  selectCells,
  stateFileName,
  withSweep,
  workUnitsOf,
} from "./utils/eval-runner";

const PACKAGE_ROOT = path.resolve(__dirname, "../../../..");

// The directories the tests of this file made are removed once they are
// over, whether they passed or failed.
afterAll(() => removeScratchDirectories());

/** The experiment on the cost of the oracle: six cells, three on a ledger. */
const ORACLE = 4;

/** The experiment on the size of the committee. */
const COMMITTEE = 2;

/** The experiment on the cost by state size and by level: 42 cells, 21 on a ledger. */
const STATE = 1;

/** A moment the clocks of the tests start from. */
const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);

/**
 * A clock that stands still: every moment of the campaign is the same, so that
 * a line of the log can be read whole.
 */
const STILL: () => number = () => T0;

/** The moment the still clock names, as the log writes it. */
const STAMP = "[2026-12-05T10:00:00.000Z] ";

/** An ISO 8601 moment, to the millisecond. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The moment the still clock names two hours later, as the log writes it. */
const LATER = "[2026-12-05T12:00:00.000Z] ";

/** An hour, in milliseconds. */
const HOUR = 3_600_000;

/** The cells of an experiment on the simulated pair. */
function onSimulated(experiment: number): readonly CampaignCellVariables[] {
  return selectCells(experimentOf(experiment), { ledger: "simulated" });
}

/** Reads a file of JSON. */
function readJson<T extends object>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** Reads a file as its lines. */
function readLines(file: string): readonly string[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "");
}

/**
 * The command line of a chunk of the fake package on the simulated pair, as the
 * campaign writes it.
 */
function commandOf(fake: FakePackage, experiment: number): string {
  return [
    fake.launch.command,
    ...fake.launch.prefix,
    ...chunkArguments({
      experiment,
      chunkMinutes: 10,
      ledger: "simulated",
      only: undefined,
      reportDir: fake.reportDir,
    }),
  ].join(" ");
}

/** The first line of the log of an invocation, for the options the tests give by default. */
function beginsWith(fake: FakePackage, budget: string): string {
  return `${STAMP}the invocation begins with: run --experiment 4 --ledger simulated --chunk-minutes 10 --report-dir ${fake.reportDir}; ${budget}`;
}

/**
 * Runs the campaign on the fake package, on the simulated pair, with a clock
 * that stands still and began at T0.
 */
function run(
  fake: FakePackage,
  options: Partial<CampaignOptions> = {},
): Promise<CampaignOutcome> {
  return runCampaign({
    experiments: [ORACLE],
    reportDir: fake.reportDir,
    packageRoot: fake.root,
    chunkMinutes: undefined,
    maxHours: undefined,
    beganAt: T0,
    ledger: "simulated",
    only: undefined,
    launch: fake.launch,
    now: STILL,
    ...options,
  });
}

/** The state of the campaign an invocation wrote. */
function journalOf(outcome: CampaignOutcome): CampaignJournal {
  return readJson<CampaignJournal>(outcome.stateFile);
}

/**
 * Where an experiment stands in the state of the campaign an invocation wrote.
 */
function entryOf(
  outcome: CampaignOutcome,
  experiment: number,
): ExperimentJournal {
  const entry = journalOf(outcome).experiments.find(
    (held) => held.experiment === experiment,
  );
  if (entry === undefined) {
    throw new Error(
      `the state of the campaign holds no experiment ${String(experiment)}`,
    );
  }
  return entry;
}

/** Of each chunk of an experiment: its number, the pass it ran in, and the code it ended with. */
function passesOf(
  entry: ExperimentJournal,
): readonly (readonly (number | null)[])[] {
  return entry.chunks.map((chunk) => [chunk.chunk, chunk.pass, chunk.exitCode]);
}

/** The record of a cell of the oracle on the simulated pair. */
function oracleRecord(
  at: number,
  status: "done" | "probed" | "failed" | "too-long",
  error: string | null = null,
): CellRecord {
  return fakeRecord(
    onSimulated(ORACLE)[at] as CampaignCellVariables,
    status,
    error,
  );
}

/** Writes the state of an experiment as the runner leaves it with these records. */
function writeState(
  fake: FakePackage,
  experiment: number,
  cells: readonly CellRecord[],
): void {
  mkdirSync(fake.reportDir, { recursive: true });
  const state: ExperimentState = {
    schemaVersion: RUNNER_SCHEMA_VERSION,
    experiment,
    cells: [...cells],
    sweeps: [],
  };
  writeFileSync(
    path.join(fake.reportDir, stateFileName(experiment)),
    `${JSON.stringify(state, null, 2)}\n`,
  );
}

/** The lines of a table that hold a negative number: none where every count is a count of cells. */
function negativesIn(table: string): readonly string[] {
  return table.split("\n").filter((line) => /-\d/.test(line));
}

describe("The campaign", () => {
  describe("is told what the command takes, and what a chunk is asked", () => {
    it("the runner is started with Node, the process the validation runs measured in", () => {
      expect(RUNNER_LAUNCH).toEqual({
        command: "node",
        prefix: [
          "-r",
          "ts-node/register/transpile-only",
          "scripts/eval/run-experiment.ts",
        ],
      });
    });

    it("the four experiments in order when none, or all, is named; one alone otherwise", () => {
      expect(experimentsAskedFor(undefined)).toEqual([1, 2, 3, 4]);
      expect(experimentsAskedFor("all")).toEqual([1, 2, 3, 4]);
      expect(experimentsAskedFor(COMMITTEE)).toEqual([COMMITTEE]);
    });

    it("the smallest cell is the one whose run does the least work on the simulated pair, without a fault", () => {
      const candidates = [1, 2, 3, 4]
        .flatMap((number) => experimentOf(number).cells)
        .filter(
          (cell) => cell.ledger === "simulated" && cell.fault === undefined,
        );
      const least = Math.min(...candidates.map(workUnitsOf));
      const first = candidates.find((cell) => workUnitsOf(cell) === least);

      const smallest = smallestCell();

      expect(smallest.cell).toEqual(first);
      expect(smallest.experiment).toBe(1);
      // One entry, at packed: the first level of the first grid.
      expect(smallest.cell.contracts).toBe(1);
      expect(smallest.cell.holdersPerContract).toBe(1);
      expect(smallest.cell.migrationGranularity).toBeUndefined();
    });

    it("a chunk is asked as the runner reads it, in the order of its usage", () => {
      expect(
        chunkArguments({
          experiment: ORACLE,
          chunkMinutes: 30,
          ledger: "node",
          only: "digest",
          reportDir: "/tmp/reports",
        }),
      ).toEqual([
        "--experiment",
        "4",
        "--chunk-minutes",
        "30",
        "--ledger",
        "node",
        "--only",
        "digest",
        "--report-dir",
        "/tmp/reports",
      ]);
      expect(
        chunkArguments({
          experiment: 1,
          chunkMinutes: 10,
          ledger: undefined,
          only: undefined,
          reportDir: "/tmp/reports",
        }),
      ).toEqual([
        "--experiment",
        "1",
        "--chunk-minutes",
        "10",
        "--report-dir",
        "/tmp/reports",
      ]);
    });
  });

  describe("starts the launch it asks for, and the real runner answers it", () => {
    it("from the root of the package: a cell that does not exist is refused, and no cell runs", async () => {
      const reportDir = makeScratchDirectory("campaign-real-launch");

      const child = startChild({
        ...RUNNER_LAUNCH,
        args: chunkArguments({
          experiment: ORACLE,
          chunkMinutes: 10,
          ledger: "simulated",
          only: "zzz-no-such-cell",
          reportDir,
        }),
        cwd: PACKAGE_ROOT,
        onLine: () => undefined,
      });
      const result = await child.result;

      expect(result.exitCode).toBe(2);
      expect(result.signal).toBeNull();
      expect(result.stderr.at(-1)).toBe(
        `runChunk: no cell of experiment ${String(ORACLE)} is selected`,
      );
      expect(readdirSync(reportDir)).toEqual([]);
    }, 60_000);
  });

  describe("asks of each experiment what its selection holds, and of none what it does not", () => {
    it("the selection is the runner's reading of the grid, the experiments in their order", () => {
      const selections = selectionsAskedFor(
        [ORACLE, 1],
        "simulated",
        undefined,
      );

      expect(selections.map((selection) => selection.experiment)).toEqual([
        1,
        ORACLE,
      ]);
      expect(selections[1]).toEqual({
        experiment: ORACLE,
        title: "Cost of the oracle by level",
        cells: onSimulated(ORACLE),
      });
    });

    it("a text that holds for the cells of one experiment alone leaves the others with no cell", () => {
      const selections = selectionsAskedFor([1, 2, 3, 4], undefined, "K1000");

      expect(selections.map((selection) => selection.cells.length)).toEqual([
        0, 0, 0, 6,
      ]);
      expect(
        selections[3]?.cells.every((cell) => cellName(cell).includes("K1000")),
      ).toBe(true);
    });

    it("an experiment a cell of which is on the local node asks for forge and anvil", () => {
      expect(
        selectsTheLocalNode(
          selectionsAskedFor([ORACLE], "simulated", undefined),
        ),
      ).toBe(false);
      expect(
        selectsTheLocalNode(selectionsAskedFor([ORACLE], "node", undefined)),
      ).toBe(true);
      expect(
        selectsTheLocalNode(
          selectionsAskedFor([1, 2, 3, 4], undefined, "K1000"),
        ),
      ).toBe(true);
      expect(
        selectsTheLocalNode(
          selectionsAskedFor([1, 2, 3], undefined, undefined),
        ),
      ).toBe(true);
      expect(
        selectsTheLocalNode(
          selectionsAskedFor([1, 2, 3, 4], "simulated", "K1000"),
        ),
      ).toBe(false);
    });

    it("with several experiments asked for and a text that holds for one, that one alone gets chunks; the others are shown with no cell", async () => {
      const fake = makeFakePackage("campaign-one-of-four");
      const k1000 = selectCells(experimentOf(ORACLE), { only: "K1000" });
      expect(k1000).toHaveLength(6);
      fake.plan({ records: fakeRecords(k1000, "done") });

      const outcome = await run(fake, {
        experiments: experimentsAskedFor("all"),
        ledger: undefined,
        only: "K1000",
      });

      expect(outcome.code).toBe(0);
      expect(outcome.stopped).toBe("every experiment asked for is settled.");
      const calls = fake.runnerCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.argv).toEqual(
        chunkArguments({
          experiment: ORACLE,
          chunkMinutes: 10,
          ledger: undefined,
          only: "K1000",
          reportDir: fake.reportDir,
        }),
      );
      expect(
        journalOf(outcome).experiments.map((entry) => [
          entry.experiment,
          entry.counts.selected,
          entry.settled,
          entry.chunks.length,
        ]),
      ).toEqual([
        [1, 0, true, 0],
        [2, 0, true, 0],
        [3, 0, true, 0],
        [4, 6, true, 1],
      ]);
      expect(outcome.table.split("\n")[0]).toBe(
        "4 of 4 experiments settled; 6 of 6 cells done, 0 failed, 0 remaining; 1 chunk in this invocation, 0.0 s.",
      );
    });

    it("a text no cell of any experiment holds refuses the campaign before a chunk, and says what to change", async () => {
      const fake = makeFakePackage("campaign-no-selection-all");
      fake.plan({});

      await expect(
        run(fake, {
          experiments: experimentsAskedFor("all"),
          ledger: undefined,
          only: "zzz-no-such-cell",
        }),
      ).rejects.toThrow(
        "no cell of experiments 1, 2, 3 or 4 is selected by --only zzz-no-such-cell",
      );
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(existsSync(path.join(fake.reportDir, CAMPAIGN_STATE_FILE))).toBe(
        false,
      );
      expect(existsSync(path.join(fake.reportDir, CAMPAIGN_LOG_FILE))).toBe(
        false,
      );
    });

    it("a text no cell of the experiment asked for holds refuses the campaign as well", async () => {
      const fake = makeFakePackage("campaign-no-selection");
      fake.plan({});

      await expect(run(fake, { only: "no-such-text" })).rejects.toThrow(
        `no cell of experiment ${String(ORACLE)} is selected by --only no-such-text`,
      );
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(existsSync(path.join(fake.reportDir, CAMPAIGN_STATE_FILE))).toBe(
        false,
      );
    });

    it("the refusal names every option the selection depends on", async () => {
      const fake = makeFakePackage("campaign-no-selection-ledger");
      fake.plan({});

      await expect(run(fake, { only: "zzz-no-such-cell" })).rejects.toThrow(
        `no cell of experiment ${String(ORACLE)} is selected by --only zzz-no-such-cell and --ledger simulated`,
      );
    });
  });

  describe("counts what remains as the runner does", () => {
    const stateWith = (...cells: readonly CellRecord[]): ExperimentState => ({
      schemaVersion: RUNNER_SCHEMA_VERSION,
      experiment: ORACLE,
      cells: [...cells],
      sweeps: [],
    });
    const counts = (
      state: ExperimentState,
      selected: readonly CampaignCellVariables[] = onSimulated(ORACLE),
    ): ExperimentCounts => countsOf(experimentOf(ORACLE), state, selected);

    it("every selected cell remains when the runner wrote no state", () => {
      expect(counts(stateWith())).toEqual({
        selected: 3,
        done: 0,
        probed: 0,
        failed: 0,
        tooLong: 0,
        remeasured: 0,
        remaining: 3,
      });
    });

    it("a cell measured as its cell asks is done, and no longer remains", () => {
      expect(counts(stateWith(oracleRecord(0, "done")))).toEqual({
        selected: 3,
        done: 1,
        probed: 0,
        failed: 0,
        tooLong: 0,
        remeasured: 0,
        remaining: 2,
      });
    });

    it("a cell on record as done with fewer runs than its cell asks is measured again, and counted so", () => {
      const short: CellRecord = { ...oracleRecord(0, "done"), runs: 3 };
      expect(counts(stateWith(short))).toEqual({
        selected: 3,
        done: 0,
        probed: 0,
        failed: 0,
        tooLong: 0,
        remeasured: 1,
        remaining: 3,
      });
    });

    it("a cell that failed, or whose probe alone ran, remains; one too long is done with for good", () => {
      expect(
        counts(
          stateWith(
            oracleRecord(0, "failed", "boom"),
            oracleRecord(1, "probed"),
            oracleRecord(2, "too-long"),
          ),
        ),
      ).toEqual({
        selected: 3,
        done: 0,
        probed: 1,
        failed: 1,
        tooLong: 1,
        remeasured: 0,
        remaining: 2,
      });
    });

    it("each cell is counted once: done, probed, failed, too long, or measured again", () => {
      const [first, second, third] = onSimulated(
        ORACLE,
      ) as readonly CampaignCellVariables[];
      const short: CellRecord = { ...fakeRecord(first, "done"), runs: 3 };
      const countsOfTheThree = counts(
        stateWith(
          short,
          fakeRecord(second, "probed"),
          fakeRecord(third, "failed"),
        ),
      );
      const counted =
        countsOfTheThree.done +
        countsOfTheThree.probed +
        countsOfTheThree.failed +
        countsOfTheThree.tooLong +
        countsOfTheThree.remeasured;

      expect(countsOfTheThree).toEqual({
        selected: 3,
        done: 0,
        probed: 1,
        failed: 1,
        tooLong: 0,
        remeasured: 1,
        remaining: 3,
      });
      expect(counted).toBe(countsOfTheThree.selected);
    });

    it("counts the selected cells alone", () => {
      const onTheNode = selectCells(experimentOf(ORACLE), { ledger: "node" });
      expect(
        counts(
          stateWith(...fakeRecords(onTheNode, "done")),
          onSimulated(ORACLE),
        ),
      ).toEqual({
        selected: 3,
        done: 0,
        probed: 0,
        failed: 0,
        tooLong: 0,
        remeasured: 0,
        remaining: 3,
      });
    });
  });

  describe("prints counts that are counts of cells, never below zero", () => {
    it("of cells done, probed and not yet reached", async () => {
      const fake = makeFakePackage("campaign-table-probed");
      const cells = onSimulated(STATE);
      expect(cells.length).toBeGreaterThanOrEqual(21);
      // Four cells on record as done, eight as probed alone, the rest not reached.
      writeState(
        fake,
        STATE,
        cells
          .slice(0, 12)
          .map((cell, at) => fakeRecord(cell, at < 4 ? "done" : "probed")),
      );

      // The budget is spent before the first chunk: the table is the state as the campaign read it.
      const outcome = await run(fake, {
        experiments: [STATE],
        maxHours: 1,
        beganAt: T0 - HOUR,
      });

      expect(outcome.code).toBe(4);
      expect(fake.runnerCalls()).toHaveLength(0);
      const remaining = cells.length - 4;
      const [summary, , head, rule, row] = outcome.table.split("\n");
      expect(summary).toBe(
        `0 of 1 experiment settled; 4 of ${cells.length} cells done, 0 failed, ${remaining} remaining; 0 chunks in this invocation, 1.00 h.`,
      );
      expect(head).toMatch(
        /^Experiment {2}Title\s+Cells {2}Done {2}Probed {2}Failed {2}Too long {2}Remaining {2}Settled {2}Chunks {2}Time$/,
      );
      expect(rule).toMatch(/^-+( {2}-+)+$/);
      expect(row).toMatch(
        new RegExp(
          `^1\\s+Cost by state size and by level\\s+${cells.length}\\s+4\\s+8\\s+0\\s+0\\s+${remaining}\\s+no\\s+0\\s+0\\.0 s$`,
        ),
      );
      expect(negativesIn(outcome.table)).toEqual([]);
    });

    it("of cells on record as done with other than what their cells ask, next to probed and failed ones", async () => {
      const fake = makeFakePackage("campaign-table-remeasured");
      const [first, second, third] = onSimulated(
        ORACLE,
      ) as readonly CampaignCellVariables[];
      writeState(fake, ORACLE, [
        { ...fakeRecord(first, "done"), runs: 3 },
        fakeRecord(second, "probed"),
        fakeRecord(third, "failed", "boom"),
      ]);

      const outcome = await run(fake, { maxHours: 1, beganAt: T0 - HOUR });

      expect(outcome.code).toBe(4);
      expect(outcome.stopped).toBe(
        "3 cells remain and the budget of 1 h is spent; run the command again and it takes up where it stopped.",
      );
      expect(outcome.table).toContain(
        "0 of 1 experiment settled; 0 of 3 cells done, 1 failed, 3 remaining; 0 chunks in this invocation, 1.00 h.",
      );
      expect(outcome.table).toMatch(
        /\n4\s+Cost of the oracle by level\s+3\s+0\s+1\s+1\s+0\s+3\s+no\s+0\s+0\.0 s\n/,
      );
      expect(outcome.table).toContain(
        "1 cell of experiment 4 was measured with other than what its cell asks, and is measured again.",
      );
      expect(negativesIn(outcome.table)).toEqual([]);
      expect(entryOf(outcome, ORACLE).counts).toMatchObject({
        selected: 3,
        done: 0,
        probed: 1,
        failed: 1,
        remeasured: 1,
        remaining: 3,
      });
    });
  });

  describe("runs chunk after chunk until every experiment is settled", () => {
    it("stops with the code 0, and writes where the experiment stands", async () => {
      const fake = makeFakePackage("campaign-settle");
      fake.plan(
        {
          records: fakeRecords(onSimulated(ORACLE).slice(0, 1), "done"),
          err: ["a: probing (simulated, 1,000 entries)"],
        },
        {
          records: fakeRecords(onSimulated(ORACLE).slice(1), "done"),
        },
      );

      const outcome = await run(fake);

      expect(outcome.code).toBe(0);
      expect(outcome.stopped).toBe("every experiment asked for is settled.");
      expect(outcome.logFile).toBe(
        path.join(fake.reportDir, CAMPAIGN_LOG_FILE),
      );
      expect(outcome.stateFile).toBe(
        path.join(fake.reportDir, CAMPAIGN_STATE_FILE),
      );

      // Two chunks, each asking the runner what the campaign was asked.
      const calls = fake.runnerCalls();
      const asked = chunkArguments({
        experiment: ORACLE,
        chunkMinutes: 10,
        ledger: "simulated",
        only: undefined,
        reportDir: fake.reportDir,
      });
      expect(calls.map((call) => call.argv)).toEqual([asked, asked]);
      // Each from the root of the package, as the system resolves it.
      expect(calls.map((call) => call.cwd)).toEqual([
        realpathSync(fake.root),
        realpathSync(fake.root),
      ]);

      const journal = journalOf(outcome);
      expect(journal.schemaVersion).toBe(2);
      expect(journal.reportDir).toBe(fake.reportDir);
      expect(journal.experiments).toHaveLength(1);
      const entry = entryOf(outcome, ORACLE);
      expect(entry).toMatchObject({
        experiment: ORACLE,
        title: "Cost of the oracle by level",
        settled: true,
        counts: {
          selected: 3,
          done: 3,
          probed: 0,
          failed: 0,
          tooLong: 0,
          remeasured: 0,
          remaining: 0,
        },
      });
      expect(
        entry.chunks.map((chunk) => [
          chunk.chunk,
          chunk.pass,
          chunk.exitCode,
          chunk.signal,
          chunk.command,
        ]),
      ).toEqual([
        [1, 1, 0, null, commandOf(fake, ORACLE)],
        [2, 1, 0, null, commandOf(fake, ORACLE)],
      ]);
      // Where the experiment stood when each chunk was over.
      expect(
        entry.chunks.map((chunk) => [
          chunk.counts.done,
          chunk.counts.remaining,
        ]),
      ).toEqual([
        [1, 2],
        [3, 0],
      ]);
      for (const chunk of entry.chunks) {
        expect(chunk.startedAt).toMatch(ISO);
        expect(chunk.durationMs).toBeGreaterThanOrEqual(0);
      }
      expect(entry.timeMs).toBe(
        entry.chunks.reduce((sum, chunk) => sum + chunk.durationMs, 0),
      );
      expect(journal.invocations).toHaveLength(1);
      expect(journal.invocations[0]).toMatchObject({
        experiments: [ORACLE],
        code: 0,
        stopped: "every experiment asked for is settled.",
      });
      expect(journal.invocations[0]?.startedAt).toMatch(ISO);
      expect(journal.invocations[0]?.endedAt).toMatch(ISO);

      const [summary, , head, rule, row, , chunksHead] =
        outcome.table.split("\n");
      expect(summary).toBe(
        "1 of 1 experiment settled; 3 of 3 cells done, 0 failed, 0 remaining; 2 chunks in this invocation, 0.0 s.",
      );
      expect(head).toMatch(
        /^Experiment {2}Title\s+Cells {2}Done {2}Probed {2}Failed {2}Too long {2}Remaining {2}Settled {2}Chunks {2}Time$/,
      );
      expect(rule).toMatch(/^-+( {2}-+)+$/);
      expect(row).toMatch(
        /^4\s+Cost of the oracle by level\s+3\s+3\s+0\s+0\s+0\s+0\s+yes\s+2\s+0\.0 s$/,
      );
      expect(chunksHead).toMatch(
        /^Experiment {2}Chunk {2}Started at\s+Duration {2}Ended with$/,
      );
      // The chunks of the invocation, each on a line, right-aligned where they
      // are numbers.
      expect(outcome.table).toMatch(/\n\s+4\s+1\s+\S+\s+0\.0 s\s+the code 0\n/);
      expect(outcome.table).toMatch(/\n\s+4\s+2\s+\S+\s+0\.0 s\s+the code 0$/);
    });

    it("takes the four experiments in order when all is asked", async () => {
      const fake = makeFakePackage("campaign-all");
      fake.plan(
        ...[1, 2, 3, 4].map((number) => ({
          records: fakeRecords(onSimulated(number), "done"),
        })),
      );

      const outcome = await run(fake, {
        experiments: experimentsAskedFor("all"),
      });

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls().map((call) => call.argv[1])).toEqual([
        "1",
        "2",
        "3",
        "4",
      ]);
      const journal = journalOf(outcome);
      expect(journal.experiments.map((entry) => entry.experiment)).toEqual([
        1, 2, 3, 4,
      ]);
      expect(journal.experiments.every((entry) => entry.settled)).toBe(true);
      expect(journal.experiments.map((entry) => entry.chunks.length)).toEqual([
        1, 1, 1, 1,
      ]);
      expect(outcome.table.split("\n")[0]).toMatch(
        /^4 of 4 experiments settled; /,
      );
      expect(journal.invocations[0]?.experiments).toEqual([1, 2, 3, 4]);
    });

    it("asks the next chunk of the experiment that is not settled, whichever it is", async () => {
      const fake = makeFakePackage("campaign-next");
      fake.plan(
        { records: fakeRecords(onSimulated(COMMITTEE), "done") },
        {
          records: fakeRecords(onSimulated(ORACLE).slice(0, 1), "done"),
        },
        {
          records: fakeRecords(onSimulated(ORACLE).slice(1), "done"),
        },
      );

      const outcome = await run(fake, { experiments: [ORACLE, COMMITTEE] });

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls().map((call) => call.argv[1])).toEqual([
        "2",
        "4",
        "4",
      ]);
      expect(
        journalOf(outcome).experiments.map((entry) => [
          entry.experiment,
          entry.chunks.length,
        ]),
      ).toEqual([
        [COMMITTEE, 1],
        [ORACLE, 2],
      ]);
    });

    it("asks no chunk of an experiment the runner settled already", async () => {
      const fake = makeFakePackage("campaign-settled");
      writeState(fake, ORACLE, fakeRecords(onSimulated(ORACLE), "done"));
      fake.plan({});

      const outcome = await run(fake);

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(entryOf(outcome, ORACLE)).toMatchObject({
        experiment: ORACLE,
        settled: true,
        chunks: [],
        counts: { selected: 3, done: 3, remaining: 0 },
      });
    });

    it("reads what remains off the state of the runner, never off its own", async () => {
      const fake = makeFakePackage("campaign-runners-state");
      // A state of the campaign that says the experiment is settled, over
      // a directory where the runner wrote nothing.
      mkdirSync(fake.reportDir, { recursive: true });
      const counts: ExperimentCounts = {
        selected: 3,
        done: 3,
        probed: 0,
        failed: 0,
        tooLong: 0,
        remeasured: 0,
        remaining: 0,
      };
      const journal: CampaignJournal = {
        schemaVersion: 2,
        reportDir: fake.reportDir,
        experiments: [
          {
            experiment: ORACLE,
            title: "Cost of the oracle by level",
            settled: true,
            counts,
            chunks: [],
            timeMs: 0,
          },
        ],
        invocations: [],
      };
      writeFileSync(
        path.join(fake.reportDir, CAMPAIGN_STATE_FILE),
        `${JSON.stringify(journal, null, 2)}\n`,
      );
      fake.plan({
        records: fakeRecords(onSimulated(ORACLE), "done"),
      });

      const outcome = await run(fake);

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(1);
      expect(entryOf(outcome, ORACLE).chunks).toHaveLength(1);
    });

    it("writes its state before the first chunk and after every chunk", async () => {
      const fake = makeFakePackage("campaign-journal");
      fake.plan(
        {
          records: fakeRecords(onSimulated(ORACLE).slice(0, 1), "done"),
        },
        {
          records: fakeRecords(onSimulated(ORACLE).slice(1), "done"),
        },
      );

      const outcome = await run(fake);

      // What the runner found written of the campaign as it was asked, each
      // time.
      const found = fake.journalsAtCalls() as readonly CampaignJournal[];
      expect(found).toHaveLength(2);
      expect(found.map((at) => at.experiments[0]?.chunks.length)).toEqual([
        0, 1,
      ]);
      expect(found.map((at) => at.experiments[0]?.counts.remaining)).toEqual([
        3, 2,
      ]);
      expect(entryOf(outcome, ORACLE).chunks).toHaveLength(2);
    });
  });

  describe("goes on when a cell fails, and stops at once when it cannot go on", () => {
    it("a cell that fails does not stop the other cells, nor the other experiments", async () => {
      const fake = makeFakePackage("campaign-failed-once");
      const failed = onSimulated(ORACLE)[0] as CampaignCellVariables;
      const name = cellName(failed);
      // The experiments are taken in their order: the first three are
      // settled by a chunk each, a cell of the fourth fails, and the chunk
      // that follows takes the cells of the fourth again.
      fake.plan(
        { records: fakeRecords(onSimulated(1), "done") },
        { records: fakeRecords(onSimulated(COMMITTEE), "done") },
        { records: fakeRecords(onSimulated(3), "done") },
        {
          records: [
            fakeRecord(failed, "failed", "the source ledger answered 500"),
          ],
          err: [`${name}: failed, the source ledger answered 500`],
          exit: 1,
        },
        { records: fakeRecords(onSimulated(ORACLE), "done") },
      );
      const said: string[] = [];

      const outcome = await run(fake, {
        experiments: experimentsAskedFor("all"),
        err: (line) => said.push(line),
      });

      expect(outcome.code).toBe(0);
      expect(outcome.stopped).toBe("every experiment asked for is settled.");
      expect(fake.runnerCalls().map((call) => call.argv[1])).toEqual([
        "1",
        "2",
        "3",
        "4",
        "4",
      ]);
      expect(said).toContain(
        `${STAMP}1 cell failed in chunk 1 of experiment ${String(ORACLE)}: ${name}: the source ledger answered 500. The campaign goes on, and tries it once more at the end`,
      );
      expect(passesOf(entryOf(outcome, ORACLE))).toEqual([
        [1, 1, 1],
        [2, 1, 0],
      ]);
      expect(journalOf(outcome).invocations[0]?.code).toBe(0);
    });

    it("a cell that failed in one experiment does not stop the next one: it is tried once more at the end", async () => {
      const fake = makeFakePackage("campaign-failed-then-others");
      const failed = onSimulated(STATE)[0] as CampaignCellVariables;
      fake.plan(
        {
          records: [
            ...fakeRecords(onSimulated(STATE).slice(1), "done"),
            fakeRecord(failed, "failed", "boom"),
          ],
          exit: 1,
        },
        { records: fakeRecords(onSimulated(COMMITTEE), "done") },
        { records: [fakeRecord(failed, "done")] },
      );

      const outcome = await run(fake, { experiments: [STATE, COMMITTEE] });

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls().map((call) => call.argv[1])).toEqual([
        "1",
        "2",
        "1",
      ]);
      expect(
        journalOf(outcome).experiments.map((entry) => [
          entry.experiment,
          ...passesOf(entry),
        ]),
      ).toEqual([
        [STATE, [1, 1, 1], [2, 2, 0]],
        [COMMITTEE, [1, 1, 0]],
      ]);
    });

    it("the cells that failed are tried once more at the end, in a chunk of their own: the code is 0 when they pass", async () => {
      const fake = makeFakePackage("campaign-retried");
      const [first, second, third] = onSimulated(
        ORACLE,
      ) as readonly CampaignCellVariables[];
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
          records: [fakeRecord(second, "done"), fakeRecord(third, "done")],
          say: ["the cells were tried again"],
        },
        // Never taken: each cell is tried once more, and once alone.
        { records: [] },
      );
      const said: string[] = [];

      const outcome = await run(fake, { err: (line) => said.push(line) });

      expect(outcome.code).toBe(0);
      expect(outcome.stopped).toBe("every experiment asked for is settled.");
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(said).toContain(
        `${STAMP}2 cells failed in chunk 1 of experiment ${String(ORACLE)}: ${cellName(second)}: boom; ${cellName(third)}: bang. The campaign goes on, and tries the failed cells once more at the end`,
      );
      expect(said).toContain(
        `${STAMP}chunk 2 of experiment ${String(ORACLE)}, the failed cells tried once more: ${commandOf(fake, ORACLE)}`,
      );
      expect(passesOf(entryOf(outcome, ORACLE))).toEqual([
        [1, 1, 1],
        [2, 2, 0],
      ]);
    });

    it("and the code is 1 when one is still failed, naming the cell and what failed in it", async () => {
      const fake = makeFakePackage("campaign-still-failed");
      const [first, second, third] = onSimulated(
        ORACLE,
      ) as readonly CampaignCellVariables[];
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
        { records: [fakeRecord(third, "done")] },
      );
      const said: string[] = [];

      const outcome = await run(fake, { err: (line) => said.push(line) });

      expect(outcome.code).toBe(1);
      expect(outcome.stopped).toBe(
        `1 cell is still failed after it was tried once more: ${cellName(third)}: bang again.`,
      );
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(said).toContain(
        `${STAMP}1 cell still failed in chunk 2 of experiment ${String(ORACLE)}, which tried it once more: ${cellName(third)}: bang again`,
      );
      expect(passesOf(entryOf(outcome, ORACLE))).toEqual([
        [1, 1, 1],
        [2, 2, 1],
      ]);
      expect(entryOf(outcome, ORACLE).counts).toMatchObject({
        done: 2,
        failed: 1,
        remaining: 1,
      });
      expect(journalOf(outcome).invocations[0]).toMatchObject({
        code: 1,
        stopped: outcome.stopped,
      });
      expect(readLines(outcome.logFile).at(-1)).toBe(
        `${STAMP}the invocation ends with the code 1: ${outcome.stopped}`,
      );
    });

    it("the code is 1 as well when two are still failed: both are named, in their order", async () => {
      const fake = makeFakePackage("campaign-still-failed-twice");
      const [first, second, third] = onSimulated(
        ORACLE,
      ) as readonly CampaignCellVariables[];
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
            fakeRecord(second, "failed", "boom again"),
            fakeRecord(third, "failed", "bang again"),
          ],
          exit: 1,
        },
      );

      const outcome = await run(fake);

      expect(outcome.code).toBe(1);
      expect(outcome.stopped).toBe(
        `2 cells are still failed after they were tried once more: ${cellName(second)}: boom again; ${cellName(third)}: bang again.`,
      );
      expect(fake.runnerCalls()).toHaveLength(2);
    });

    it("a chunk that says a cell failed and goes on with the cells that remain is not a reason to stop", async () => {
      const fake = makeFakePackage("campaign-failed-probed");
      const [first, second, third] = onSimulated(
        ORACLE,
      ) as readonly CampaignCellVariables[];
      fake.plan(
        {
          records: [fakeRecord(first, "probed")],
          say: ["Stopped: a cell failed in its probe"],
          exit: 1,
        },
        {
          records: [
            fakeRecord(first, "done"),
            fakeRecord(second, "done"),
            fakeRecord(third, "done"),
          ],
        },
      );
      const said: string[] = [];

      const outcome = await run(fake, { err: (line) => said.push(line) });

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(said).toContain(
        `${STAMP}a cell failed in chunk 1 of experiment ${String(ORACLE)}: a cell failed in its probe. The campaign goes on, and tries the failed cells once more at the end`,
      );
    });

    it("when the runner says a cell failed but wrote nothing: the campaign stops, with the words of the runner", async () => {
      const fake = makeFakePackage("campaign-failed-unrecorded");
      fake.plan({
        say: [
          "Stopped: 1 cell remains; the probe of a-cell is estimated at 40.0 min.",
        ],
        exit: 1,
      });

      const outcome = await run(fake);

      expect(outcome.code).toBe(2);
      expect(outcome.stopped).toBe(
        `chunk 1 of experiment ${String(ORACLE)} ended with the code 1 and changed nothing: 1 cell remains; the probe of a-cell is estimated at 40.0 min. The campaign stops, as the chunk would end so again.`,
      );
      expect(fake.runnerCalls()).toHaveLength(1);
    });

    it("when a ledger cannot run in this build: with the code 3, and the words of the runner", async () => {
      const fake = makeFakePackage("campaign-blocked");
      fake.plan({
        say: [
          "Stopped: the node ledger cannot run in this build, and its cells wait.",
        ],
        exit: 3,
      });

      const outcome = await run(fake);

      expect(outcome.code).toBe(3);
      expect(outcome.stopped).toBe(
        "the node ledger cannot run in this build, and its cells wait.",
      );
      expect(fake.runnerCalls()).toHaveLength(1);
    });

    it("when the runner refused the chunk: with the code 2, and what the runner said", async () => {
      const fake = makeFakePackage("campaign-refused");
      fake.plan({
        err: [`runChunk: no cell of experiment ${String(ORACLE)} is selected`],
        exit: 2,
      });

      const outcome = await run(fake);

      expect(outcome.code).toBe(2);
      expect(outcome.stopped).toBe(
        `the runner refused chunk 1 of experiment ${String(ORACLE)}: runChunk: no cell of experiment ${String(ORACLE)} is selected.`,
      );
      expect(fake.runnerCalls()).toHaveLength(1);
    });

    it("when a cell remains that a chunk of this size can never hold: the code is 2, and the chunk is to be made larger", async () => {
      const fake = makeFakePackage("campaign-too-small");
      fake.plan({
        say: [
          "Stopped: 3 cells remain; the measured runs of a-cell are estimated at 40.0 min, more than the whole chunk of 10.0 min: give the invocation a larger --chunk-minutes.",
        ],
        exit: 4,
      });

      const outcome = await run(fake);

      expect(outcome.code).toBe(2);
      expect(outcome.stopped).toBe(
        "3 cells remain; the measured runs of a-cell are estimated at 40.0 min, more than the whole chunk of 10.0 min: give the invocation a larger --chunk-minutes (a cell remains that no chunk of 10 min can hold: give a larger --chunk-minutes).",
      );
      // Every chunk to come would end so: none is asked.
      expect(fake.runnerCalls()).toHaveLength(1);
    });

    it("when a chunk ended with the code 0 and changed nothing: the chunk is to be made larger", async () => {
      const fake = makeFakePackage("campaign-no-progress");
      // The runner settles a first cell, then a chunk that settles none.
      fake.plan(
        {
          records: fakeRecords(onSimulated(ORACLE).slice(0, 1), "done"),
        },
        {},
        {},
      );

      const outcome = await run(fake);

      expect(outcome.code).toBe(2);
      expect(outcome.stopped).toBe(
        `chunk 2 of experiment ${String(ORACLE)} ended with the code 0 and changed nothing. The campaign stops, as the chunk would end so again: give a larger --chunk-minutes.`,
      );
      expect(fake.runnerCalls()).toHaveLength(2);
    });

    it.each([
      [7, "7"],
      [134, "134"],
    ])(
      "with the code 2 when the runner ended with the code %i, which is not one of its own",
      async (exit, code) => {
        const fake = makeFakePackage("campaign-strange-code");
        fake.plan({ exit });

        const outcome = await run(fake);

        expect(outcome.code).toBe(2);
        expect(outcome.stopped).toBe(
          `the runner ended chunk 1 of experiment ${String(ORACLE)} with the code ${code}, which is not one of its codes; the campaign stops.`,
        );
        expect(journalOf(outcome).invocations[0]?.code).toBe(2);
        expect(passesOf(entryOf(outcome, ORACLE))).toEqual([[1, 1, exit]]);
      },
    );
  });

  describe("stops with the code 4 when its budget is spent, and takes up from there", () => {
    it("before the chunk that would begin past it: a chunk that began is allowed to end", async () => {
      const fake = makeFakePackage("campaign-budget");
      fake.plan(
        {
          records: fakeRecords(onSimulated(ORACLE).slice(0, 1), "done"),
        },
        {
          records: fakeRecords(onSimulated(ORACLE).slice(1), "done"),
        },
      );
      let now = T0;
      // Two hours pass while the first chunk runs.
      const outcome = await run(fake, {
        maxHours: 1,
        now: () => now,
        err: (line) => {
          if (line.includes("ended with the code 0")) {
            now = T0 + 2 * HOUR;
          }
        },
      });

      expect(outcome.code).toBe(4);
      expect(outcome.stopped).toBe(
        "2 cells remain and the budget of 1 h is spent; run the command again and it takes up where it stopped.",
      );
      expect(fake.runnerCalls()).toHaveLength(1);
      // The chunk that began ended, and is on record.
      expect(passesOf(entryOf(outcome, ORACLE))).toEqual([[1, 1, 0]]);
      expect(journalOf(outcome).invocations[0]).toMatchObject({ code: 4 });
      expect(entryOf(outcome, ORACLE)).toMatchObject({ settled: false });

      // The invocation that follows takes up where this one stopped.
      const next = await run(fake, { now: () => T0 + 3 * HOUR });

      expect(next.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(passesOf(entryOf(next, ORACLE))).toEqual([
        [1, 1, 0],
        [2, 1, 0],
      ]);
      expect(journalOf(next).invocations.map((one) => one.code)).toEqual([
        4, 0,
      ]);
    });

    it("before any chunk when the time since the command began is past the budget already, and says so in its log", async () => {
      const fake = makeFakePackage("campaign-budget-spent");
      fake.plan({ records: fakeRecords(onSimulated(ORACLE), "done") });
      const said: string[] = [];

      const outcome = await run(fake, {
        maxHours: 1,
        beganAt: T0 - HOUR,
        err: (line) => said.push(line),
      });

      expect(outcome.code).toBe(4);
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(said).toEqual([
        beginsWith(fake, "a budget of 1 h"),
        `${STAMP}the invocation ends with the code 4: 3 cells remain and the budget of 1 h is spent; run the command again and it takes up where it stopped.`,
      ]);
      expect(entryOf(outcome, ORACLE).chunks).toEqual([]);
      expect(outcome.table.split("\n")[0]).toBe(
        "0 of 1 experiment settled; 0 of 3 cells done, 0 failed, 3 remaining; 0 chunks in this invocation, 1.00 h.",
      );
    });

    it("the budget is counted from the start of the process when the command was not told when it began", async () => {
      const fake = makeFakePackage("campaign-budget-since-start");
      fake.plan({ records: fakeRecords(onSimulated(ORACLE), "done") });

      // The process of the tests began more than 3.6 ms ago.
      const outcome = await run(fake, {
        maxHours: 0.000001,
        beganAt: undefined,
      });

      expect(outcome.code).toBe(4);
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(outcome.stopped).toBe(
        "3 cells remain and the budget of 0.000001 h is spent; run the command again and it takes up where it stopped.",
      );
    });

    it("and runs every chunk when no budget was given", async () => {
      const fake = makeFakePackage("campaign-no-budget");
      fake.plan(
        {
          records: fakeRecords(onSimulated(ORACLE).slice(0, 1), "done"),
        },
        {
          records: fakeRecords(onSimulated(ORACLE).slice(1), "done"),
        },
      );

      const outcome = await run(fake);

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(2);
    });
  });

  describe("takes up where the last invocation stopped", () => {
    it("after an invocation that ended with the code 1: the cell still failed is tried again by the one that follows", async () => {
      const fake = makeFakePackage("campaign-resume");
      const [first, second, third] = onSimulated(
        ORACLE,
      ) as readonly CampaignCellVariables[];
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

      const firstInvocation = await run(fake);

      expect(firstInvocation.code).toBe(1);
      expect(passesOf(entryOf(firstInvocation, ORACLE))).toEqual([
        [1, 1, 1],
        [2, 2, 1],
      ]);

      // The chunks are numbered on, and the cell is tried again.
      fake.plan({ records: [fakeRecord(third, "done")] });
      const secondInvocation = await run(fake);

      expect(secondInvocation.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(3);
      const afterSecond = entryOf(secondInvocation, ORACLE);
      expect(passesOf(afterSecond)).toEqual([
        [1, 1, 1],
        [2, 2, 1],
        [3, 2, 0],
      ]);
      expect(afterSecond.counts).toMatchObject({
        done: 3,
        failed: 0,
        remaining: 0,
      });
      expect(afterSecond.settled).toBe(true);
      expect(afterSecond.timeMs).toBeGreaterThanOrEqual(
        entryOf(firstInvocation, ORACLE).timeMs,
      );
      const invocations = journalOf(secondInvocation).invocations;
      expect(invocations.map((one) => one.code)).toEqual([1, 0]);
      expect(invocations[1]?.experiments).toEqual([ORACLE]);
    });
  });

  describe("ends as a signal tells it", () => {
    it.each([
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ])(
      "with the code of the shell for %s when it reached the command and was passed on",
      async (signal, code) => {
        const fake = makeFakePackage("campaign-signal-passed");
        const signals = new EventEmitter();
        const said: string[] = [];
        fake.plan({ say: ["a: probing"], sleepMs: 5_000 });

        const outcome = await run(fake, {
          signals,
          out: (line) => {
            if (line === "a: probing") {
              signals.emit(signal);
            }
          },
          err: (line) => said.push(line),
        });

        expect(outcome.code).toBe(code);
        expect(outcome.stopped).toBe(
          `chunk 1 of experiment ${String(ORACLE)} was ended by ${signal}, which the command passed on, in 0.0 s; the cells it was measuring are measured again by the next invocation.`,
        );
        expect(said).toContain(
          `${STAMP}the campaign is stopped by ${signal}: the chunk that runs is stopped too`,
        );
        for (const listened of ["SIGINT", "SIGTERM", "SIGHUP"]) {
          expect(signals.listenerCount(listened)).toBe(0);
        }
        expect(entryOf(outcome, ORACLE).chunks[0]).toMatchObject({
          exitCode: null,
          signal,
        });
        expect(journalOf(outcome).invocations[0]?.code).toBe(code);
      },
    );

    it("a chunk that does not end on the signal passed on is killed after the grace period, and the code stays the one of the signal", async () => {
      const fake = makeFakePackage("campaign-signal-ignored");
      const signals = new EventEmitter();
      fake.plan({ ignore: "SIGTERM", say: ["a: probing"], sleepMs: 5_000 });

      const outcome = await run(fake, {
        signals,
        signalGraceMs: 300,
        now: Date.now,
        out: (line) => {
          if (line === "a: probing") {
            signals.emit("SIGTERM");
          }
        },
      });

      expect(outcome.code).toBe(143);
      expect(outcome.stopped).toMatch(
        new RegExp(
          `^chunk 1 of experiment ${String(ORACLE)} was ended by SIGKILL after it did not end on SIGTERM, which the command passed on, in \\d+\\.\\d s; the cells it was measuring are measured again by the next invocation\\.$`,
        ),
      );
      expect(entryOf(outcome, ORACLE).chunks[0]).toMatchObject({
        exitCode: null,
        signal: "SIGKILL",
      });
      expect(journalOf(outcome).invocations[0]?.code).toBe(143);
    });

    it.each(["SIGKILL", "SIGTERM"])(
      "with the code 2 when the chunk was ended by %s, a signal the command did not send",
      async (signal) => {
        const fake = makeFakePackage("campaign-signal-own");
        fake.plan({ signal });

        const outcome = await run(fake);

        expect(outcome.code).toBe(2);
        expect(outcome.stopped).toBe(
          `chunk 1 of experiment ${String(ORACLE)} was ended by ${signal}, a signal the command did not send; the cells it was measuring are measured again by the next invocation.`,
        );
        expect(entryOf(outcome, ORACLE).chunks[0]).toMatchObject({
          exitCode: null,
          signal,
        });
        expect(journalOf(outcome).invocations[0]?.code).toBe(2);
      },
    );

    it("stops before the next chunk when a signal reached it in between two", async () => {
      const fake = makeFakePackage("campaign-signal-between");
      const signals = new EventEmitter();
      fake.plan(
        {
          records: fakeRecords(onSimulated(ORACLE).slice(0, 1), "done"),
        },
        {
          records: fakeRecords(onSimulated(ORACLE).slice(1), "done"),
        },
      );

      const outcome = await run(fake, {
        signals,
        err: (line) => {
          if (line.includes("ended with the code 0")) {
            signals.emit("SIGINT");
          }
        },
      });

      expect(outcome.code).toBe(130);
      expect(outcome.stopped).toBe(
        `the campaign was stopped by SIGINT after chunk 1 of experiment ${String(ORACLE)}.`,
      );
      expect(fake.runnerCalls()).toHaveLength(1);
      expect(signals.listenerCount("SIGINT")).toBe(0);
      expect(journalOf(outcome).invocations[0]?.code).toBe(130);
    });
  });

  describe("keeps every line of the runner in its log, with the time", () => {
    it("one line of the log for one line of the runner, and the lines of the campaign around them", async () => {
      const fake = makeFakePackage("campaign-log");
      fake.plan({
        records: fakeRecords(onSimulated(ORACLE), "done"),
        say: ["first line of the output", "second line of the output"],
        err: ["a line of the error"],
      });

      const outcome = await run(fake);

      const lines = readLines(outcome.logFile);
      // The two streams of the runner are read as they come: the order
      // between them is the system's, the order in each is the runner's.
      expect(lines).toHaveLength(7);
      expect(lines[0]).toBe(beginsWith(fake, "no budget of time"));
      expect(lines[1]).toBe(
        `${STAMP}chunk 1 of experiment ${String(ORACLE)}: ${commandOf(fake, ORACLE)}`,
      );
      expect(lines.slice(2, 5)).toEqual(
        expect.arrayContaining([
          `${STAMP}a line of the error`,
          `${STAMP}first line of the output`,
          `${STAMP}second line of the output`,
        ]),
      );
      expect(lines[5]).toBe(
        `${STAMP}chunk 1 of experiment ${String(ORACLE)} ended with the code 0 in 0.0 s`,
      );
      expect(lines[6]).toBe(
        `${STAMP}the invocation ends with the code 0: every experiment asked for is settled.`,
      );
      expect(lines.indexOf(`${STAMP}first line of the output`)).toBeLessThan(
        lines.indexOf(`${STAMP}second line of the output`),
      );
    });

    it("says at its start what it was asked for, and its budget of time", async () => {
      const fake = makeFakePackage("campaign-log-asked");
      fake.plan({ records: fakeRecords(onSimulated(ORACLE), "done") });

      const outcome = await run(fake, {
        experiments: [ORACLE, COMMITTEE],
        chunkMinutes: 30,
        maxHours: 2,
        only: "K1000-C1-N4-Q3-digest",
      });

      expect(readLines(outcome.logFile)[0]).toBe(
        `${STAMP}the invocation begins with: run --experiment 2,4 --ledger simulated --chunk-minutes 30 --only K1000-C1-N4-Q3-digest --report-dir ${fake.reportDir}; a budget of 2 h`,
      );
    });

    it("the log goes on from one invocation to the next", async () => {
      const fake = makeFakePackage("campaign-log-on");
      const [first, second, third] = onSimulated(
        ORACLE,
      ) as readonly CampaignCellVariables[];
      fake.plan({
        records: fakeRecords([first], "done"),
        say: ["of the first invocation"],
      });
      let now = T0;
      // The budget is spent while the first chunk runs.
      await run(fake, {
        maxHours: 1,
        now: () => now,
        err: (line) => {
          if (line.includes("ended with the code 0")) {
            now = T0 + 2 * HOUR;
          }
        },
      });
      fake.plan({
        records: fakeRecords([second, third], "done"),
        say: ["of the second invocation"],
      });
      await run(fake);

      const lines = readLines(path.join(fake.reportDir, CAMPAIGN_LOG_FILE));
      const headerOf = (chunk: number): number =>
        lines.findIndex((line) =>
          line.includes(
            `chunk ${String(chunk)} of experiment ${String(ORACLE)}: `,
          ),
        );
      const firstChunk = headerOf(1);
      const secondChunk = headerOf(2);
      expect(firstChunk).toBeGreaterThanOrEqual(0);
      expect(secondChunk).toBeGreaterThan(firstChunk);
      expect(lines.indexOf(`${STAMP}of the first invocation`)).toBeLessThan(
        secondChunk,
      );
      expect(lines.indexOf(`${STAMP}of the second invocation`)).toBeGreaterThan(
        secondChunk,
      );
      expect(lines).toContain(
        `${LATER}the invocation ends with the code 4: 2 cells remain and the budget of 1 h is spent; run the command again and it takes up where it stopped.`,
      );
      expect(lines.at(-1)).toBe(
        `${STAMP}the invocation ends with the code 0: every experiment asked for is settled.`,
      );
    });

    it("hands the lines of the runner on as they come, to the stream they came from", async () => {
      const fake = makeFakePackage("campaign-live");
      const out: string[] = [];
      const err: string[] = [];
      fake.plan({
        records: fakeRecords(onSimulated(ORACLE), "done"),
        say: ["of the output"],
        err: ["of the error"],
      });

      const outcome = await run(fake, {
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });

      expect(out).toEqual(["of the output"]);
      expect(err).toEqual([
        beginsWith(fake, "no budget of time"),
        `${STAMP}chunk 1 of experiment ${String(ORACLE)}: ${commandOf(fake, ORACLE)}`,
        "of the error",
        `${STAMP}chunk 1 of experiment ${String(ORACLE)} ended with the code 0 in 0.0 s`,
        `${STAMP}the invocation ends with the code 0: every experiment asked for is settled.`,
      ]);
      expect(readLines(outcome.logFile)).toContain(`${STAMP}of the output`);
    });
  });

  describe("refuses before a chunk runs", () => {
    it("a state of the campaign it cannot read", async () => {
      const fake = makeFakePackage("campaign-damaged-journal");
      mkdirSync(fake.reportDir, { recursive: true });
      writeFileSync(
        path.join(fake.reportDir, CAMPAIGN_STATE_FILE),
        JSON.stringify({ schemaVersion: 99, experiments: "damaged" }),
      );
      fake.plan({});

      await expect(run(fake)).rejects.toThrow(
        /is not one this command reads \(schema 99\)/,
      );
      expect(fake.runnerCalls()).toHaveLength(0);
    });

    it("a state of the campaign written in the shape of an earlier version", async () => {
      const fake = makeFakePackage("campaign-earlier-journal");
      mkdirSync(fake.reportDir, { recursive: true });
      // The shape of the first version: no cell counted as measured again.
      const earlier = {
        schemaVersion: 1,
        reportDir: fake.reportDir,
        experiments: [
          {
            experiment: ORACLE,
            title: "Cost of the oracle by level",
            settled: true,
            counts: {
              selected: 3,
              done: 3,
              probed: 0,
              failed: 0,
              tooLong: 0,
              remaining: 0,
            },
            chunks: [],
            timeMs: 0,
          },
        ],
        invocations: [],
      };
      writeFileSync(
        path.join(fake.reportDir, CAMPAIGN_STATE_FILE),
        JSON.stringify(earlier),
      );
      fake.plan({});

      await expect(run(fake)).rejects.toThrow(
        /is not one this command reads \(schema 1\)/,
      );
      expect(fake.runnerCalls()).toHaveLength(0);
    });

    it("a state of the runner it cannot read", async () => {
      const fake = makeFakePackage("campaign-damaged-state");
      mkdirSync(fake.reportDir, { recursive: true });
      writeFileSync(path.join(fake.reportDir, stateFileName(ORACLE)), "{}\n");
      fake.plan({});

      await expect(run(fake)).rejects.toThrow(
        /is not a state of experiment 4 that this runner reads/,
      );
      expect(fake.runnerCalls()).toHaveLength(0);
    });

    it("a directory of the reports that cannot be made, and says which one and what to give", async () => {
      const fake = makeFakePackage("campaign-no-report-dir");
      const file = fake.write("a-file", "not a directory");
      fake.plan({});

      const failure = await run(fake, { reportDir: file }).then(
        () => null,
        (error: Error) => error,
      );

      expect(failure?.message).toContain(
        `the directory of the reports, ${file}, cannot be made: `,
      );
      expect(failure?.message).toMatch(
        /\. Give with --report-dir a directory that can be written$/,
      );
      expect(fake.runnerCalls()).toHaveLength(0);
    });

    it("a runner it cannot start", async () => {
      const fake = makeFakePackage("campaign-no-runner");
      fake.plan({});

      await expect(
        run(fake, {
          launch: { command: path.join(fake.root, "no-such-node"), prefix: [] },
        }),
      ).rejects.toThrow(/no-such-node could not be started/);
    });
  });

  describe("runs what it was asked, and counts what the selection holds", () => {
    it("--only goes to every chunk, and the experiment is settled for it", async () => {
      const fake = makeFakePackage("campaign-only");
      const digest = onSimulated(ORACLE).filter(
        (cell) => cell.migrationGranularity === "digest",
      );
      fake.plan({ records: fakeRecords(digest, "done") });

      const outcome = await run(fake, { only: "K1000-C1-N4-Q3-digest" });

      expect(outcome.code).toBe(0);
      expect(digest).toHaveLength(1);
      expect(fake.runnerCalls()[0]?.argv).toEqual(
        chunkArguments({
          experiment: ORACLE,
          chunkMinutes: 10,
          ledger: "simulated",
          only: "K1000-C1-N4-Q3-digest",
          reportDir: fake.reportDir,
        }),
      );
      const entry = entryOf(outcome, ORACLE);
      expect(entry.counts).toMatchObject({
        selected: 1,
        done: 1,
        remaining: 0,
      });
      expect(entry.settled).toBe(true);
    });

    it("the chunk given is the chunk asked for", async () => {
      const fake = makeFakePackage("campaign-chunk-minutes");
      fake.plan({
        records: fakeRecords(onSimulated(ORACLE), "done"),
      });

      await run(fake, { chunkMinutes: 30 });

      expect(fake.runnerCalls()[0]?.argv).toContain("30");
    });
  });

  describe("goes on from a chunk that suspended a sweep, and asks of one chunk alone what is asked once", () => {
    it("remeasures matching blocks even when the experiment was already settled", async () => {
      const fake = makeFakePackage("campaign-remeasure-settled");
      const records = fakeRecords(onSimulated(ORACLE), "done");
      writeState(fake, ORACLE, records);
      fake.plan({
        records: records.map((record) => ({ ...record, durationMs: 900 })),
      });

      const outcome = await run(fake, { remeasure: "K1000-C1-N4-Q3" });

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls().map((call) => call.argv)).toEqual([
        expect.arrayContaining(["--remeasure", "K1000-C1-N4-Q3"]),
      ]);
    });

    it("refuses a remeasurement outside the selected blocks without launching the runner", async () => {
      const fake = makeFakePackage("campaign-remeasure-excluded");
      const [first, second] = onSimulated(ORACLE);
      writeState(fake, ORACLE, fakeRecords(onSimulated(ORACLE), "done"));

      await expect(
        run(fake, { only: cellName(first), remeasure: cellName(second) }),
      ).rejects.toThrow("(--only)");
      expect(fake.runnerCalls()).toHaveLength(0);
    });

    it("does not reapply --remeasure when the same selection resumes after the time budget", async () => {
      const fake = makeFakePackage("campaign-remeasure-resume");
      const cells = onSimulated(ORACLE);
      fake.plan(
        { records: fakeRecords(cells.slice(0, 1), "done") },
        { records: fakeRecords(cells.slice(1), "done") },
      );
      const options = { remeasure: "K1000-C1-N4-Q3", maxHours: 1 };
      let now = T0;

      const first = await run(fake, {
        ...options,
        now: () => now,
        err: (line) => {
          if (line.includes("ended with the code 0")) {
            now = T0 + 2 * HOUR;
          }
        },
      });
      expect(first.code).toBe(4);
      const resumed = await run(fake, options);

      expect(resumed.code).toBe(0);
      expect(
        fake.runnerCalls().map((call) => call.argv.includes("--remeasure")),
      ).toEqual([true, false]);
    });

    it("a chunk that ends with the code 5 suspended a sweep: the campaign says so, the chunk that follows takes the sweep up, and the code is that of how it all ended", async () => {
      const fake = makeFakePackage("campaign-suspended");
      const said =
        "Stopped: the budget of the chunk is spent over the sweep of a-cell: 1 of 23 runs ended, and the next invocation resumes it.";
      // The first chunk leaves a cell probed, its sweep suspended; the one
      // that follows measures every cell.
      fake.plan(
        {
          records: fakeRecords(onSimulated(ORACLE).slice(0, 1), "probed"),
          say: [said],
          exit: 5,
        },
        { records: fakeRecords(onSimulated(ORACLE), "done") },
      );

      const outcome = await run(fake);

      expect(outcome.code).toBe(0);
      expect(fake.runnerCalls()).toHaveLength(2);
      // The line of the runner is repeated without its period, as the log
      // of the campaign ends no line with one.
      expect(readFileSync(outcome.logFile, "utf8")).toContain(
        `${STAMP}chunk 1 of experiment ${String(ORACLE)} suspended a sweep: the budget of the chunk is spent over the sweep of a-cell: 1 of 23 runs ended, and the next invocation resumes it\n`,
      );
      expect(journalOf(outcome).invocations[0]?.code).toBe(0);
    });

    it("a chunk that ends with the code 5 and changed nothing stops the campaign with the code 2", async () => {
      const fake = makeFakePackage("campaign-suspended-still");
      fake.plan({ say: ["Stopped: the budget is spent."], exit: 5 });

      const outcome = await run(fake);

      expect(outcome.code).toBe(2);
      expect(outcome.stopped).toBe(
        `chunk 1 of experiment ${String(ORACLE)} ended with the code 5 and changed nothing: the budget is spent. The campaign stops, as the chunk would end so again.`,
      );
      expect(fake.runnerCalls()).toHaveLength(1);
    });

    it("--remeasure goes to the first chunk of an experiment alone, and --max-load to every chunk", async () => {
      const fake = makeFakePackage("campaign-remeasure");
      const cells = onSimulated(ORACLE);
      fake.plan(
        { records: fakeRecords(cells.slice(0, 1), "done") },
        { records: fakeRecords(cells.slice(1), "done") },
      );

      const outcome = await run(fake, {
        remeasure: "K1000-C1-N4-Q3",
        maxLoad: 2,
      });

      expect(outcome.code).toBe(0);
      const asked = (remeasure: string | undefined): readonly string[] =>
        chunkArguments({
          experiment: ORACLE,
          chunkMinutes: 10,
          ledger: "simulated",
          only: undefined,
          remeasure,
          maxLoad: 2,
          reportDir: fake.reportDir,
        });
      expect(fake.runnerCalls().map((call) => call.argv)).toEqual([
        asked("K1000-C1-N4-Q3"),
        asked(undefined),
      ]);
      // The flags are on the command line of the runner as it reads them.
      expect(fake.runnerCalls()[0]?.argv).toContain("--remeasure");
      expect(fake.runnerCalls()[1]?.argv).not.toContain("--remeasure");
      for (const call of fake.runnerCalls()) {
        expect(call.argv.slice(call.argv.indexOf("--max-load"))).toEqual([
          "--max-load",
          "2",
          "--report-dir",
          fake.reportDir,
        ]);
      }
    });

    it("a text of --remeasure that no cell of any experiment asked for holds refuses the invocation before a chunk, and says what to change", async () => {
      const fake = makeFakePackage("campaign-remeasure-nothing");
      fake.plan({ records: fakeRecords(onSimulated(ORACLE), "done") });

      await expect(
        run(fake, { remeasure: "zzz-no-such-cell" }),
      ).rejects.toThrow(
        "no cell of experiment 4 is named with zzz-no-such-cell (--remeasure)",
      );
      expect(fake.runnerCalls()).toHaveLength(0);
      expect(existsSync(path.join(fake.reportDir, CAMPAIGN_STATE_FILE))).toBe(
        false,
      );
    });

    it("--remeasure goes to the experiments a cell of which its text names, and to no other", async () => {
      const fake = makeFakePackage("campaign-remeasure-elsewhere");
      fake.plan(
        { records: fakeRecords(onSimulated(COMMITTEE), "done") },
        { records: fakeRecords(onSimulated(ORACLE), "done") },
      );

      const outcome = await run(fake, {
        experiments: [COMMITTEE, ORACLE],
        remeasure: "K1000-C1-N4-Q3",
      });

      expect(outcome.code).toBe(0);
      // The experiment of the committee holds no cell of that name: its
      // chunk is not asked to measure again, nor refused for it.
      expect(fake.runnerCalls()).toHaveLength(2);
      expect(fake.runnerCalls()[0]?.argv).not.toContain("--remeasure");
      expect(fake.runnerCalls()[1]?.argv).toContain("--remeasure");
    });

    /**
     * A fake package whose state holds the sweep of the first cell of the
     * experiment as a chunk that suspended it leaves it: open, one of its
     * slots ended, and no record of a cell.
     */
    const suspendedSweepIn = (label: string): FakePackage => {
      const fake = makeFakePackage(label);
      const [first] = onSimulated(ORACLE) as [
        CampaignCellVariables,
        ...CampaignCellVariables[],
      ];
      const sweep = {
        band: first.band,
        ledger: first.ledger,
        cells: [cellName(first)],
        runs: first.runs,
        warmups: first.warmups,
        slotsTotal: first.warmups + first.runs + 1,
        slotsDone: 1,
        startedAt: FAKE_TIME,
        finishedAt: null,
        outcome: null,
      };
      mkdirSync(fake.reportDir, { recursive: true });
      writeFileSync(
        path.join(fake.reportDir, stateFileName(ORACLE)),
        `${JSON.stringify(withSweep(emptyState(ORACLE), sweep).state, null, 2)}\n`,
      );
      return fake;
    };

    it("when the budget of time is spent before the chunk that follows, the invocation ends with the code 4, and its reason names the sweep that is suspended", async () => {
      const fake = suspendedSweepIn("campaign-suspended-budget");
      const [first, ...others] = onSimulated(ORACLE) as [
        CampaignCellVariables,
        ...CampaignCellVariables[],
      ];
      // The chunk that suspended the sweep recorded the probe of its cell.
      fake.plan(
        {
          records: fakeRecords([first], "probed"),
          say: [
            "Stopped: the budget of the chunk is spent over the sweep of a-cell: 1 of 23 runs ended, and the next invocation resumes it.",
          ],
          exit: 5,
        },
        { records: fakeRecords(others, "done") },
      );
      let now = T0;
      // Two hours pass while the first chunk runs.
      const outcome = await run(fake, {
        maxHours: 1,
        now: () => now,
        err: (line) => {
          if (line.includes("ended with the code 5")) {
            now = T0 + 2 * HOUR;
          }
        },
      });

      expect(outcome.code).toBe(4);
      expect(outcome.stopped).toBe(
        "3 cells remain and the budget of 1 h is spent; run the command again and it takes up where it stopped; a sweep is suspended, and the invocation that follows resumes it after the run that ended last.",
      );
      expect(fake.runnerCalls()).toHaveLength(1);
    });

    it("and a suspended sweep a cell of which the selection leaves out is not named: it waits, and the invocation that follows does not resume it", async () => {
      const fake = suspendedSweepIn("campaign-suspended-unselected");
      const [, ...others] = onSimulated(ORACLE) as [
        CampaignCellVariables,
        ...CampaignCellVariables[],
      ];
      // The two cells of a digest level alone are selected; the first
      // chunk measures one of them.
      fake.plan(
        { records: fakeRecords(others.slice(0, 1), "done") },
        { records: fakeRecords(others.slice(1), "done") },
      );
      let now = T0;
      // Two hours pass while the first chunk runs.
      const outcome = await run(fake, {
        only: "digest",
        maxHours: 1,
        now: () => now,
        err: (line) => {
          if (line.includes("ended with the code 0")) {
            now = T0 + 2 * HOUR;
          }
        },
      });

      expect(outcome.code).toBe(4);
      expect(outcome.stopped).toBe(
        "1 cell remains and the budget of 1 h is spent; run the command again and it takes up where it stopped.",
      );
      expect(fake.runnerCalls()).toHaveLength(1);
    });
  });
});
