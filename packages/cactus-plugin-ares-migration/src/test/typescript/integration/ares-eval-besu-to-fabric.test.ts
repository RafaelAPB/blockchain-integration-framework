/*
 * Ares evaluation cell: besu -> fabric, over the simulated facades. The asset is
 * the SATP oracle (records + nonce) by default, or migration tokens with
 * ASSET=token: ERC-20 contracts that implement IMigrationCapable, with
 * HOLDERS balances each.
 *
 * Env-parameterized (ASSET/HOLDERS/KEYS/CONTRACTS/N/QUORUM/RUNS/WARMUP/SEED,
 * stretch CONFLICTS/ABORT_AT off by default; KEYS = number of oracle
 * records, HOLDERS = balances per token contract; GRANULARITY = what the
 * escrow stores for each entry, packed by default).
 * Drives AresMigrationRun.execute() in-process over the ledger adapters
 * (simulated facades by default; n=1 smoke-friendly) and asserts the
 * correctness post-conditions in every run, not just timing, at the level of
 * the cell (eval-assertions.ts): the final state of the level, which is the
 * identity-mapped source scope at packed and at packed digest once the
 * driver claimed every entry for its users, and the digests of the plan at
 * digest; activationCount() == 1; source frozen/MIGRATED; judge verdict
 * clean; escrow committed on the quorum of approvals and holding the commit
 * record; plus the liveness of the asset where its level holds a payload:
 * the oracle's sampled records serve the exact source payloads and keep
 * their nonce; the tokens' sampled balances serve the balances of the source.
 * Fabric is the target here: it meters no gas, for the claims of packed
 * digest as for the run. With LEDGER=node the same cell runs on a local EVM
 * node instead, where every transaction has its receipt and each run has the
 * baseline of the single operator beside it.
 * The report of the cell and the log of the operations of its runs go into
 * a temporary directory of the suite's own, removed once the suite is over:
 * the report of a test run is not a report of the campaign, whose
 * post-processing reads every report under local/reports/eval/.
 *
 * A larger cell, from the environment (CI or local):
 *   KEYS=100 CONTRACTS=4 N=3 QUORUM=2 RUNS=10 WARMUP=2 \
 *     npx jest src/test/typescript/integration/ares-eval-besu-to-fabric.test.ts \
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

const vars = readEvalEnvVars("besu-to-fabric");

/** Whether the cell runs on a local node (LEDGER=node): there the target meters gas, and each run has a baseline; the simulated Fabric has neither. */
const onNode = evalLedgerOf(vars) === "node";

/** A clean run of this pair: the assertions of either asset at its level, on a target that meters gas only where it is a node. */
function expectCleanRun(run: EvalRunResult): void {
  expectCommittedWithCleanPostConditions(vars, run);
  // Fabric, simulated, meters no gas, for the claims at packed digest as
  // for the run; on a node every transaction has its receipt. No level but
  // packed digest makes a claim.
  expect(run.costs.targetGasTotal !== null).toBe(onNode);
  expect(run.claims.gasTotal !== null).toBe(
    onNode && evalGranularityOf(vars) === "packed-digest",
  );
  // The baseline of the single operator is taken on a node alone.
  expect(run.baseline !== null).toBe(onNode);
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
    reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-besu-to-fabric-"));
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
