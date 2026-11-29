/*
 * Ares evaluation cell: fabric -> besu, use case: migrating the SATP oracle
 * (records + nonce, use-case re-scope 2026-11-17).
 *
 * Env-parameterized (KEYS/CONTRACTS/N/QUORUM/RUNS/WARMUP/SEED, stretch
 * CONFLICTS/ABORT_AT off by default; KEYS = number of oracle records).
 * Drives AresMigrationRun.execute() in-process over the ledger adapters
 * (simulated facades by default; n=1 smoke-friendly) and asserts the
 * correctness post-conditions in every run, not just timing: target final
 * state == identity-mapped source scope, activationCount() == 1, source
 * frozen/MIGRATED, judge verdict clean, escrow committed on the quorum of
 * approvals and holding the commit record - plus oracle liveness: sampled
 * record ids serve the exact source payloads, the migrated nonce matches
 * the source nonce, and ORACLE_ROLE is re-granted at redeploy.
 * Emits local/reports/eval/fabric-to-besu-<vars>.json at the root of the
 * repository (reportDir of the cell overrides the directory).
 *
 * Matrix sweep example (CI or local):
 *   KEYS=1000 CONTRACTS=1 N=1 QUORUM=1 RUNS=10 WARMUP=2 \
 *     npx jest src/test/typescript/integration/ares-eval-fabric-to-besu.test.ts \
 *       --config=jest.config-integration.js --runInBand
 */

import {
  EvalRunResult,
  readEvalEnvVars,
  runEvalCell,
} from "../utils/eval-reporter";

const vars = readEvalEnvVars("fabric-to-besu");

function expectCommittedWithCleanPostConditions(run: EvalRunResult): void {
  expect(run.status).toBe("committed");
  // Correctness post-conditions asserted in every run.
  expect(run.postConditions.targetFinalStateEqualsScope).toBe(true);
  expect(run.postConditions.activationCountIsOne).toBe(true);
  expect(run.postConditions.sourceFrozenMigrated).toBe(true);
  // Oracle liveness: the oracle keeps serving reads after migration.
  expect(run.postConditions.oracleRecordsServeExactPayloads).toBe(true);
  expect(run.postConditions.oracleNonceMatchesSource).toBe(true);
  expect(run.postConditions.oracleRolesReestablished).toBe(true);
  expect(run.judge.verdictClean).toBe(true);
  if (vars.conflicts > 0) {
    // The judge blames exactly the Byzantine reader whose fabricated view
    // was rejected at acceptance; the honest run still verifies.
    expect(run.judge.blamedMembers).toBe(1);
  } else {
    expect(run.judge.blamedMembers).toBe(0);
  }
  expect(run.endorsementRounds.config).toBe(vars.committeeSize);
  expect(run.endorsementRounds.cStar).toBeGreaterThanOrEqual(vars.quorumSize);
  // The plan was endorsed and approved by the quorum, and the escrow
  // committed on those approvals and holds the record the writers submitted.
  expect(run.endorsementRounds.dStar).toBeGreaterThanOrEqual(vars.quorumSize);
  expect(run.endorsementRounds.approvals).toBeGreaterThanOrEqual(
    vars.quorumSize,
  );
  expect(run.postConditions.escrowCommittedOnQuorum).toBe(true);
  expect(run.postConditions.escrowHoldsTheCommitRecord).toBe(true);
  expect(run.transcript.escrowCommitRecord?.transactionCount).toBe(
    vars.keys + vars.contracts,
  );
  // One staged tx per scope entry: KEYS oracle records plus one nonce
  // scalar per seeded oracle deployment (CONTRACTS).
  expect(run.throughputs.stagedTxCount).toBe(vars.keys + vars.contracts);
  // Besu target: gas accounting is present and commit paid for the copies.
  expect(run.costs.targetGasTotal).not.toBeNull();
  expect(run.costs.targetGasByMethod?.stage).toBeGreaterThan(0);
  expect(run.costs.targetGasByMethod?.commit).toBeGreaterThan(0);
}

describe(`ares eval: ${vars.direction} (KEYS=${vars.keys} CONTRACTS=${vars.contracts} N=${vars.committeeSize} QUORUM=${vars.quorumSize} RUNS=${vars.runs})`, () => {
  test("migration commits with clean post-conditions and a well-formed report", async () => {
    const cell = await runEvalCell(vars, {
      runs: vars.runs,
      warmups: vars.warmups,
      seed: vars.seed,
    });

    // The invariant guardrail ran in one twin run per cell, never inside
    // the timed runs, and its outcome matches the measured runs.
    expect(cell.guardrail).not.toBeNull();
    expect(cell.guardrail?.checkedTransitions).toBeGreaterThan(0);
    expect(cell.guardrail?.status).toBe(
      vars.abortAt === undefined ? "committed" : "aborted",
    );

    if (vars.abortAt === undefined) {
      for (const run of cell.runs) {
        expectCommittedWithCleanPostConditions(run);
      }
    } else {
      // ABORT_AT stretch knob: the run must abort in the chosen phase with
      // evidence attached, and time-to-abort is what the report measures.
      // An honest abort blames nobody (the core's abort-test convention).
      for (const run of cell.runs) {
        expect(run.status).toBe("aborted");
        expect(run.abort?.phase).toBe(
          vars.abortAt === "agree" ? "agreement" : "consolidation",
        );
        expect(run.judge.blamedMembers).toBe(0);
      }
    }

    if (vars.conflicts > 0) {
      // CONFLICTS stretch knob: fabricated views are rejected at acceptance
      // (Invariant 2) while the honest quorum still commits.
      for (const run of cell.runs) {
        expect(run.endorsementRounds.rejectedViews).toBe(1);
      }
    }

    // Measurement plumbing sanity: phases are non-negative and the report
    // landed where the CI artifact upload expects it.
    for (const run of cell.runs) {
      expect(run.phaseLatencyMs.agree).toBeGreaterThanOrEqual(0);
      expect(run.phaseLatencyMs.extract).toBeGreaterThanOrEqual(0);
      expect(run.phaseLatencyMs.consolidate).toBeGreaterThanOrEqual(0);
      expect(run.phaseLatencyMs.stage).toBeGreaterThanOrEqual(0);
      expect(run.phaseLatencyMs.commit).toBeGreaterThanOrEqual(0);
      expect(run.artifactSizes.viewJsonBytes).toBeGreaterThan(0);
      expect(run.artifactSizes.evidenceJsonBytes).toBeGreaterThan(0);
    }
    expect(cell.reportPath).toContain(`local/reports/eval/${vars.direction}-`);
  });
});
