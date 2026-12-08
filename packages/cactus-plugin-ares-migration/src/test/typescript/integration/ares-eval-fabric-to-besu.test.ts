/*
 * Ares evaluation cell: fabric -> besu, over the simulated facades. The asset is
 * the SATP oracle (records + nonce); the token is the source of the other
 * direction only.
 *
 * Env-parameterized (KEYS/CONTRACTS/N/QUORUM/RUNS/WARMUP/SEED, stretch
 * CONFLICTS/ABORT_AT off by default; KEYS = number of oracle records;
 * GRANULARITY = what the escrow stores for each entry, packed by default).
 * Drives AresMigrationRun.execute() in-process over the ledger adapters
 * (simulated facades by default; n=1 smoke-friendly) and asserts the
 * correctness post-conditions in every run, not just timing, at the level of
 * the cell (eval-assertions.ts): the final state of the level, which is the
 * identity-mapped source scope at packed and at packed digest once the
 * driver claimed every entry for its users, and the digests of the plan at
 * digest; activationCount() == 1; source frozen/MIGRATED; judge verdict
 * clean; escrow committed on the quorum of approvals and holding the commit
 * record; plus the liveness of the oracle where its level holds a payload:
 * the sampled records serve the exact source payloads and keep their nonce.
 * Besu is the target here, so the gas of the run is accounted by entry
 * point, and at packed digest the gas of the claims apart from it. With
 * LEDGER=node the same cell runs on a local EVM node instead, where the gas
 * is that of the receipts of the node and each run has the baseline of the
 * single operator beside it.
 * The report of the cell and the log of the operations of its runs go into
 * a temporary directory of the suite's own, removed once the suite is over:
 * the report of a test run is not a report of the campaign, whose
 * post-processing reads every report under local/reports/eval/.
 *
 * A larger cell, from the environment (CI or local):
 *   KEYS=1000 CONTRACTS=1 N=1 QUORUM=1 RUNS=10 WARMUP=2 \
 *     npx jest src/test/typescript/integration/ares-eval-fabric-to-besu.test.ts \
 *       --config=jest.config-integration.js --runInBand
 */

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import {
  EvalRunResult,
  evalLedgerOf,
  readEvalEnvVars,
  runEvalCell,
} from "../utils/eval-reporter";
import {
  evalCellTitle,
  evalGranularityOf,
  expectCommittedWithCleanPostConditions,
  expectGuardrailRan,
  expectReportAndOperationLog,
} from "../utils/eval-assertions";

const vars = readEvalEnvVars("fabric-to-besu");

/** Whether the cell runs on a local node (LEDGER=node): there each run has the baseline of the single operator beside it. */
const onNode = evalLedgerOf(vars) === "node";

/** A clean run of this pair: the assertions of the oracle at its level, on a target that meters gas. */
function expectCleanRun(run: EvalRunResult): void {
  expectCommittedWithCleanPostConditions(vars, run);
  // The baseline of the single operator is taken on a node alone.
  expect(run.baseline !== null).toBe(onNode);
  // Besu target: gas accounting is present, and staging and the commit were
  // paid for. Staging is one stage per entry at packed, and one stageBatch
  // per block of entries at digest and packed digest.
  const staging = evalGranularityOf(vars) === "packed" ? "stage" : "stageBatch";
  expect(run.costs.targetGasTotal).not.toBeNull();
  expect(run.costs.targetGasByMethod?.[staging]).toBeGreaterThan(0);
  expect(run.costs.targetGasByMethod?.commit).toBeGreaterThan(0);
  // At packed digest the claims of the users were paid for too, apart from
  // the gas of the run: they are the driver's, after the run.
  if (evalGranularityOf(vars) === "packed-digest") {
    expect(run.claims.gasTotal).toBeGreaterThan(0);
    expect(run.costs.targetGasByMethod).not.toHaveProperty("claim");
  }
  // The staging took the form of the level: one stage call per entry at
  // packed, and one stageBatch per block of entries at digest and packed
  // digest, so fewer calls than entries.
  if (evalGranularityOf(vars) !== "packed") {
    expect(run.stageCall.stageBatchCount).toBe(run.stageCall.count);
    expect(run.stageCall.count).toBeLessThan(run.throughputs.stagedTxCount);
  }
}

describe(`ares eval: ${evalCellTitle(vars)}`, () => {
  /** The directory of the reports of the suite: a temporary one of its own. */
  let reportDir: string;

  beforeAll(() => {
    reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-fabric-to-besu-"));
  });

  afterAll(() => {
    rmSync(reportDir, { recursive: true, force: true });
  });

  test("migration commits with clean post-conditions and a well-formed report", async () => {
    const cell = await runEvalCell(vars, {
      runs: vars.runs,
      warmups: vars.warmups,
      seed: vars.seed,
      reportDir,
    });

    // The invariant guardrail ran in one twin run per cell, never inside
    // the timed runs, and its outcome matches the measured runs.
    expectGuardrailRan(
      cell,
      vars.abortAt === undefined ? "committed" : "aborted",
    );

    if (vars.abortAt === undefined) {
      for (const run of cell.runs) {
        expectCleanRun(run);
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

    // Measurement plumbing sanity: phases are non-negative and the evidence
    // has a size. The views have one once the run extracted: a run that
    // aborted in the agreement accepted none.
    for (const run of cell.runs) {
      expect(run.phaseLatencyMs.agree).toBeGreaterThanOrEqual(0);
      expect(run.phaseLatencyMs.extract).toBeGreaterThanOrEqual(0);
      expect(run.phaseLatencyMs.consolidate).toBeGreaterThanOrEqual(0);
      expect(run.phaseLatencyMs.stage).toBeGreaterThanOrEqual(0);
      expect(run.phaseLatencyMs.commit).toBeGreaterThanOrEqual(0);
      expect(run.artifactSizes.viewJsonBytes > 0).toBe(
        vars.abortAt !== "agree",
      );
      expect(run.artifactSizes.evidenceJsonBytes).toBeGreaterThan(0);
    }
    // The report landed in the directory of the suite, and the operations
    // of the runs beside it.
    expectReportAndOperationLog(cell, reportDir);
  });
});
