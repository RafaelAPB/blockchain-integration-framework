/*
 * Measurement correctness of the evaluation reporter: phases are derived
 * from the run's typed events on a monotonic nanosecond clock, the invariant
 * guardrail runs in one twin run per cell outside every timed run, each
 * verifier function is timed on its own, the warm-up runs are discarded,
 * the statistics rest on the measured runs, and the runs of several cells
 * are interleaved. Nothing is written to disk here outside a temporary
 * directory, which is removed again.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import {
  EvalEnvVariables,
  EvalGuardrail,
  defaultReportDir,
  runEvalCell,
  runEvalCells,
} from "../utils/eval-reporter";

/** A small cell, fast enough for the unit tier. */
function smallCell(
  overrides: Partial<EvalEnvVariables> = {},
): EvalEnvVariables {
  return {
    direction: "besu-to-fabric",
    keys: 4,
    contracts: 1,
    committeeSize: 1,
    quorumSize: 1,
    runs: 1,
    warmups: 0,
    seed: 1,
    conflicts: 0,
    abortAt: undefined,
    ...overrides,
  };
}

/**
 * Transitions a committed run passes through, one per invariant check:
 * agreement, extraction, consolidation, the endorsement rounds on c* and on
 * d*, and the commit.
 */
const COMMITTED_TRANSITIONS = 6;

describe("Eval reporter: phases come from the typed run events", () => {
  test("every phase of a committed run is timed, and the phases tile the timed run", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 2,
      guardrail: false,
      writeReport: false,
    });

    expect(cell.runs).toHaveLength(2);
    expect(cell.guardrail).toBeNull();
    for (const run of cell.runs) {
      expect(run.status).toBe("committed");
      const phases = run.phaseLatencyMs;
      // Each phase does real work, so no phase boundary is missing.
      expect(phases.agree).toBeGreaterThan(0);
      expect(phases.extract).toBeGreaterThan(0);
      expect(phases.consolidate).toBeGreaterThan(0);
      expect(phases.endorseCStar).toBeGreaterThan(0);
      expect(phases.endorseDStar).toBeGreaterThan(0);
      expect(phases.stage).toBeGreaterThan(0);
      expect(phases.approve).toBeGreaterThan(0);
      expect(phases.commit).toBeGreaterThan(0);
      expect(phases.total).toBeGreaterThan(0);
      // The approval round starts where the plan is fully staged (the last
      // checkpoint) and ends with the last approval the escrow recorded.
      expect(phases.approvalRound).toBeGreaterThan(0);
      expect(phases.approvalRound).toBeGreaterThanOrEqual(phases.approve);
      // The phases are disjoint intervals inside the timed run (stage,
      // approve and commit sit in the migration span), so their sum cannot
      // exceed it. The approval round contains the approvals, so it is not
      // added.
      expect(
        phases.agree +
          phases.extract +
          phases.consolidate +
          phases.endorseCStar +
          phases.endorseDStar +
          phases.stage +
          phases.approve +
          phases.commit +
          phases.migrationOther,
      ).toBeLessThanOrEqual(phases.total + 1e-6);
      expect(phases.migrationOther).toBeGreaterThanOrEqual(0);
    }
    expect(cell.median.totalMs).toBeGreaterThan(0);
    expect(cell.median.stageMs).toBeGreaterThan(0);
    expect(cell.median.commitMs).toBeGreaterThan(0);
    expect(cell.median.judgeVerificationMs).toBeGreaterThan(0);
  });

  test("an aborted cell reports the time-to-abort in the aborted phase and nothing after it", async () => {
    const cell = await runEvalCell(smallCell({ abortAt: "agree" }), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const [run] = cell.runs;
    if (run === undefined) {
      throw new Error("expected one measured run");
    }

    expect(run.status).toBe("aborted");
    expect(run.abort).toEqual({
      phase: "agreement",
      reason: "insufficient valid config endorsements",
    });
    // Agreement started and aborted; every later phase counts as 0.
    expect(run.phaseLatencyMs.agree).toBeGreaterThan(0);
    expect(run.phaseLatencyMs.extract).toBe(0);
    expect(run.phaseLatencyMs.consolidate).toBe(0);
    expect(run.phaseLatencyMs.endorseCStar).toBe(0);
    expect(run.phaseLatencyMs.endorseDStar).toBe(0);
    expect(run.phaseLatencyMs.approve).toBe(0);
    expect(run.phaseLatencyMs.approvalRound).toBe(0);
    expect(run.phaseLatencyMs.migrationOther).toBe(0);
    expect(run.throughputs.stagedTxCount).toBe(0);
    // Nothing reached the escrow: not armed, not approved, nothing committed.
    expect(run.seamCalls.arm.count).toBe(0);
    expect(run.endorsementRounds.approvals).toBe(0);
    expect(run.transcript.dStarDigest).toBeNull();
    expect(run.transcript.commitRecord).toBeNull();
    expect(run.transcript.escrowCommitRecord).toBeNull();
  });
});

describe("Eval reporter: the guardrail runs in a twin, never in the timed window", () => {
  test("one guarded twin run per cell: the check never touches a timed run", async () => {
    let guardrailCalls = 0;
    const guardrail: EvalGuardrail = () => {
      guardrailCalls += 1;
    };

    const cell = await runEvalCell(smallCell(), {
      runs: 3,
      guardrail,
      writeReport: false,
    });

    expect(cell.runs).toHaveLength(3);
    // The twin ran once, and only it: a committed run passes six
    // transitions. Three guarded timed runs would have made eighteen more.
    expect(cell.guardrail).toEqual({
      status: "committed",
      abort: undefined,
      checkedTransitions: COMMITTED_TRANSITIONS,
    });
    expect(guardrailCalls).toBe(COMMITTED_TRANSITIONS);
  });

  test("without the guardrail no twin run is recorded", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });

    expect(cell.guardrail).toBeNull();
    expect(cell.runs).toHaveLength(1);
  });

  test.each([
    ["a committed cell", undefined, "committed", COMMITTED_TRANSITIONS],
    ["an aborted cell", "agree", "aborted", 1],
  ] as const)(
    "the default guardrail checks the invariants of %s in its twin run",
    async (_label, abortAt, status, transitions) => {
      const cell = await runEvalCell(smallCell({ abortAt }), {
        runs: 1,
        writeReport: false,
      });

      // guardrail defaults to on: one twin run through checkInvariants,
      // which would have thrown on any violated invariant.
      expect(cell.guardrail).not.toBeNull();
      expect(cell.guardrail?.status).toBe(status);
      expect(cell.guardrail?.checkedTransitions).toBe(transitions);
    },
  );
});

describe("Eval reporter: judge timing and the burn-on-source result", () => {
  test("each verifier function is timed on its own", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const [run] = cell.runs;
    if (run === undefined) {
      throw new Error("expected one measured run");
    }

    expect(run.judge.verdictClean).toBe(true);
    expect(run.judge.blamedMembers).toBe(0);
    expect(run.judge.verificationMs).toBeGreaterThan(0);
    expect(run.judge.blameMs).toBeGreaterThan(0);
  });

  test("the burn-on-source step is the run's own: the harness only reads its result", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const [run] = cell.runs;
    if (run === undefined) {
      throw new Error("expected one measured run");
    }

    expect(run.status).toBe("committed");
    expect(run.postConditions.sourceFrozenMigrated).toBe(true);
    expect(run.postConditions.targetFinalStateEqualsScope).toBe(true);
    expect(run.postConditions.activationCountIsOne).toBe(true);
    // The escrow committed on the quorum of approvals, and holds the record
    // the writers submitted: the pair and the final checkpoint.
    expect(run.postConditions.escrowCommittedOnQuorum).toBe(true);
    expect(run.postConditions.escrowHoldsTheCommitRecord).toBe(true);
    // One member: one endorsement of d*, one approval, one arming.
    expect(run.endorsementRounds.dStar).toBe(1);
    expect(run.endorsementRounds.approvals).toBe(1);
    expect(run.transcript.approvals).toEqual(["M1"]);
    expect(run.seamCalls.arm.count).toBe(1);
    expect(run.transcript.dStarDigest).toMatch(/^[0-9a-f]{64}$/);
    const { commitRecord, escrowCommitRecord } = run.transcript;
    expect(commitRecord).not.toBeNull();
    // The escrow records what it could verify itself.
    expect(escrowCommitRecord).toEqual({
      cStar: commitRecord?.cStar,
      dStar: commitRecord?.dStar,
      approvers: ["M1"],
      transactionCount: run.throughputs.stagedTxCount,
    });
    // The decommissioning is one seam call on the source, timed like the rest.
    expect(run.seamCalls.anchorDecommission.count).toBe(1);
    expect(run.transcript.sourceDecommission).toEqual({
      ledgerId: "sim-besu-source",
      namespaces: [
        {
          namespace: "satp-oracle",
          frozen: true,
          freezeTxId: expect.stringMatching(/^tx-\d{8}-freeze$/),
          furtherWriteRefused: true,
        },
      ],
      complete: true,
      failure: null,
    });
  });
});

describe("Eval reporter: the statistics of a cell rest on its measured runs", () => {
  test("the warm-up runs are executed and discarded, and six measured runs give the interval of the median", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 6,
      warmups: 1,
      guardrail: false,
      writeReport: false,
    });

    expect(cell.warmups).toBe(1);
    expect(cell.runs).toHaveLength(6);
    expect(cell.runs.map((run) => run.runIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(cell.measuredRuns).toBe(6);
    // The order of the sweep: the warm-up run first, then the six measured
    // runs, each slot once.
    expect(cell.order).toHaveLength(7);
    expect(cell.order[0]).toEqual({ cell: 0, index: 0, warmup: true });
    expect(cell.order.slice(1).every((slot) => !slot.warmup)).toBe(true);
    expect(new Set(cell.order.slice(1).map((slot) => slot.index)).size).toBe(6);

    const total = cell.statistics.totalMs;
    expect(total?.n).toBe(6);
    expect(total?.median).toBe(cell.median.totalMs);
    expect(total?.min).toBe(
      Math.min(...cell.runs.map((run) => run.phaseLatencyMs.total)),
    );
    expect(total?.max).toBe(
      Math.max(...cell.runs.map((run) => run.phaseLatencyMs.total)),
    );
    expect(total?.cv).not.toBeNull();
    expect(total?.cv).toBeGreaterThanOrEqual(0);
    expect(total?.interval).not.toBeNull();
    expect(total?.interval?.coverage).toBeGreaterThanOrEqual(0.95);
    expect(total?.interval?.low).toBeLessThanOrEqual(total?.median ?? 0);
    expect(total?.interval?.high).toBeGreaterThanOrEqual(total?.median ?? 0);
    // Every phase, the throughput, the verifier and staging per call have
    // their statistics, over the same runs, and nothing else is a figure
    // here: the target is Fabric, which reports no gas.
    const figures = [
      "agreeMs",
      "extractMs",
      "consolidateMs",
      "endorseCStarMs",
      "endorseDStarMs",
      "stageMs",
      "approveMs",
      "approvalRoundMs",
      "commitMs",
      "migrationOtherMs",
      "totalMs",
      "keysPerSecond",
      "stagedTxPerSecond",
      "judgeVerificationMs",
      "judgeBlameMs",
      "stageCallMedianMs",
      "stageCallP95Ms",
    ];
    expect(Object.keys(cell.statistics).sort()).toEqual([...figures].sort());
    for (const figure of figures) {
      expect(cell.statistics[figure]?.n).toBe(6);
      expect(cell.statistics[figure]?.median).toBeGreaterThan(0);
    }
    expect(cell.median.keysPerSecond).toBe(
      cell.statistics.keysPerSecond?.median,
    );

    // With Besu as the target, the gas of the target is a figure too, one
    // value per run.
    const toBesu = await runEvalCell(
      smallCell({ direction: "fabric-to-besu" }),
      { runs: 2, guardrail: false, writeReport: false },
    );
    expect(toBesu.statistics.targetGasTotal?.n).toBe(2);
  });

  test("fewer than six runs bracket nothing, and one run does not vary", async () => {
    const few = await runEvalCell(smallCell(), {
      runs: 2,
      guardrail: false,
      writeReport: false,
    });
    expect(few.warmups).toBe(0);
    expect(few.statistics.totalMs?.n).toBe(2);
    expect(few.statistics.totalMs?.interval).toBeNull();
    expect(few.statistics.totalMs?.cv).not.toBeNull();

    const one = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    expect(one.statistics.totalMs?.cv).toBeNull();
    expect(one.statistics.totalMs?.interval).toBeNull();
  });

  test("staging is reported per call: every call counted, with its median and its 95th percentile", async () => {
    const cell = await runEvalCell(smallCell({ keys: 12 }), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const [run] = cell.runs;
    if (run === undefined) {
      throw new Error("expected one measured run");
    }

    // Twelve records and one nonce: one stage call each.
    expect(run.stageCall.count).toBe(13);
    expect(run.stageCall.count).toBe(run.throughputs.stagedTxCount);
    expect(run.stageCall.medianMs).toBeGreaterThan(0);
    expect(run.stageCall.p95Ms).toBeGreaterThanOrEqual(
      run.stageCall.medianMs ?? Number.POSITIVE_INFINITY,
    );
    expect(run.stageCall.maxMs).toBeGreaterThanOrEqual(
      run.stageCall.p95Ms ?? Number.POSITIVE_INFINITY,
    );
    // The durations of the calls add up to the staging phase.
    expect(run.phaseLatencyMs.stage).toBeGreaterThan(0);
    expect(cell.statistics.stageCallMedianMs?.n).toBe(1);
    expect(cell.statistics.stageCallP95Ms?.median).toBe(run.stageCall.p95Ms);
  });

  test("a cell that is meant to abort rests its statistics on the aborted runs", async () => {
    const cell = await runEvalCell(smallCell({ abortAt: "agree" }), {
      runs: 2,
      guardrail: false,
      writeReport: false,
    });

    expect(cell.measuredRuns).toBe(2);
    expect(cell.statistics.totalMs?.n).toBe(2);
    expect(cell.statistics.agreeMs?.median).toBeGreaterThan(0);
    // Nothing was staged, so staging per call is a figure of no run.
    expect(cell.statistics.stageCallMedianMs).toBeUndefined();
    expect(cell.statistics.targetGasTotal).toBeUndefined();
  });

  test("a sweep refuses two cells that would write the same report, and a cell without a run", async () => {
    await expect(
      runEvalCells([smallCell(), smallCell()], {
        runs: 1,
        writeReport: false,
      }),
    ).rejects.toThrow(/same report/);
    await expect(
      runEvalCells([], { runs: 1, writeReport: false }),
    ).rejects.toThrow(/at least one cell/);
    await expect(
      runEvalCells([smallCell()], { runs: 0, writeReport: false }),
    ).rejects.toThrow(/runs must be an integer/);
  });
});

describe("Eval reporter: the runs of several cells are interleaved", () => {
  const options = {
    runs: 4,
    warmups: 1,
    seed: 7,
    guardrail: false,
    writeReport: false,
  } as const;

  test("every cell gets its runs, in an order that the seed fixes", async () => {
    const cells = [smallCell({ keys: 3 }), smallCell({ keys: 4 })];
    const first = await runEvalCells(cells, options);
    const second = await runEvalCells(cells, options);

    // The results come back in the order of the cells, whatever the order
    // of the runs: each cell stages its records and its nonce.
    expect(first.map((cell) => cell.variables.keys)).toEqual([3, 4]);
    expect(
      first.map((cell) => cell.runs[0]?.throughputs.stagedTxCount),
    ).toEqual([4, 5]);
    expect(first[0]?.order).toEqual(second[0]?.order);
    for (const cell of first) {
      expect(cell.runs).toHaveLength(4);
      expect(cell.runs.map((run) => run.runIndex)).toEqual([0, 1, 2, 3]);
      expect(cell.warmups).toBe(1);
      expect(cell.measuredRuns).toBe(4);
      expect(cell.statistics.totalMs?.n).toBe(4);
      expect(cell.guardrail).toBeNull();
    }

    // Two warm-up slots, one per cell, then eight measured slots: every
    // slot once, and the measured runs of the two cells mixed.
    const order = first[0]?.order ?? [];
    expect(order).toHaveLength(10);
    expect(new Set(order.slice(0, 2).map((slot) => slot.cell)).size).toBe(2);
    expect(order.slice(0, 2).every((slot) => slot.warmup)).toBe(true);
    expect(order.slice(2).every((slot) => !slot.warmup)).toBe(true);
    expect(
      new Set(order.slice(2).map((slot) => `${slot.cell}:${slot.index}`)).size,
    ).toBe(8);
    const measuredCells = order.slice(2).map((slot) => slot.cell);
    expect(measuredCells).not.toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    expect(measuredCells).not.toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
  });

  test("the guardrail runs once per cell of a sweep", async () => {
    const cells = [smallCell({ keys: 3 }), smallCell({ keys: 4 })];
    const results = await runEvalCells(cells, {
      runs: 2,
      warmups: 0,
      seed: 1,
      guardrail: true,
      writeReport: false,
    });
    expect(results.map((cell) => cell.guardrail?.checkedTransitions)).toEqual([
      COMMITTED_TRANSITIONS,
      COMMITTED_TRANSITIONS,
    ]);
  });
});

describe("Eval reporter: the report", () => {
  test("the report carries the measured runs, their statistics and the order of the sweep", async () => {
    const reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-report-"));
    try {
      const cell = await runEvalCell(smallCell(), {
        runs: 2,
        warmups: 1,
        seed: 3,
        guardrail: false,
        reportDir,
      });
      const file = cell.reportPath;
      if (file === null) {
        throw new Error("expected a written report");
      }
      expect(path.dirname(file)).toBe(reportDir);
      expect(path.basename(file)).toBe("besu-to-fabric-K4-C1-N1-Q1.json");
      const report = JSON.parse(readFileSync(file, "utf8")) as {
        meta: Record<string, unknown>;
        runs: unknown[];
        measuredRuns: number;
        statistics: Record<string, { n: number }>;
        notes: string[];
      };
      expect(report.meta.runs).toBe(2);
      expect(report.meta.warmups).toBe(1);
      expect(report.meta.seed).toBe(3);
      expect(report.meta.guardrail).toBe(false);
      expect(report.meta.order).toHaveLength(3);
      expect(report.runs).toHaveLength(2);
      expect(report.measuredRuns).toBe(2);
      expect(report.statistics.totalMs?.n).toBe(2);
      expect(report.notes.join("\n")).toContain("after 1 warm-up runs");
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("the directory of the reports by default is local/ at the root of the repository", () => {
    const directory = defaultReportDir();
    expect(directory).toBe(
      path.resolve(__dirname, "../../../../../../local/reports/eval"),
    );
    expect(directory.split(path.sep)).toContain("local");
    // Six levels above the reporter is the root of the repository, a
    // worktree or the repository itself.
    expect(existsSync(path.resolve(__dirname, "../../../../../../.git"))).toBe(
      true,
    );
  });
});
