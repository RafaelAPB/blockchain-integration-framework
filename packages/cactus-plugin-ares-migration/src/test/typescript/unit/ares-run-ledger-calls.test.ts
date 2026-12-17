/*
 * What a run does with its ledgers, pinned for a small scenario of the
 * evaluation on the simulated pair: every line of its operation log, and
 * every invocation the adapters send to the simulated ledgers behind the
 * three ports. A later change that spares the run a call, or a line, fails
 * here: a run may get cheaper by computing a pure value once, never by
 * asking a ledger less often.
 *
 * The operation log holds one line a call to a port, with the method called;
 * the two reads of the evidence after the migration carry `evidence`. The
 * simulated ledgers record what an adapter sends for a call of a port: one
 * invocation for most, one a position for the final state (a target
 * enumerates it as its contract does), and one an entry for the staged
 * entries of the EVM target.
 *
 * The scenario: the simulated pair in both directions, a committee of three
 * with a quorum of three, one contract, ten entries, the level packed. The
 * records of the oracle travel with the nonce key of their namespace, which
 * is staged and delivered like an entry: eleven layers in the direction
 * that starts from Fabric.
 */

import {
  AresMigrationRun,
  AresOperation,
  buildPlanWithDigest,
  escrowLabelOf,
  inMemoryOperationLog,
} from "../../../main/typescript/index";
import {
  BuiltEvalScenario,
  EvalDirection,
  EvalScenarioVariables,
  buildEvalScenario,
} from "../experiments/scenarios/eval-scenario";

const ENTRIES = 10;
const COMMITTEE = 3;
const QUORUM = 3;
const DIRECTIONS: readonly EvalDirection[] = [
  "besu-to-fabric",
  "fabric-to-besu",
];

function variablesOf(
  direction: EvalDirection,
  migrationGranularity: "packed" | "packed-digest" = "packed",
): EvalScenarioVariables {
  return {
    direction,
    asset: direction === "besu-to-fabric" ? "token" : "oracle",
    keys: direction === "besu-to-fabric" ? 0 : ENTRIES,
    contracts: 1,
    holdersPerContract: direction === "besu-to-fabric" ? ENTRIES : undefined,
    committeeSize: COMMITTEE,
    quorumSize: QUORUM,
    conflicts: 0,
    abortAt: undefined,
    migrationGranularity,
  };
}

/** One simulated ledger behind an adapter set, as a record of its methods. */
type LedgerSurface = Record<string, (this: never, ...args: never[]) => unknown>;

/** The methods of a simulated ledger its adapters reach: the invocations of its contracts, and the roots it committed at a height. */
const SURFACE: Readonly<Record<"besu" | "fabric", readonly string[]>> = {
  besu: ["invokeContract", "committedRootsAtHeight"],
  fabric: ["transact", "committedRootsAtHeight"],
};

/**
 * Records, into `into`, every call the adapters of a scenario make to the
 * simulated ledgers behind them: `<side> <method> CALL:<name>` for a read,
 * `SEND:<name>` for a transaction, and `<side> <method>(<height>)` for the
 * roots at a height.
 */
function recordLedgers(scenario: BuiltEvalScenario, into: string[]): void {
  for (const side of ["source", "target"] as const) {
    const handle = scenario[side].facade;
    if (handle.kind === "node") {
      throw new Error(
        `${side}: the scenario stands on a node, not on a simulated ledger`,
      );
    }
    const ledger: unknown =
      handle.kind === "besu" ? handle.besu : handle.fabric;
    const surface = ledger as LedgerSurface;
    for (const method of SURFACE[handle.kind]) {
      const original = surface[method];
      if (original === undefined) {
        throw new Error(
          `${side}: the simulated ${handle.kind} ledger has no ${method}`,
        );
      }
      surface[method] = function (this: never, ...args: never[]): unknown {
        const first: unknown = args[0];
        const request = first as
          | { readonly invocationType?: string; readonly methodName?: string }
          | undefined;
        into.push(
          typeof request?.invocationType === "string"
            ? `${side} ${method} ${request.invocationType}:${request.methodName}`
            : `${side} ${method}(${String(first)})`,
        );
        return original.apply(this, args);
      };
    }
  }
}

/** A line of the operation log as it is pinned: its kind, the method called, the phase, and whether it is a read of the evidence. */
function lineOf(operation: AresOperation): string {
  const line: string[] = [operation.kind];
  const fields = operation as unknown as Record<string, unknown>;
  for (const name of ["method", "phase"]) {
    if (typeof fields[name] === "string") {
      line.push(fields[name] as string);
    }
  }
  if (fields.evidence === true) {
    line.push("evidence");
  }
  return line.join(":");
}

/** A run of the scenario to its commit, with the lines of its log and the invocations of its ledgers, in order. */
async function runPinned(direction: EvalDirection): Promise<{
  readonly scenario: BuiltEvalScenario;
  readonly status: string;
  readonly log: readonly string[];
  readonly ledgers: readonly string[];
}> {
  const scenario = await buildEvalScenario(variablesOf(direction));
  const ledgers: string[] = [];
  recordLedgers(scenario, ledgers);
  const { log, operations } = inMemoryOperationLog("pinned");
  const outcome = await new AresMigrationRun({
    config: scenario.config,
    members: scenario.members,
    pubKeyring: scenario.pubKeyring,
    sourceAnchor: scenario.source.anchor,
    targetLedger: scenario.target.target,
    operationLog: log,
  }).execute();
  await scenario.dispose?.();
  return {
    scenario,
    status: outcome.status,
    log: operations.map(lineOf),
    ledgers,
  };
}

describe("the calls a run makes to its ledgers, and the lines of its operation log", () => {
  test.each(DIRECTIONS)(
    "a %s run commits, logs each protocol entry point, and delivers the migrated state",
    async (direction) => {
      const run = await runPinned(direction);
      expect(run.status).toBe("committed");
      for (const expected of [
        "phase-started:agreement",
        "escrow-call:deployMigrator",
        "escrow-call:inspectMigrator",
        "reader-call:extractView",
        "subphase-started:closure",
        "escrow-call:prepare",
        "escrow-call:storeBatch",
        "escrow-call:isStagedBatch",
        "batch-staged",
        "checkpoint-recorded",
        "escrow-call:approve",
        "escrow-call:commit",
        "commit-recorded",
        "subphase-started:decommission",
        "anchor-call:decommission",
        "phase-finished:migration",
      ]) {
        expect(run.log).toContain(expected);
      }
      if (direction === "besu-to-fabric") {
        expect(run.ledgers).toContain("target transact SEND:Prepare");
        expect(run.ledgers).toContain("target transact SEND:StoreBatch");
        expect(run.ledgers).toContain("target transact SEND:Approve");
        expect(run.ledgers).toContain("target transact SEND:Commit");
        expect(run.ledgers).toContain(
          "source invokeContract SEND:decommission",
        );
      } else {
        expect(run.ledgers).toContain("target invokeContract SEND:prepare");
        expect(run.ledgers).toContain("target invokeContract SEND:storeBatch");
        expect(run.ledgers).toContain("target invokeContract SEND:approve");
        expect(run.ledgers).toContain("target invokeContract SEND:commit");
        expect(run.ledgers).toContain("source transact SEND:Freeze");
      }
    },
  );
});

describe("the simulated ledgers enumerate the final entries once a height", () => {
  test.each(DIRECTIONS)(
    "a %s escrow read before a claim does not keep its (empty) enumeration from the reads after the claim",
    async (direction) => {
      const scenario = await buildEvalScenario(
        variablesOf(direction, "packed-digest"),
      );
      const outcome = await new AresMigrationRun({
        config: scenario.config,
        members: scenario.members,
        pubKeyring: scenario.pubKeyring,
        sourceAnchor: scenario.source.anchor,
        targetLedger: scenario.target.target,
      }).execute();
      if (outcome.status !== "committed") {
        throw new Error(
          `${direction}: the run did not commit (${outcome.reason})`,
        );
      }
      const target = scenario.target.target;
      // Nothing is delivered at packed digest until the users claim.
      expect([...((await target.finalState()) ?? [])]).toEqual([]);

      const plan = buildPlanWithDigest(
        outcome.consolidatedView,
        scenario.config,
      );
      const cStar = escrowLabelOf(outcome.cStarDigest);
      const dStar = escrowLabelOf(outcome.dStarDigest);
      for (const transaction of plan.tree.transactions) {
        await target.claim(cStar, dStar, transaction);
      }
      expect(Object.fromEntries((await target.finalState()) ?? [])).toEqual(
        scenario.expectedFinalState,
      );
      await scenario.dispose?.();
    },
  );
});
