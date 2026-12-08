/*
 * The decentralized escrow, end to end through the run (Protocols
 * Initialization and Migration): the plan is derived from view*, its digest
 * d* endorsed before anything reaches the escrow, the escrow prepared with
 * (c*, d*) and the size of the plan, the transactions staged layer by layer
 * with their index and proof, every correct member approving once the
 * escrow holds the whole plan, and the single commit delivering it with the
 * record (c*, E*, d*, E_d, final checkpoint).
 *
 * The fault seams of the run stage the deviations the escrow exists for: a
 * writer staging an off-plan transaction or leaving one out, members
 * withholding their endorsement of d* or their approval, a member approving
 * without having endorsed, and a member publishing a second view header.
 * Each ends in an abort (or in a blame) whose evidence names what happened,
 * and never in a commit the escrow's rules refuse.
 */

import {
  AresInvariantViolationError,
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  CommitRecord,
  EscrowCommitRecord,
  MemberPhase,
  QuorumRoundPolicy,
  SignedView,
  StagedPlanTransaction,
  buildMerkleTree,
  buildPlanTree,
  buildPlanWithDigest,
  checkpointDigest,
  checkInvariants,
  escrowLabelOf,
  judgeBlame,
  judgeReport,
  judgeVerifies,
  keccak256Hashing,
  readEscrowSnapshot,
  signDigestHex,
  viewHeaderDigest,
} from "../../../main/typescript/index";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

/** A run outcome, awaited. */
type RunOutcome = Awaited<ReturnType<AresMigrationRun["execute"]>>;

type Committed = Extract<RunOutcome, { status: "committed" }>;
type Aborted = Extract<RunOutcome, { status: "aborted" }>;

type AresConfig = ReturnType<typeof makeConfig>;
type Plan = ReturnType<typeof buildPlanWithDigest>;

const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3"];

/** The configuration every run of this suite uses (crash-only, f = 1, Q_e = 2). */
function config(): AresConfig {
  return makeConfig({
    memberIds: [...MEMBER_IDS],
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 1,
  });
}

/** A 3-member committee over a source of two public keys. */
function seededCommittee(): CommitteeFixture {
  const fixture = makeCommittee({ memberIds: MEMBER_IDS, quorumSize: 2 });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  return fixture;
}

interface RunResult {
  readonly outcome: RunOutcome;
  readonly events: readonly AresRunEvent[];
}

/** A guarded, observed run over the fixture, with optional seam overrides. */
async function runOver(
  fixture: CommitteeFixture,
  overrides: Partial<AresRunOptions> = {},
): Promise<RunResult> {
  const events: AresRunEvent[] = [];
  const outcome = await new AresMigrationRun({
    config: config(),
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    invariantObserver: (state) => checkInvariants(state),
    observer: (event) => {
      events.push(event);
    },
    ...overrides,
  }).execute();
  return { outcome, events };
}

function committed(outcome: RunOutcome): Committed {
  if (outcome.status !== "committed") {
    throw new Error(
      `expected committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
  return outcome;
}

function aborted(outcome: RunOutcome): Aborted {
  if (outcome.status !== "aborted") {
    throw new Error(`expected aborted run, got ${outcome.status}`);
  }
  return outcome;
}

function expectNonNull<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`${label} unexpectedly missing`);
  }
  return value;
}

/**
 * The events of Migration, in order: the prepares, the preparing, the staging,
 * the checkpoints, the approvals, the commit.
 */
function migrationEvents(
  events: readonly AresRunEvent[],
): readonly AresRunEvent[] {
  return events.filter(
    (event) =>
      event.type === "member-prepared" ||
      event.type === "escrow-prepared" ||
      event.type === "layer-staged" ||
      event.type === "checkpoint-recorded" ||
      event.type === "member-approved" ||
      event.type === "commit-recorded",
  );
}

/** The violations a failing invariant check reports (typed, in order). */
function violationsOf(check: () => void): readonly string[] {
  try {
    check();
  } catch (error) {
    if (error instanceof AresInvariantViolationError) {
      return error.violations;
    }
    throw error;
  }
  throw new Error("expected the invariant check to fail");
}

/**
 * The checkpoint after the last layer of the plan: each checkpoint is the
 * digest of the one before it and of its layer, the first of c* alone
 * (Invariant 5).
 */
function finalCheckpointOf(plan: Plan, cStarDigest: string): string {
  let previousCheckpoint = cStarDigest;
  for (const layer of plan.layers) {
    previousCheckpoint = checkpointDigest(
      previousCheckpoint,
      layer.layerDigest,
    );
  }
  return previousCheckpoint;
}

/**
 * A commit record for the pair an aborted run reached, carrying no
 * endorsement: the escrow reads only the labels and the checkpoint.
 */
function bareRecordOf(run: Aborted): CommitRecord {
  return {
    cStar: escrowLabelOf(run.evidence.cStarDigest ?? ""),
    cStarEndorsements: [],
    dStar: escrowLabelOf(run.evidence.dStarDigest ?? ""),
    dStarEndorsements: [],
    finalCheckpoint: `0x${"00".repeat(32)}`,
  };
}

/** Whether any member's state machine ever entered the given phase. */
function anyEntered(outcome: RunOutcome, phase: MemberPhase): boolean {
  return outcome.stateMachines.some(
    (machine) =>
      machine.phase === phase ||
      machine.transitions.some((transition) => transition.to === phase),
  );
}

/** Asserts that an aborted run did nothing on the escrow. */
function expectNothingOnEscrow(
  events: readonly AresRunEvent[],
  outcome: RunOutcome,
): void {
  expect(migrationEvents(events)).toEqual([]);
  expect(anyEntered(outcome, MemberPhase.Migrating)).toBe(false);
  expect(
    outcome.stateMachines.every(
      (machine) => machine.phase === MemberPhase.Idle,
    ),
  ).toBe(true);
}

describe("The escrow commits the endorsed plan on the members' approvals", () => {
  test("happy path: prepared, staged, approved by every member that endorsed both digests, committed with the record", async () => {
    const fixture = seededCommittee();
    const { outcome, events } = await runOver(fixture);
    const run = committed(outcome);
    const plan = buildPlanWithDigest(run.consolidatedView, config());
    const { evidence } = run;

    // d* is endorsed by the whole committee before Migration starts.
    expect(evidence.dStarEndorsements.map((offer) => offer.memberId)).toEqual([
      "M1",
      "M2",
      "M3",
    ]);

    // Migration, in the order of the protocol: the escrow is prepared with the
    // endorsed pair and the size of the plan; every layer is staged with a
    // checkpoint; the members approve; the commit is recorded.
    // Preparing is an act of the quorum: one event per prepare, and the preparing of
    // the escrow once the second prepare (Q_e = 2) is recorded.
    // Changed on 2026-12-05: before, every member that endorsed both digests
    // was asked to prepare and to approve, after the quorum was in, so the
    // third member had a prepare of count 3 and an approval of count 3 here;
    // now a round of the escrow ends once its quorum is in, and the third
    // member is not called.
    expect(migrationEvents(events)).toEqual([
      { type: "member-prepared", memberId: "M1", prepareCount: 1 },
      { type: "member-prepared", memberId: "M2", prepareCount: 2 },
      {
        type: "escrow-prepared",
        cStarDigest: run.cStarDigest,
        dStarDigest: run.dStarDigest,
        leafCount: plan.tree.leafCount,
        depth: plan.tree.depth,
      },
      ...plan.layers.flatMap((layer, index) => [
        { type: "layer-staged", layer },
        {
          type: "checkpoint-recorded",
          checkpoint: evidence.checkpoints[index],
        },
      ]),
      { type: "member-approved", memberId: "M1", approvalCount: 1 },
      { type: "member-approved", memberId: "M2", approvalCount: 2 },
      { type: "commit-recorded", commitRecord: evidence.commitRecord },
    ]);

    // The escrow: prepared for the plan, approved by a quorum of the members,
    // committed exactly once, and no longer prepared.
    const { target } = fixture;
    expect(await target.preparedPair()).toEqual({
      cStar: escrowLabelOf(run.cStarDigest),
      dStar: escrowLabelOf(run.dStarDigest),
    });
    expect(await target.leafCount()).toBe(plan.tree.leafCount);
    expect(await target.depth()).toBe(plan.tree.depth);
    expect(await target.approvals()).toEqual(["M1", "M2"]);
    expect(await target.isCommitted()).toBe(true);
    expect(await target.isPrepared()).toBe(false);
    expect(await target.activationCount()).toBe(1);
    expect(await target.fullyStaged()).toBe(false);
    expect(await target.stagedEntries()).toEqual(
      plan.layers.flatMap((layer) => layer.transactions),
    );
    const finalState = expectNonNull(await target.finalState(), "final state");
    expect(Object.fromEntries(finalState.entries())).toEqual({
      k1: "value-1",
      k2: "value-2",
    });

    // The commit record: the endorsed pair with both endorsement lists, and
    // the checkpoint after the last layer of the plan.
    const record = expectNonNull(evidence.commitRecord, "commit record");
    expect(record).toEqual({
      cStar: escrowLabelOf(run.cStarDigest),
      cStarEndorsements: evidence.cStarEndorsements,
      dStar: escrowLabelOf(run.dStarDigest),
      dStarEndorsements: evidence.dStarEndorsements,
      finalCheckpoint: finalCheckpointOf(plan, run.cStarDigest),
    });
    const lastCheckpoint = evidence.checkpoints[plan.layers.length - 1];
    expect(lastCheckpoint).toBeDefined();
    expect(record.finalCheckpoint).toBe(lastCheckpoint?.processedPrefixDigest);

    // What the escrow holds is that record, with the approvals it executed on.
    const held: EscrowCommitRecord = expectNonNull(
      evidence.escrowCommitRecord,
      "the commit record the escrow holds",
    );
    expect(held).toEqual(await target.commitRecord());
    // The escrow records what it could verify itself; the checkpoint and
    // the endorsement lists are the core's record and stay off the ledger.
    expect(held).toEqual({
      cStar: record.cStar,
      dStar: record.dStar,
      approvers: ["M1", "M2"],
      transactionCount: plan.tree.leafCount,
    });

    // The members terminate in Committed, each after migrating; the two the
    // approval round reached approved in their own names.
    for (const machine of outcome.stateMachines) {
      expect(machine.phase).toBe(MemberPhase.Committed);
      expect(
        machine.transitions.some(
          (transition) =>
            transition.from === MemberPhase.Consolidating &&
            transition.to === MemberPhase.Migrating,
        ),
      ).toBe(true);
    }
    const approvals = evidence.trace.filter((event) => event.act === "approve");
    expect(approvals.map((event) => event.proc)).toEqual(["M1", "M2"]);

    // The judge re-verifies the run from the evidence alone; nobody is
    // blamed; the source was decommissioned as the last step.
    expect(judgeVerifies(evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(evidence, fixture.pubKeyring).size).toBe(0);
    expect(run.sourceDecommission?.complete).toBe(true);
    expect(fixture.ledger.isFrozen).toBe(true);
  });

  test("the d* the run endorses and prepares the escrow with is the root buildPlanTree computes", async () => {
    const fixture = seededCommittee();
    const { outcome } = await runOver(fixture);
    const run = committed(outcome);
    const transactions = buildPlanWithDigest(
      run.consolidatedView,
      config(),
    ).transactions;
    // The plan's transactions, in plan order and in another order alike:
    // the tree is a function of the set of them.
    const tree = buildPlanTree(keccak256Hashing, transactions);
    expect(
      buildPlanTree(keccak256Hashing, [...transactions].reverse()).root,
    ).toBe(tree.root);
    expect(tree.root).toBe(escrowLabelOf(run.dStarDigest));
    expect(tree.root).toBe(escrowLabelOf(outcome.evidence.dStarDigest ?? ""));
    // ... and so are the size and the depth the escrow was prepared with.
    expect(await fixture.target.leafCount()).toBe(tree.leafCount);
    expect(await fixture.target.depth()).toBe(tree.depth);
  });

  test("a member moves to migrating only once both endorsement lists hold the quorum (Invariant 4)", async () => {
    const fixture = seededCommittee();
    const { outcome, events } = await runOver(fixture);
    committed(outcome);
    // The members adopt the plan once d* is endorsed, before anything is
    // done on the escrow.
    const endorsedAt = events.findIndex(
      (event) => event.type === "plan-endorsed",
    );
    const preparedAt = events.findIndex(
      (event) => event.type === "escrow-prepared",
    );
    expect(endorsedAt).toBeGreaterThan(0);
    expect(endorsedAt).toBeLessThan(preparedAt);
    for (const memberId of MEMBER_IDS) {
      const machine = expectNonNull(
        outcome.stateMachines.find(
          (candidate) => candidate.memberId === memberId,
        ),
        `the state machine of ${memberId}`,
      );
      // Leaving the checkpoint self-loops of Migration aside, the fifth
      // transition of a member is Consolidating -> Migrating: it follows the
      // four transitions before it and both endorsement rounds.
      const forward = machine.transitions.filter(
        (transition) => transition.from !== transition.to,
      );
      expect(forward.map((transition) => transition.to)).toEqual([
        MemberPhase.Invited,
        MemberPhase.Endorsed,
        MemberPhase.Extracting,
        MemberPhase.Consolidating,
        MemberPhase.Migrating,
        MemberPhase.Committed,
      ]);
    }
  });
});

describe("A commit the escrow's rules refuse never happens", () => {
  test("without the quorum of approvals the run aborts before committing; the escrow itself refuses the commit", async () => {
    const fixture = seededCommittee();
    // M2 and M3 withhold their approval.
    const rounds: QuorumRoundPolicy = { approvers: ["M1"] };
    const { outcome, events } = await runOver(fixture, { rounds });
    const run = aborted(outcome);

    expect(run.phase).toBe("migration");
    expect(run.reason).toBe("insufficient-approvals");
    expect(run.detail).toBe(
      "1 distinct approvals are recorded on the escrow, quorum Q_e = 2",
    );
    // The abort names the members that did not approve.
    expect(run.members).toEqual(["M2", "M3"]);
    expect(run.keys).toEqual([]);

    // The plan is on the escrow, one approval is recorded, nothing committed.
    const { target } = fixture;
    expect(await target.stagedCount()).toBe(2);
    expect(await target.fullyStaged()).toBe(true);
    expect(await target.approvals()).toEqual(["M1"]);
    expect(await target.isPrepared()).toBe(true);
    expect(await target.isCommitted()).toBe(false);
    expect(await target.activationCount()).toBe(0);
    expect(await target.finalState()).toBeNull();
    expect(await target.commitRecord()).toBeNull();

    // The evidence holds everything produced before the abort, and no commit.
    expect(run.evidence.checkpoints).toHaveLength(2);
    expect(run.evidence.commitRecord).toBeNull();
    expect(run.evidence.escrowCommitRecord).toBeNull();
    expect(
      migrationEvents(events).filter(
        (event) => event.type === "member-approved",
      ),
    ).toEqual([{ type: "member-approved", memberId: "M1", approvalCount: 1 }]);
    expect(
      migrationEvents(events).some((event) => event.type === "commit-recorded"),
    ).toBe(false);

    // The source is not decommissioned, the members return to Idle, and an
    // honest abort blames nobody.
    expect(fixture.ledger.isFrozen).toBe(false);
    expect(
      outcome.stateMachines.every(
        (machine) => machine.phase === MemberPhase.Idle,
      ),
    ).toBe(true);
    expect(judgeVerifies(run.evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(run.evidence, fixture.pubKeyring).size).toBe(0);

    // The escrow's own rule: the commit is refused without the quorum, and
    // the refusal is inert.
    const record = bareRecordOf(run);
    await expect(target.commit(record)).rejects.toMatchObject({
      violation: "commit-without-quorum",
    });
    expect(await target.isCommitted()).toBe(false);
    expect(await target.activationCount()).toBe(0);
  });

  test.each([
    [
      "with a tampered value",
      (transaction: StagedPlanTransaction): StagedPlanTransaction => ({
        ...transaction,
        value: `${transaction.value}-forged`,
      }),
    ],
    [
      "under another leaf index",
      (transaction: StagedPlanTransaction): StagedPlanTransaction => ({
        ...transaction,
        index: 1 - transaction.index,
      }),
    ],
  ] as const)(
    "an off-plan transaction (%s) is refused by the escrow and aborts the run",
    async (_label, writer) => {
      const fixture = seededCommittee();
      const { outcome, events } = await runOver(fixture, { writer });
      const run = aborted(outcome);

      expect(run.phase).toBe("migration");
      expect(run.reason).toBe("staging-refused:proof-invalid");
      // The abort names the transaction and the member that stages: the leader.
      expect(run.keys).toEqual(["k1"]);
      expect(run.members).toEqual(["M1"]);
      expect(run.detail).toMatch(/layer 0 at leaf index [01] \(key k1\)/);

      // The off-plan transaction was the first the writer staged: nothing is
      // on the escrow, nothing approved, nothing committed. The escrow stays
      // prepared for the plan.
      const { target } = fixture;
      expect(await target.stagedEntries()).toEqual([]);
      expect(await target.stagedCount()).toBe(0);
      expect(await target.isPrepared()).toBe(true);
      expect(await target.approvals()).toEqual([]);
      expect(await target.isCommitted()).toBe(false);
      expect(await target.activationCount()).toBe(0);
      expect(run.evidence.commitRecord).toBeNull();
      expect(
        migrationEvents(events).some(
          (event) =>
            event.type === "layer-staged" ||
            event.type === "member-approved" ||
            event.type === "commit-recorded",
        ),
      ).toBe(false);
      expect(fixture.ledger.isFrozen).toBe(false);
    },
  );

  test("one missing transaction: no member approves, the run aborts, and the escrow refuses the commit even with the quorum", async () => {
    const fixture = seededCommittee();
    // The writer leaves k2 out of what it stages.
    const writer = (
      transaction: StagedPlanTransaction,
    ): StagedPlanTransaction | null =>
      transaction.key === "k2" ? null : transaction;
    const { outcome, events } = await runOver(fixture, { writer });
    const run = aborted(outcome);

    expect(run.phase).toBe("migration");
    expect(run.reason).toBe("plan-not-fully-staged");
    // The abort names the transaction that is missing.
    expect(run.keys).toEqual(["k2"]);
    expect(run.members).toEqual(["M1"]);
    // The layer whose leaf is missing is the one that reports it: the
    // layer before it was confirmed, checkpoint and all.
    expect(run.detail).toContain(
      "after layer 1 was written the escrow holds 0 of its 1 transactions",
    );
    expect(run.detail).toMatch(/not staged: leaf [01] \(layer 1, key k2\)/);
    expect(
      run.evidence.checkpoints.map((checkpoint) => checkpoint.index),
    ).toEqual([0]);
    expect(
      migrationEvents(events)
        .filter((event) => event.type === "layer-staged")
        .map((event) =>
          event.type === "layer-staged" ? event.layer.index : -1,
        ),
    ).toEqual([0]);

    // The escrow holds one transaction of two. No correct member approves,
    // and nothing is committed.
    const { target } = fixture;
    expect(await target.stagedCount()).toBe(1);
    expect(await target.fullyStaged()).toBe(false);
    expect(await target.approvals()).toEqual([]);
    expect(await target.isCommitted()).toBe(false);
    expect(await target.activationCount()).toBe(0);
    expect(await target.finalState()).toBeNull();
    expect(
      migrationEvents(events).some(
        (event) =>
          event.type === "member-approved" || event.type === "commit-recorded",
      ),
    ).toBe(false);

    // The escrow's own rule: even with the quorum of approvals the commit of
    // an incomplete plan is refused, and the refusal is inert.
    const record = bareRecordOf(run);
    await target.approve("M1", record.cStar, record.dStar);
    await target.approve("M2", record.cStar, record.dStar);
    await expect(target.commit(record)).rejects.toMatchObject({
      violation: "plan-not-fully-staged",
    });
    expect(await target.isCommitted()).toBe(false);
    expect(await target.activationCount()).toBe(0);
  });
});

describe("A layer is staged once the escrow holds its leaves, and not before", () => {
  test("a writer omitting the first transaction of the plan aborts at the first layer: nothing is reported staged", async () => {
    const fixture = seededCommittee();
    const writer = (
      transaction: StagedPlanTransaction,
    ): StagedPlanTransaction | null =>
      transaction.key === "k1" ? null : transaction;
    const { outcome, events } = await runOver(fixture, { writer });
    const run = aborted(outcome);

    expect(run.reason).toBe("plan-not-fully-staged");
    expect(run.phase).toBe("migration");
    // The first layer is the one that reports it, by its own transaction.
    expect(run.detail).toContain(
      "after layer 0 was written the escrow holds 0 of its 1 transactions",
    );
    expect(run.detail).toMatch(/not staged: leaf [01] \(layer 0, key k1\)/);
    expect(run.keys).toEqual(["k1"]);
    // No layer was confirmed, so no layer is reported staged and no
    // checkpoint claims progress.
    expect(
      migrationEvents(events).filter((event) => event.type === "layer-staged"),
    ).toEqual([]);
    expect(run.evidence.checkpoints).toEqual([]);
    expect(events.some((event) => event.type === "checkpoint-recorded")).toBe(
      false,
    );
    expect(await fixture.target.stagedCount()).toBe(0);
  });

  test("a refusal names the transaction the writer staged, by the plan's content", async () => {
    const fixture = seededCommittee();
    // Only the second transaction of the plan is tampered with.
    const writer = (
      transaction: StagedPlanTransaction,
    ): StagedPlanTransaction =>
      transaction.key === "k2"
        ? { ...transaction, value: "tampered" }
        : transaction;
    const { outcome, events } = await runOver(fixture, { writer });
    const run = aborted(outcome);

    expect(run.reason).toBe("staging-refused:proof-invalid");
    expect(run.keys).toEqual(["k2"]);
    expect(run.detail).toMatch(/\(key k2\)/);
    expect(run.detail).not.toMatch(/key k1/);
    // The first layer was confirmed before the refusal.
    expect(
      migrationEvents(events).filter((event) => event.type === "layer-staged"),
    ).toEqual([
      { type: "layer-staged", layer: expect.objectContaining({ index: 0 }) },
    ]);
    expect(
      run.evidence.checkpoints.map((checkpoint) => checkpoint.index),
    ).toEqual([0]);
  });

  test("every reported layer is one whose leaves the escrow holds", async () => {
    const fixture = seededCommittee();
    const { outcome, events } = await runOver(fixture);
    const run = committed(outcome);
    // The layers are paired with the tree's leaves by content: a layer is
    // reported staged only with its own leaves, in plan order.
    const plan = buildPlanWithDigest(run.consolidatedView, config());
    const reported = events.filter((event) => event.type === "layer-staged");
    expect(reported).toEqual(
      plan.layers.map((layer) => ({ type: "layer-staged", layer })),
    );
    const staged = await fixture.target.stagedEntries();
    for (const layer of plan.layers) {
      expect(layer.transactions).toHaveLength(1);
      const transaction = layer.transactions[0];
      if (transaction === undefined) {
        throw new Error("fixture error: a layer holds a transaction");
      }
      expect(staged).toContainEqual({
        key: transaction.key,
        value: transaction.value,
        layer: transaction.layer,
      });
    }
  });
});

describe("Nothing reaches the escrow before the plan is endorsed", () => {
  test("a withheld endorsement of d* aborts the run naming who withheld; no member is migrating", async () => {
    const fixture = seededCommittee();
    // Only M1 returns its signature over d*.
    const rounds: QuorumRoundPolicy = { dStarEndorsers: ["M1"] };
    const { outcome, events } = await runOver(fixture, { rounds });
    const run = aborted(outcome);

    expect(run.phase).toBe("consolidation");
    expect(run.reason).toBe("insufficient valid endorsements of d*");
    expect(run.detail).toBe("1 valid distinct endorsements, quorum Q_e = 2");
    expect(run.members).toEqual(["M2", "M3"]);

    // The plan was derived and its digest is in the evidence, with the one
    // endorsement it attracted...
    expect(run.evidence.consolidatedView).not.toBeNull();
    expect(run.evidence.cStarEndorsements).toHaveLength(3);
    expect(run.evidence.dStarDigest).not.toBeNull();
    expect(
      run.evidence.dStarEndorsements.map((offer) => offer.memberId),
    ).toEqual(["M1"]);
    // ... but it is not endorsed: nothing reached the escrow.
    expect(await fixture.target.isPrepared()).toBe(false);
    expect(await fixture.target.leafCount()).toBe(0);
    expect(await fixture.target.stagedCount()).toBe(0);
    expect(await fixture.target.approvals()).toEqual([]);
    expect(await fixture.target.activationCount()).toBe(0);
    expectNothingOnEscrow(events, outcome);
    expect(fixture.ledger.isFrozen).toBe(false);
    // Withholding an endorsement is legal: nobody is blamed.
    expect(judgeVerifies(run.evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(run.evidence, fixture.pubKeyring).size).toBe(0);
  });

  test("members signing a digest other than the plan's are named by the abort; the judge records the finding against nobody", async () => {
    const fixture = seededCommittee();
    // M2 and M3 each sign some other digest: no quorum forms on d*.
    const { outcome, events } = await runOver(fixture, {
      dStarEndorsementDigests: { M2: "ab".repeat(32), M3: "cd".repeat(32) },
    });
    const run = aborted(outcome);

    expect(run.phase).toBe("consolidation");
    expect(run.reason).toBe("insufficient valid endorsements of d*");
    expect(run.members).toEqual(["M2", "M3"]);
    expectNothingOnEscrow(events, outcome);
    // What they signed does not verify over d*: an invalid plan endorsement.
    // It verifies under no digest the evidence holds, so anyone could have
    // produced it in their name: the judge records it against nobody. The
    // abort, not the evidence, names them.
    const report = judgeReport(run.evidence, fixture.pubKeyring);
    expect(report.blame).toEqual([
      {
        memberId: "<unattributable>",
        violations: ["plan-endorsement-invalid"],
      },
    ]);
    expect(judgeBlame(run.evidence, fixture.pubKeyring).size).toBe(0);
    expect(judgeVerifies(run.evidence, fixture.pubKeyring)).toBe(true);
  });
});

describe("Deviations the escrow cannot see are named by the judge", () => {
  test("a member that did not endorse both digests does not approve", async () => {
    const fixture = seededCommittee();
    // M3 withholds its endorsement of c*: a correct member approves only a
    // pair it endorsed.
    const rounds: QuorumRoundPolicy = { cStarEndorsers: ["M1", "M2"] };
    const { outcome } = await runOver(fixture, { rounds });
    committed(outcome);

    expect(await fixture.target.approvals()).toEqual(["M1", "M2"]);
    expect(outcome.evidence.escrowCommitRecord?.approvers).toEqual([
      "M1",
      "M2",
    ]);
    expect(
      outcome.evidence.commitRecord?.cStarEndorsements.map(
        (offer) => offer.memberId,
      ),
    ).toEqual(["M1", "M2"]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });

  test("an approval without the endorsement is blamed on the approver, and breaks Invariant 4", async () => {
    const fixture = seededCommittee();
    // M2 withholds its endorsement of c* and approves anyway. The escrow
    // cannot tell, so the commit executes - no invariant guardrail here.
    // Changed on 2026-12-05: before, the member was the third, which the
    // approval round asked after the quorum was in; now the round ends once
    // the quorum is in, so the member is the second, which the round reaches
    // before its quorum.
    const outcome = await new AresMigrationRun({
      config: config(),
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      rounds: { cStarEndorsers: ["M1", "M3"], approvers: ["M1", "M2", "M3"] },
    }).execute();
    const run = committed(outcome);
    expect(await fixture.target.approvals()).toEqual(["M1", "M2"]);

    // The judge reads it off the evidence: M2 approved (c*, d*) without a
    // valid endorsement of c*.
    const report = judgeReport(run.evidence, fixture.pubKeyring);
    expect(report.blame).toEqual([
      { memberId: "M2", violations: ["approval-without-endorsement"] },
    ]);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifies(run.evidence, fixture.pubKeyring)).toBe(false);

    // So does the invariant self-check, over the escrow's own snapshot.
    const escrow = await readEscrowSnapshot(fixture.target);
    expect(
      violationsOf(() =>
        checkInvariants({
          config: config(),
          evidence: run.evidence,
          pubKeyring: fixture.pubKeyring,
          escrow,
          stateMachines: run.stateMachines,
        }),
      ),
    ).toEqual([
      "INV4: M2 approved (c*, d*) on the escrow without a valid endorsement of both digests",
      "JUDGE: the verdict over the committed run is not clean (endorsementDiscipline failed)",
    ]);
  });

  test("a second view header of a member is evidence: the log keeps the first, the member is blamed for equivocation", async () => {
    const fixture = seededCommittee();
    // M2 signs a second, different header: a view of k1 alone, which is a
    // valid view of the same source on its own (the honest one holds k1 and k2).
    const honest = await fixture.members[1].reader.extractView(config());
    const k1 = expectNonNull(honest.entries[0], "the k1 entry of M2's view");
    const header = {
      ...honest.header,
      viewRoot: buildMerkleTree([{ key: k1.key, value: k1.value }]).root,
    };
    const second: SignedView = {
      header,
      signature: signDigestHex(
        viewHeaderDigest(header),
        fixture.keyPairs.M2.privateKey,
      ),
      entries: [k1],
    };
    expect(viewHeaderDigest(second.header)).not.toBe(
      viewHeaderDigest(honest.header),
    );
    const { outcome, events } = await runOver(fixture, {
      injectedViews: [second],
    });
    const run = committed(outcome);

    // The run merges the first view of M2, and keeps the second as evidence.
    const mergedOfM2 = outcome.evidence.acceptedViews.find(
      (view) => view.header.readerId === "M2",
    );
    expect(mergedOfM2?.header.viewRoot).toBe(honest.header.viewRoot);
    expect(outcome.evidence.acceptedViews).toHaveLength(3);
    expect(outcome.evidence.rejectedViews).toHaveLength(1);
    expect(outcome.evidence.rejectedViews[0]?.reason).toBe(
      "duplicate-reader-view",
    );
    expect(outcome.evidence.rejectedViews[0]?.view).toEqual(second);
    expect(outcome.evidence.rejectedViews[0]?.detail).toContain("equivocation");
    const rejections = events.filter((event) => event.type === "view-rejected");
    expect(rejections).toEqual([
      {
        type: "view-rejected",
        readerId: "M2",
        reason: "duplicate-reader-view",
        detail: expect.stringContaining("equivocation"),
      },
    ]);

    // The run itself is sound; the judge blames exactly M2, for equivocation.
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    const report = judgeReport(run.evidence, fixture.pubKeyring);
    expect(report.blame).toEqual([
      { memberId: "M2", violations: ["member-equivocation"] },
    ]);
    expect([...judgeBlame(run.evidence, fixture.pubKeyring)]).toEqual(["M2"]);
  });
});

describe("Preparing is an act of the quorum", () => {
  /** A valid tuple with another d*: what a member prepares instead of the endorsed one. */
  const WRONG_TUPLE = {
    cStar: `0x${"11".repeat(32)}`,
    dStar: `0x${"22".repeat(32)}`,
    leafCount: 2,
    depth: 1,
  };

  test("a member that prepares a wrong tuple counts for nothing: the quorum of correct prepares prepares the escrow, and the run commits", async () => {
    const fixture = seededCommittee();
    const collected: AresRunEvent[] = [];
    // Changed on 2026-12-05: before, the member was the third, which the
    // prepare round asked after the quorum was in; now the round ends once
    // the quorum is in, so the member is the second, which the round reaches
    // before its quorum, and the third member's prepare completes the quorum.
    // M2 prepares another tuple.
    const outcome = await new AresMigrationRun({
      config: config(),
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
      observer: (event) => {
        collected.push(event);
      },
      rounds: { preparingTuples: { M2: WRONG_TUPLE } },
    }).execute();
    const run = committed(outcome);
    expect(await fixture.target.isCommitted()).toBe(true);
    // The escrow was prepared with the endorsed tuple, by the two correct prepares.
    const cStar = escrowLabelOf(run.cStarDigest);
    const dStar = escrowLabelOf(run.dStarDigest);
    expect(await fixture.target.preparedPair()).toEqual({ cStar, dStar });
    expect(await fixture.target.preparers(cStar, dStar, 2, 1)).toEqual([
      "M1",
      "M3",
    ]);
    // M2's prepare is recorded under its own tuple only.
    expect(
      await fixture.target.preparers(
        WRONG_TUPLE.cStar,
        WRONG_TUPLE.dStar,
        2,
        1,
      ),
    ).toEqual(["M2"]);
    // One event per prepare. The count is of the endorsed tuple's prepares: M2's
    // prepare is reported, and adds nothing to the count.
    expect(
      collected.filter((event) => event.type === "member-prepared"),
    ).toEqual([
      { type: "member-prepared", memberId: "M1", prepareCount: 1 },
      { type: "member-prepared", memberId: "M2", prepareCount: 1 },
      { type: "member-prepared", memberId: "M3", prepareCount: 2 },
    ]);
    const preparedAt = collected.findIndex(
      (event) => event.type === "escrow-prepared",
    );
    expect(preparedAt).toBeGreaterThan(-1);
    expect(
      collected
        .slice(0, preparedAt)
        .filter((event) => event.type === "member-prepared"),
    ).toHaveLength(3);
    expect(judgeVerifies(run.evidence, fixture.pubKeyring)).toBe(true);
  });

  test("a quorum of wrong tuples prepares the escrow with that tuple: the run aborts naming the members whose prepare of the plan is missing", async () => {
    const fixture = seededCommittee();
    const events: AresRunEvent[] = [];
    // Beyond what the protocol tolerates (a quorum of members preparing another
    // tuple), so no invariant guardrail here: the escrow ends up prepared with
    // a pair that was never endorsed, which the self-check reports below.
    const outcome = await new AresMigrationRun({
      config: config(),
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      observer: (event) => {
        events.push(event);
      },
      // M2 and M3 prepare the same wrong tuple; M1 alone prepares the endorsed one.
      rounds: {
        preparingTuples: { M2: WRONG_TUPLE, M3: WRONG_TUPLE },
      },
    }).execute();
    const run = aborted(outcome);
    expect(run.phase).toBe("migration");
    expect(run.reason).toBe("escrow-not-prepared");
    expect(run.members).toEqual(["M2", "M3"]);
    expect(run.detail).toBe(
      "1 distinct members prepared the escrow with the endorsed tuple, quorum Q_e = 2; " +
        `the escrow is prepared with another pair (${WRONG_TUPLE.cStar}, ${WRONG_TUPLE.dStar})`,
    );
    // The self-check names the state for what it is.
    const escrow = await readEscrowSnapshot(fixture.target);
    expect(
      violationsOf(() =>
        checkInvariants({
          config: config(),
          evidence: run.evidence,
          pubKeyring: fixture.pubKeyring,
          escrow,
          stateMachines: run.stateMachines,
        }),
      ),
    ).toContain(
      "ESCROW: the escrow is prepared with a pair that is not the endorsed (c*, d*)",
    );
    // Nothing of the plan was staged, approved or committed.
    expect(await fixture.target.stagedCount()).toBe(0);
    expect(await fixture.target.isCommitted()).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "layer-staged" ||
          event.type === "member-approved" ||
          event.type === "commit-recorded",
      ),
    ).toBe(false);
    expect(fixture.ledger.isFrozen).toBe(false);
    expect(run.evidence.commitRecord).toBeNull();
  });
});
