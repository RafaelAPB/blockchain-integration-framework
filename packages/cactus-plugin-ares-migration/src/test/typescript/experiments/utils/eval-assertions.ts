/*
 * What a committed run of an evaluation cell must show. The eval suites of
 * the two ledger pairs assert through these, so that a cell is held to the
 * same post-conditions whichever pair it crosses, whichever asset it
 * migrates, whichever ledger it runs on, and whichever level of migration
 * granularity it runs at: the final state of its level, the liveness of its
 * asset where its level holds a payload, the rounds of its quorum, and an
 * escrow committed on its approvals and holding the record of the commit.
 * The twin run of a cell has its assertion here too.
 * The driver (eval-reporter.ts) asserts nothing.
 */

import { existsSync } from "fs";

import { MigrationGranularity } from "../../../../main/typescript/protocol/ares-cfg";
import { DEFAULT_TOKEN_HOLDERS } from "../../../../main/typescript/ledgers/token-scenario";
import {
  EvalCellResult,
  EvalEnvVariables,
  EvalRunResult,
} from "./eval-reporter";

/**
 * The entries of the scope of a cell: what its plan holds, one transaction
 * each. The oracle's are its records and one nonce per contract; the
 * token's are the balances of the holders of each of its contracts.
 */
export function scopeEntryCountOf(vars: EvalEnvVariables): number {
  return vars.asset === "token"
    ? (vars.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS) * vars.contracts
    : vars.keys + vars.contracts;
}

/**
 * The level of migration granularity a cell runs at: the one its variables
 * name, the default level when they name none.
 */
export function evalGranularityOf(
  vars: EvalEnvVariables,
): MigrationGranularity {
  return vars.migrationGranularity ?? "packed";
}

/**
 * The title of a cell as its suite is named: its pair, its asset and its
 * variables. The level of granularity and a ledger other than the default
 * one are in it when the cell has them, as they are in the name of its
 * report.
 */
export function evalCellTitle(vars: EvalEnvVariables): string {
  const asset =
    vars.asset === "token"
      ? `ASSET=token HOLDERS=${vars.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS}`
      : "ASSET=oracle";
  const granularity = evalGranularityOf(vars);
  const level = granularity === "packed" ? "" : ` GRANULARITY=${granularity}`;
  const ledger = vars.ledger !== undefined ? ` LEDGER=${vars.ledger}` : "";
  return `${vars.direction} (${asset} KEYS=${vars.keys} CONTRACTS=${vars.contracts} N=${vars.committeeSize} QUORUM=${vars.quorumSize} RUNS=${vars.runs}${level}${ledger})`;
}

/**
 * What a committed run of a cell must show, whichever pair it crossed and
 * whichever asset it migrated: the post-conditions of the level of the cell.
 *
 * Every level asks that the escrow was activated once, committed on the
 * quorum of its approvals and holding the record of the commit, that the
 * source is frozen, that the delivered bundle is consistent, and that the plan was
 * staged whole, one entry per entry of the scope. What the final state must
 * hold is the level's:
 *  - packed: the scope, key for key and value for value;
 *  - digest: the key and the leaf digest of every entry of the plan, and no
 *    payload: the escrow holds none, so the asset is not asked to serve one;
 *  - packed digest: no value at all after the run, until the driver claimed
 *    every entry for the users, one claim per entry and none refused, after
 *    which the scope.
 */
export function expectCommittedWithCleanPostConditions(
  vars: EvalEnvVariables,
  run: EvalRunResult,
): void {
  expect(run.status).toBe("committed");
  const level = evalGranularityOf(vars);
  const entries = scopeEntryCountOf(vars);

  // The final state is the one of the level.
  if (level === "digest") {
    expect(run.postConditions.targetFinalStateEqualsPlanDigests).toBe(true);
  } else {
    expect(run.postConditions.targetFinalStateEqualsScope).toBe(true);
  }
  // The claims are made at packed digest only: one per entry, none refused,
  // after an escrow that held no value.
  expect(run.claims.count).toBe(level === "packed-digest" ? entries : 0);
  if (level === "packed-digest") {
    expect(run.postConditions.targetHoldsNoValueBeforeClaims).toBe(true);
    expect(run.claims.refused).toBe(0);
  }
  // Every post-condition of the level holds.
  expect(run.postConditionsOfLevelHold).toBe(true);

  // Correctness post-conditions asserted in every run.
  expect(run.postConditions.activationCountIsOne).toBe(true);
  expect(run.postConditions.sourceFrozenMigrated).toBe(true);
  // Liveness: the asset serves on the target what it served on the source.
  // At digest the escrow holds no payload, so none is asked of it.
  if (vars.asset === "token") {
    if (level !== "digest") {
      expect(run.postConditions.tokenBalancesServeSource).toBe(true);
      expect(run.transcript.tokenLiveness.sampledBalancesTotal).toBeGreaterThan(
        0,
      );
      expect(run.transcript.tokenLiveness.sampledBalancesOk).toBe(
        run.transcript.tokenLiveness.sampledBalancesTotal,
      );
    }
  } else {
    if (level !== "digest") {
      expect(run.postConditions.oracleRecordsServeExactPayloads).toBe(true);
      expect(run.postConditions.oracleNonceMatchesSource).toBe(true);
    }
    // The roles of the oracle are configuration, not migrated state.
    expect(run.postConditions.oracleRolesReestablished).toBe(true);
  }
  expect(run.judge.bundleConsistent).toBe(true);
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
  // The plan was staged whole: one entry of the scope, one entry staged,
  // whatever the number of calls it took at the level.
  expect(run.transcript.escrowCommitRecord?.transactionCount).toBe(entries);
  expect(run.throughputs.keyCount).toBe(entries);
  expect(run.throughputs.stagedTxCount).toBe(entries);
}

/**
 * The guarded twin run of a cell ran, and ended as the cell is meant to.
 * A report of the eval suites never says that the caller skipped the
 * guardrail: the invariants of a cell are checked in its twin or the cell
 * is not reported as clean.
 */
export function expectGuardrailRan(
  cell: EvalCellResult,
  status: "committed" | "aborted",
): void {
  const { guardrail } = cell;
  if ("skipped" in guardrail) {
    throw new Error(
      `the guardrail of the cell did not run: ${guardrail.reason}`,
    );
  }
  expect(guardrail.status).toBe(status);
  expect(guardrail.checkedTransitions).toBeGreaterThan(0);
}

/**
 * The report of a cell and its operation log landed where the suite asked
 * for them: the report under `directory`, and the log beside it. The eval
 * suites ask for a temporary directory of their own, so that the report of
 * a test run stays out of local/reports/eval/, where the post-processing of
 * the campaign reads every report.
 */
export function expectReportAndOperationLog(
  cell: EvalCellResult,
  directory: string,
): void {
  expect(cell.reportPath).toContain(directory);
  expect(cell.operationLog).toBe(
    `${cell.reportPath?.replace(/\.json$/, "")}.operations.jsonl`,
  );
  expect(existsSync(cell.operationLog ?? "")).toBe(true);
}
