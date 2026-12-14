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

/** The lines of a cycle, `times` times over: what the run does once an entry. */
function repeat(cycle: readonly string[], times: number): string[] {
  const lines: string[] = [];
  for (let index = 0; index < times; index += 1) {
    lines.push(...cycle);
  }
  return lines;
}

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

// ---- The operation log --------------------------------------------------------------

const AGREEMENT = [
  "phase-started:agreement",
  "escrow-call:deployMigrator",
  ...repeat(["escrow-call:inspectMigrator"], COMMITTEE),
  "phase-finished:agreement",
];
const EXTRACTION = [
  "phase-started:extraction",
  ...repeat(["reader-call:extractView"], COMMITTEE),
  "subphase-started:closure",
  "subphase-finished:closure",
  "phase-finished:extraction",
];
const CONSOLIDATION = [
  "phase-started:consolidation",
  "anchor-call:committedStateRootsAt",
  ...repeat(["view-accepted"], COMMITTEE),
  "phase-finished:consolidation",
];
const C_STAR_ENDORSEMENT = [
  "phase-started:c-star-endorsement",
  "phase-finished:c-star-endorsement",
];
const PLAN_ENDORSEMENT = [
  "phase-started:plan-endorsement",
  "plan-endorsed",
  "phase-finished:plan-endorsement",
];
/** The prepare of one member: the receipt of its transaction, its call, the read that counts the prepares, and the event. */
const PREPARE = [
  "escrow-receipt",
  "escrow-call:prepare",
  "escrow-call:preparers",
  "member-prepared",
  "escrow-call:isPrepared",
];
/** What the run reads once the quorum of prepares is in: the tuple the escrow was prepared with. */
const PREPARED_TUPLE = [
  "escrow-call:preparedPair",
  "escrow-call:leafCount",
  "escrow-call:depth",
  "escrow-prepared",
];
/** One staged layer: its transaction, the read that checks the escrow holds it, the layer, and its checkpoint. */
const STAGED_LAYER = [
  "escrow-receipt",
  "escrow-call:stage",
  "escrow-call:isStaged",
  "layer-staged",
  "checkpoint-recorded",
];
/** The escrow read once, as the run reads it twice: after the staging and after the approvals. */
const ESCROW_READ = [
  "escrow-call:isPrepared",
  "escrow-call:isCommitted",
  "escrow-call:activationCount",
  "escrow-call:preparedPair",
  "escrow-call:leafCount",
  "escrow-call:depth",
  "escrow-call:migrationGranularity",
  "escrow-call:preparers",
  "escrow-call:stagedCount",
  "escrow-call:fullyStaged",
  "escrow-call:approvals",
  "escrow-call:commitRecord",
  // Null until the commit: no entry is read for it.
  "escrow-call:finalState",
  "escrow-call:stagedEntries",
];
const APPROVAL = ["escrow-receipt", "escrow-call:approve", "member-approved"];
const COMMIT = [
  "escrow-receipt",
  "escrow-call:commit",
  "escrow-call:commitRecord",
  "commit-recorded",
  "anchor-call:decommission",
];
/** The two reads of the evidence: real reads of the ledgers, made after the migration. */
const EVIDENCE = [
  "phase-finished:migration",
  "escrow-call:finalState:evidence",
  "anchor-call:committedStateRootsAt:evidence",
];

/** The lines of the log for `layers` staged layers, the same in both directions. */
function pinnedLog(layers: number): string[] {
  return [
    ...AGREEMENT,
    ...EXTRACTION,
    ...CONSOLIDATION,
    ...C_STAR_ENDORSEMENT,
    ...PLAN_ENDORSEMENT,
    "phase-started:migration",
    "subphase-started:prepare",
    ...repeat(PREPARE, QUORUM),
    ...PREPARED_TUPLE,
    "subphase-finished:prepare",
    ...repeat(STAGED_LAYER, layers),
    ...repeat(
      [
        "subphase-started:verification",
        "escrow-call:inspectMigrator",
        "escrow-call:preparedPair",
        "escrow-call:leafCount",
        "escrow-call:depth",
        "escrow-call:stagedCount",
        "escrow-call:fullyStaged",
        ...repeat(["escrow-call:isStaged"], layers),
        "subphase-finished:verification",
        ...APPROVAL,
      ],
      COMMITTEE,
    ),
    ...ESCROW_READ,
    ...COMMIT,
    ...EVIDENCE,
  ];
}

// ---- The simulated ledgers --------------------------------------------------------------

/** The escrow of the Fabric side: every read of its state is one query of the state. */
const FABRIC_STATE = "target transact CALL:EscrowStateJson";
const FABRIC_PREPARE = [
  "target transact SEND:Prepare",
  "target transact CALL:Preparers",
  "target transact CALL:IsPrepared",
];
const FABRIC_ESCROW_READ = [
  "target transact CALL:IsPrepared",
  "target transact CALL:IsCommitted",
  "target transact CALL:ActivationCount",
  // preparedPair, leafCount, depth and migrationGranularity read the state.
  ...repeat([FABRIC_STATE], 4),
  "target transact CALL:Preparers",
  "target transact CALL:StagedCount",
  "target transact CALL:FullyStaged",
  // approvals, then stagedEntries.
  FABRIC_STATE,
  "target transact CALL:GetCommitRecord",
  // finalState: committed or not.
  "target transact CALL:IsCommitted",
  FABRIC_STATE,
];

/** The escrow of the EVM side: the tuple and the granularity are read from the state it was prepared with. */
const BESU_PREPARE = [
  "target invokeContract SEND:prepare",
  "target invokeContract CALL:preparers",
  "target invokeContract CALL:isPrepared",
];
const BESU_STAGED = [
  "target invokeContract CALL:isStaged",
  "target invokeContract CALL:stagedEntry",
];
const BESU_ESCROW_READ = [
  "target invokeContract CALL:isPrepared",
  "target invokeContract CALL:isCommitted",
  "target invokeContract CALL:activationCount",
  ...repeat(["target invokeContract CALL:preparedTuple"], 3),
  "target invokeContract CALL:granularity",
  "target invokeContract CALL:preparers",
  "target invokeContract CALL:stagedCount",
  "target invokeContract CALL:fullyStaged",
  "target invokeContract CALL:approvers",
  "target invokeContract CALL:commitRecord",
  // finalState: committed or not.
  "target invokeContract CALL:isCommitted",
  // stagedEntries: the count of the plan and the granularity, then a leaf.
  "target invokeContract CALL:preparedTuple",
  "target invokeContract CALL:granularity",
];

const FABRIC_FINAL_ENTRY = [
  "target transact CALL:FinalKeyAt",
  "target transact CALL:FinalGet",
];
const BESU_FINAL_ENTRY = [
  "target invokeContract CALL:finalKeyAt",
  "target invokeContract CALL:finalGet",
];

describe("the calls a run makes to its ledgers, and the lines of its operation log", () => {
  test.each(DIRECTIONS)(
    "a %s run logs the same lines in the same order, once an entry",
    async (direction) => {
      const run = await runPinned(direction);
      expect(run.status).toBe("committed");
      // The nonce key of the oracle is staged like an entry in the direction from Fabric.
      const layers = direction === "besu-to-fabric" ? ENTRIES : ENTRIES + 1;
      expect(run.log).toEqual(pinnedLog(layers));
    },
  );

  test("a besu-to-fabric run asks its ledgers exactly this, in this order", async () => {
    const run = await runPinned("besu-to-fabric");
    expect(run.status).toBe("committed");
    expect(run.ledgers).toEqual([
      ...repeat(FABRIC_PREPARE, QUORUM),
      // The tuple the escrow was prepared with, read three times.
      ...repeat([FABRIC_STATE], 3),
      ...repeat(
        ["target transact SEND:Stage", "target transact CALL:IsStaged"],
        ENTRIES,
      ),
      ...repeat(
        [
          ...repeat([FABRIC_STATE], 3),
          "target transact CALL:StagedCount",
          "target transact CALL:FullyStaged",
          ...repeat(["target transact CALL:IsStaged"], ENTRIES),
          "target transact SEND:Approve",
        ],
        COMMITTEE,
      ),
      ...FABRIC_ESCROW_READ,
      "target transact SEND:Commit",
      "target transact CALL:GetCommitRecord",
      // Burn-on-source: the token is decommissioned and probed.
      "source invokeContract SEND:decommission",
      "source invokeContract SEND:transfer",
      // The evidence: the final state is enumerated as the chaincode does,
      // a key at a position and its value, for every entry.
      "target transact CALL:IsCommitted",
      "target transact CALL:FinalCount",
      ...repeat(FABRIC_FINAL_ENTRY, ENTRIES),
    ]);
  });

  test("a fabric-to-besu run asks its ledgers exactly this, in this order", async () => {
    const run = await runPinned("fabric-to-besu");
    expect(run.status).toBe("committed");
    const height = run.scenario.config.cutoffHeight;
    const roots = `source committedRootsAtHeight(${height})`;
    expect(run.ledgers).toEqual([
      // Every member reads the namespace of the source once.
      ...repeat(["source transact CALL:GetAll"], COMMITTEE),
      roots,
      ...repeat(BESU_PREPARE, QUORUM),
      ...repeat(["target invokeContract CALL:preparedTuple"], 3),
      ...repeat(
        [
          "target invokeContract SEND:stage",
          "target invokeContract CALL:isStaged",
        ],
        ENTRIES + 1,
      ),
      ...repeat(
        [
          ...repeat(["target invokeContract CALL:preparedTuple"], 3),
          "target invokeContract CALL:stagedCount",
          "target invokeContract CALL:fullyStaged",
          ...repeat(["target invokeContract CALL:isStaged"], ENTRIES + 1),
          "target invokeContract SEND:approve",
        ],
        COMMITTEE,
      ),
      ...BESU_ESCROW_READ,
      ...repeat(BESU_STAGED, ENTRIES + 1),
      "target invokeContract SEND:commit",
      "target invokeContract CALL:commitRecord",
      // Burn-on-source: the namespace is frozen and probed.
      "source transact CALL:Status",
      "source transact SEND:Freeze",
      "source transact SEND:Put",
      "source transact CALL:Status",
      // The evidence: the final state is enumerated as the contract does,
      // for every entry (the nonce key of the oracle beside its records).
      "target invokeContract CALL:isCommitted",
      "target invokeContract CALL:finalCount",
      ...repeat(BESU_FINAL_ENTRY, ENTRIES + 1),
      roots,
    ]);
  });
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
