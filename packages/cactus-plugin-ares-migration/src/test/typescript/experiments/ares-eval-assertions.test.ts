/*
 * The assertions the eval suites hold a cell to (eval-assertions.ts): the
 * same for the two ledger pairs, for the two assets, and at every level of
 * migration granularity, demanding the post-conditions of the level of the
 * cell, what the asset of the cell must show at that level, and nothing of
 * the other.
 */

import {
  EvalEnvVariables,
  EvalRunResult,
  buildEvalScenario,
  runEvalCell,
} from "./utils/eval-reporter";
import {
  evalCellTitle,
  evalGranularityOf,
  expectCommittedWithCleanPostConditions,
  expectGuardrailRan,
  scopeEntryCountOf,
} from "./utils/eval-assertions";

/** A small cell of one member, fast enough for the unit tier. */
function cell(overrides: Partial<EvalEnvVariables> = {}): EvalEnvVariables {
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

/** The levels an escrow stores, the default first. */
const LEVELS = ["packed", "digest", "packed-digest"] as const;

/** One small cell of the two assets, on the pair each is the source of. */
const ASSETS = [
  { name: "the oracle", vars: cell() },
  {
    name: "migration tokens",
    vars: cell({
      asset: "token",
      keys: 0,
      contracts: 2,
      holdersPerContract: 3,
    }),
  },
];

/** Every asset at every level, as one row. */
const ROWS = LEVELS.flatMap((level) =>
  ASSETS.map((asset) => ({
    level,
    name: asset.name,
    vars: { ...asset.vars, migrationGranularity: level },
  })),
);

/** Whether the assertions of a cell refuse a result of a run. */
function refuses(vars: EvalEnvVariables, run: EvalRunResult): boolean {
  try {
    expectCommittedWithCleanPostConditions(vars, run);
    return false;
  } catch {
    return true;
  }
}

describe("The assertions of an evaluation cell", () => {
  test("the scope of a cell: the oracle's records and its nonce, the token's balances per contract", () => {
    expect(scopeEntryCountOf(cell())).toBe(5);
    expect(scopeEntryCountOf(cell({ keys: 10, contracts: 4 }))).toBe(14);
    // KEYS counts nothing for the token: ten holders by default.
    expect(scopeEntryCountOf(cell({ asset: "token", keys: 0 }))).toBe(10);
    expect(
      scopeEntryCountOf(
        cell({ asset: "token", keys: 0, holdersPerContract: 3, contracts: 2 }),
      ),
    ).toBe(6);
  });

  test("the title names the pair, the asset and the variables, and the level and the ledger when they are not the default ones", () => {
    expect(evalCellTitle(cell())).toBe(
      "besu-to-fabric (ASSET=oracle KEYS=4 CONTRACTS=1 N=1 QUORUM=1 RUNS=1)",
    );
    expect(evalCellTitle(cell({ asset: "token", holdersPerContract: 3 }))).toBe(
      "besu-to-fabric (ASSET=token HOLDERS=3 KEYS=4 CONTRACTS=1 N=1 QUORUM=1 RUNS=1)",
    );
    // As in the name of the report: the level when it is not packed.
    expect(evalCellTitle(cell({ migrationGranularity: "digest" }))).toBe(
      "besu-to-fabric (ASSET=oracle KEYS=4 CONTRACTS=1 N=1 QUORUM=1 RUNS=1 GRANULARITY=digest)",
    );
    expect(evalCellTitle(cell({ migrationGranularity: "packed-digest" }))).toBe(
      "besu-to-fabric (ASSET=oracle KEYS=4 CONTRACTS=1 N=1 QUORUM=1 RUNS=1 GRANULARITY=packed-digest)",
    );
    expect(evalCellTitle(cell({ migrationGranularity: "packed" }))).toBe(
      evalCellTitle(cell()),
    );
    // When a ledger pair is named explicitly, it appears in the title.
    expect(evalCellTitle(cell({ ledger: "evm-evm" }))).toBe(
      "besu-to-fabric (ASSET=oracle KEYS=4 CONTRACTS=1 N=1 QUORUM=1 RUNS=1 LEDGER=evm-evm)",
    );
    expect(
      evalCellTitle(
        cell({ ledger: "evm-evm", migrationGranularity: "packed-digest" }),
      ),
    ).toBe(
      "besu-to-fabric (ASSET=oracle KEYS=4 CONTRACTS=1 N=1 QUORUM=1 RUNS=1 GRANULARITY=packed-digest LEDGER=evm-evm)",
    );
    expect(evalCellTitle(cell({ ledger: "evm-fabric" }))).toBe(
      "besu-to-fabric (ASSET=oracle KEYS=4 CONTRACTS=1 N=1 QUORUM=1 RUNS=1 LEDGER=evm-fabric)",
    );
  });

  test("the level of a cell is the one its variables name, and the default one when they name none", () => {
    expect(evalGranularityOf(cell())).toBe("packed");
    expect(evalGranularityOf(cell({ migrationGranularity: "packed" }))).toBe(
      "packed",
    );
    expect(evalGranularityOf(cell({ migrationGranularity: "digest" }))).toBe(
      "digest",
    );
    expect(
      evalGranularityOf(cell({ migrationGranularity: "packed-digest" })),
    ).toBe("packed-digest");
  });

  test("a committed run of either asset passes, and a run that lost what it must show fails: the liveness of its asset, the commit of its escrow, the verdict of the judge", async () => {
    const cells = [
      cell(),
      cell({ asset: "token", keys: 0, contracts: 2, holdersPerContract: 3 }),
    ];
    for (const vars of cells) {
      const result = await runEvalCell(vars, {
        runs: 1,
        guardrail: false,
        writeReport: false,
        scenarioFactory: buildEvalScenario,
      });
      const run = result.runs[0];
      if (run === undefined) {
        throw new Error("expected one measured run");
      }
      expect(() =>
        expectCommittedWithCleanPostConditions(vars, run),
      ).not.toThrow();

      // The liveness of the asset of the cell.
      const liveness =
        vars.asset === "token"
          ? "tokenBalancesServeSource"
          : "oracleNonceMatchesSource";
      expect(() =>
        expectCommittedWithCleanPostConditions(vars, {
          ...run,
          postConditions: { ...run.postConditions, [liveness]: false },
        }),
      ).toThrow();
      // The commit of the escrow on the quorum of approvals.
      expect(() =>
        expectCommittedWithCleanPostConditions(vars, {
          ...run,
          postConditions: {
            ...run.postConditions,
            escrowCommittedOnQuorum: false,
          },
        }),
      ).toThrow();
      // Delivery is a post-condition; a clean strict audit is separate.
      expect(() =>
        expectCommittedWithCleanPostConditions(vars, {
          ...run,
          judge: { ...run.judge, bundleConsistent: false },
        }),
      ).toThrow();
      // One staged entry per entry of the scope.
      expect(() =>
        expectCommittedWithCleanPostConditions(vars, {
          ...run,
          throughputs: {
            ...run.throughputs,
            stagedTxCount: run.throughputs.stagedTxCount + 1,
          },
        }),
      ).toThrow();
    }
  });

  describe("at every level of granularity", () => {
    const ran = new Map<string, EvalRunResult>();

    beforeAll(async () => {
      for (const { level, name, vars } of ROWS) {
        const result = await runEvalCell(vars, {
          runs: 1,
          guardrail: false,
          writeReport: false,
          scenarioFactory: buildEvalScenario,
        });
        ran.set(`${level}:${name}`, result.runs[0] as EvalRunResult);
      }
    });

    test.each(ROWS)(
      "at $level a committed run of $name passes, and a result that lost a post-condition of the level fails",
      ({ level, name, vars }) => {
        const run = ran.get(`${level}:${name}`);
        if (run === undefined) {
          throw new Error(`expected one run of ${name} at ${level}`);
        }
        const entries = scopeEntryCountOf(vars);
        expect(run.status).toBe("committed");
        expect(() =>
          expectCommittedWithCleanPostConditions(vars, run),
        ).not.toThrow();
        // The final state of another level is not asked of it: at digest
        // the scope is not the final state, and the run passes all the same.
        expect(run.postConditions.targetFinalStateEqualsScope).toBe(
          level !== "digest",
        );
        expect(run.postConditions.targetFinalStateEqualsPlanDigests).toBe(
          level === "digest",
        );

        /** What a result that lost `what` reads, and whether the assertions refuse it. */
        const lost: [string, EvalRunResult][] = [
          [
            "the summary of its post-conditions",
            { ...run, postConditionsOfLevelHold: false },
          ],
          [
            level === "digest"
              ? "the digests of the plan as its final state"
              : "the scope as its final state",
            {
              ...run,
              postConditions: {
                ...run.postConditions,
                [level === "digest"
                  ? "targetFinalStateEqualsPlanDigests"
                  : "targetFinalStateEqualsScope"]: false,
              },
            },
          ],
          [
            level === "packed-digest"
              ? "one of its claims"
              : "a claim, which its level never makes",
            {
              ...run,
              claims: { ...run.claims, count: run.claims.count + 1 },
            },
          ],
        ];
        if (level === "packed-digest") {
          lost.push(
            [
              "the escrow that held no value before the claims",
              {
                ...run,
                postConditions: {
                  ...run.postConditions,
                  targetHoldsNoValueBeforeClaims: false,
                },
              },
            ],
            [
              "a claim the escrow refused",
              { ...run, claims: { ...run.claims, refused: 1 } },
            ],
            [
              "a claim, left out",
              { ...run, claims: { ...run.claims, count: entries - 1 } },
            ],
          );
        }
        const refused: Record<string, boolean> = {};
        for (const [what, result] of lost) {
          refused[what] = refuses(vars, result);
        }
        expect(refused).toEqual(
          Object.fromEntries(lost.map(([what]) => [what, true])),
        );
      },
    );
  });

  test("the assertion of the guardrail passes a cell whose twin ran and ended as the cell is meant to, and refuses one whose guardrail the caller skipped", async () => {
    const ran = await runEvalCell(cell(), {
      runs: 1,
      writeReport: false,
      scenarioFactory: buildEvalScenario,
    });
    expect(() => expectGuardrailRan(ran, "committed")).not.toThrow();
    // The twin ended as the run did: a committed one.
    expect(() => expectGuardrailRan(ran, "aborted")).toThrow();

    const skipped = await runEvalCell(cell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
      scenarioFactory: buildEvalScenario,
    });
    expect(() => expectGuardrailRan(skipped, "committed")).toThrow(
      /the guardrail of the cell did not run: the caller turned the guardrail off/,
    );

    const aborted = await runEvalCell(cell({ abortAt: "agree" }), {
      runs: 1,
      writeReport: false,
      scenarioFactory: buildEvalScenario,
    });
    expect(() => expectGuardrailRan(aborted, "aborted")).not.toThrow();
  });

  test("the assertions ask the liveness of the asset of the cell alone: a token cell does not answer for the checks of the oracle", async () => {
    const vars = cell({ asset: "token", keys: 0 });
    const result = await runEvalCell(vars, {
      runs: 1,
      guardrail: false,
      writeReport: false,
      scenarioFactory: buildEvalScenario,
    });
    const run = result.runs[0];
    if (run === undefined) {
      throw new Error("expected one measured run");
    }
    // The checks of the oracle did not run in a token cell.
    expect(run.postConditions.oracleNonceMatchesSource).toBe(false);
    expect(run.postConditions.oracleRolesReestablished).toBe(false);
    expect(() =>
      expectCommittedWithCleanPostConditions(vars, run),
    ).not.toThrow();
  });
});
