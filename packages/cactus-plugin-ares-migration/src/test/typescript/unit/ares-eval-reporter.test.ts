/*
 * Measurement correctness of the evaluation reporter: phases are derived
 * from the run's typed events on a monotonic nanosecond clock, the invariant
 * guardrail runs in one twin run per cell outside every timed run, and each
 * verifier function is timed on its own. Nothing is written to disk here.
 */

import {
  EvalEnvVariables,
  EvalGuardrail,
  runEvalCell,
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
