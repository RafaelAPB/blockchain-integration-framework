/*
 * Hardening: escrow TCB discipline (Section 3.5) through the port, and the
 * per-member state machine of Figure fig:stages.
 *
 * Escrow: the protocol core's escrow applies the rules of escrow-rules.ts
 * through the port's four entry points (prepare, stage, approve, commit). Every
 * refusal is typed and carries the name of the violation, a refusal leaves
 * the escrow untouched, and what the escrow reports (prepared pair, sizes,
 * staged set, approvals, commit record) is what it holds.
 *
 * State machine: the legal transition table is driven exhaustively - every
 * (from, to) pair NOT on a solid edge of fig:stages must throw the typed
 * IllegalPhaseTransitionError - and abort from every active phase must leave
 * a coherent evidence state (Aborted record carrying the evidence digest,
 * followed by the return to Idle).
 */

import {
  CommitRecord,
  EscrowDisciplineError,
  EscrowEntry,
  IllegalPhaseTransitionError,
  InMemoryTargetLedger,
  MemberPhase,
  MemberStateMachine,
  StagedPlanBatch,
  StagedPlanTransaction,
  planBodyHex,
  singleEntryBatchOf,
} from "../../../main/typescript/index";

import {
  ESCROW_COMMITTEE,
  ESCROW_QUORUM,
  EscrowFixture,
  approveQuorum,
  preparedEscrow,
  preparedEscrowFor,
  commitRecordFor,
  readyToCommit,
  stageAll,
} from "../utils/ares-test-harness";

const ALL_PHASES = [
  MemberPhase.Idle,
  MemberPhase.Invited,
  MemberPhase.Endorsed,
  MemberPhase.Extracting,
  MemberPhase.Consolidating,
  MemberPhase.Migrating,
  MemberPhase.Committed,
  MemberPhase.Aborted,
] as const;

/** Legal solid edges of fig:stages (checkpoint self-loop included). */
const LEGAL_EDGES: ReadonlyArray<readonly [MemberPhase, MemberPhase]> = [
  [MemberPhase.Idle, MemberPhase.Invited],
  [MemberPhase.Invited, MemberPhase.Endorsed],
  [MemberPhase.Endorsed, MemberPhase.Extracting],
  [MemberPhase.Extracting, MemberPhase.Consolidating],
  [MemberPhase.Consolidating, MemberPhase.Migrating],
  [MemberPhase.Migrating, MemberPhase.Committed],
  [MemberPhase.Migrating, MemberPhase.Migrating],
  [MemberPhase.Aborted, MemberPhase.Idle],
];

/** Phases a member may abort from: every active, non-terminal phase. */
const ABORTABLE = [
  MemberPhase.Invited,
  MemberPhase.Endorsed,
  MemberPhase.Extracting,
  MemberPhase.Consolidating,
  MemberPhase.Migrating,
] as const;

/** Drives a fresh machine to `target` along the legal forward path. */
function driveTo(target: MemberPhase): MemberStateMachine {
  const machine = new MemberStateMachine(`member-${target}`);
  const path = [
    MemberPhase.Idle,
    MemberPhase.Invited,
    MemberPhase.Endorsed,
    MemberPhase.Extracting,
    MemberPhase.Consolidating,
    MemberPhase.Migrating,
    MemberPhase.Committed,
  ];
  for (let i = 1; i <= path.indexOf(target); i += 1) {
    machine.transitionTo(path[i]);
  }
  return machine;
}

// ---- Escrow TCB discipline ------------------------------------------------------

/** A bytes32 label none of these escrows is prepared with. */
const FOREIGN_LABEL = `0x${"99".repeat(32)}`;

/** The refusal of an escrow call: typed, and named after the rule it broke. */
async function refusalOf(
  call: () => Promise<unknown>,
): Promise<EscrowDisciplineError> {
  try {
    await call();
  } catch (error) {
    if (error instanceof EscrowDisciplineError) {
      return error;
    }
    throw new Error(`expected an EscrowDisciplineError, got ${String(error)}`);
  }
  throw new Error("expected the escrow to refuse the call");
}

/** The plan's transactions as the escrow reports them once staged. */
function asStaged(
  transactions: readonly StagedPlanTransaction[],
): readonly EscrowEntry[] {
  return [...transactions]
    .sort((left, right) => left.index - right.index)
    .map(({ layer, key, value }) => ({ layer, key, value }));
}

describe("Escrow TCB discipline (hardened)", () => {
  test("nothing is staged, approved or committed before the escrow is prepared", async () => {
    const plan = await preparedEscrow(2);
    const target = new InMemoryTargetLedger({
      ledgerId: "mock-target",
      committee: ESCROW_COMMITTEE,
      quorum: ESCROW_QUORUM,
    });
    const first = plan.transactions[0];
    if (first === undefined) {
      throw new Error("fixture error: the plan has no transaction");
    }
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(plan.cStar, plan.dStar, singleEntryBatchOf(first)),
        )
      ).violation,
    ).toBe("staging-before-prepared");
    expect(
      (await refusalOf(() => target.approve("M1", plan.cStar, plan.dStar)))
        .violation,
    ).toBe("staging-before-prepared");
    expect(
      (await refusalOf(() => target.commit(commitRecordFor(plan)))).violation,
    ).toBe("commit-before-prepared");
    expect(await target.stagedCount()).toBe(0);
    expect(await target.approvals()).toEqual([]);
    expect(await target.activationCount()).toBe(0);
  });

  test("prepare needs bytes32 labels, at least one transaction and the depth of a tree of that many leaves", async () => {
    const plan = await preparedEscrow(4);
    const target = new InMemoryTargetLedger({
      ledgerId: "mock-target",
      committee: ESCROW_COMMITTEE,
      quorum: ESCROW_QUORUM,
    });
    const prepare = (cStar: string, leafCount: number, depth: number) =>
      refusalOf(() =>
        target.prepare("M1", cStar, plan.dStar, leafCount, depth),
      );
    expect((await prepare("c*", 4, 2)).violation).toBe("invalid-prepare");
    expect((await prepare(plan.cStar, 0, 0)).violation).toBe("invalid-prepare");
    expect((await prepare(plan.cStar, 4, 1)).violation).toBe("invalid-prepare");
    expect((await prepare(plan.cStar, 4, 3)).violation).toBe("invalid-prepare");
    expect(await target.isPrepared()).toBe(false);
    expect(await target.preparedPair()).toEqual({ cStar: "", dStar: "" });
    expect(await target.preparers(plan.cStar, plan.dStar, 4, 2)).toEqual([]);
    // Four leaves make a tree of two levels; the quorum prepares it.
    await target.prepare("M1", plan.cStar, plan.dStar, 4, 2);
    expect(await target.isPrepared()).toBe(false);
    await target.prepare("M2", plan.cStar, plan.dStar, 4, 2);
    expect(await target.isPrepared()).toBe(true);
    expect(await target.preparedPair()).toEqual({
      cStar: plan.cStar,
      dStar: plan.dStar,
    });
    expect(await target.leafCount()).toBe(4);
    expect(await target.depth()).toBe(2);
    expect(await target.isPrepared()).toBe(true);
  });

  test("a member prepares a tuple once, another tuple counts for nothing, and nothing prepares after the commit", async () => {
    const fixture = await readyToCommit(2);
    const { target } = fixture;
    // M1 prepared the plan's tuple already (the fixture's quorum).
    expect(
      (
        await refusalOf(() =>
          target.prepare("M1", fixture.cStar, fixture.dStar, 2, 1),
        )
      ).violation,
    ).toBe("already-prepared");
    // M3 prepares another tuple: it is recorded, and it changes nothing the
    // escrow is prepared with.
    await target.prepare("M3", fixture.cStar, FOREIGN_LABEL, 2, 1);
    expect(await target.preparedPair()).toEqual({
      cStar: fixture.cStar,
      dStar: fixture.dStar,
    });
    expect(await target.preparers(fixture.cStar, FOREIGN_LABEL, 2, 1)).toEqual([
      "M3",
    ]);
    expect(await target.preparers(fixture.cStar, fixture.dStar, 2, 1)).toEqual([
      "M1",
      "M2",
    ]);
    await target.commit(commitRecordFor(fixture));
    expect(
      (
        await refusalOf(() =>
          target.prepare("M3", fixture.cStar, fixture.dStar, 2, 1),
        )
      ).violation,
    ).toBe("staging-after-commit");
  });

  test("one member cannot prepare the escrow: the quorum of distinct members prepares it", async () => {
    const plan = await preparedEscrow(2);
    const target = new InMemoryTargetLedger({
      ledgerId: "mock-target",
      committee: ESCROW_COMMITTEE,
      quorum: ESCROW_QUORUM,
    });
    await target.prepare("M1", plan.cStar, plan.dStar, 2, 1);
    expect(await target.isPrepared()).toBe(false);
    expect(await target.preparedPair()).toEqual({ cStar: "", dStar: "" });
    const first = plan.transactions[0];
    if (first === undefined) {
      throw new Error("fixture error: the plan has no transaction");
    }
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(plan.cStar, plan.dStar, singleEntryBatchOf(first)),
        )
      ).violation,
    ).toBe("staging-before-prepared");
    expect(
      (
        await refusalOf(() =>
          target.prepare("Outsider", plan.cStar, plan.dStar, 2, 1),
        )
      ).violation,
    ).toBe("not-a-member");
    // The second member prepares: the quorum prepares the escrow.
    await target.prepare("M2", plan.cStar, plan.dStar, 2, 1);
    expect(await target.isPrepared()).toBe(true);
    expect(await target.preparedPair()).toEqual({
      cStar: plan.cStar,
      dStar: plan.dStar,
    });
    expect(await target.preparers(plan.cStar, plan.dStar, 2, 1)).toEqual([
      "M1",
      "M2",
    ]);
    // A member outside the committee never prepared anything.
    expect(await target.preparers(plan.cStar, plan.dStar, 2, 1)).not.toContain(
      "Outsider",
    );
  });

  test("staged state is never readable as final state before the commit", async () => {
    const fixture = await preparedEscrow(3);
    await stageAll(fixture);
    const { target } = fixture;
    expect(await target.finalState()).toBeNull();
    expect(await target.commitRecord()).toBeNull();
    expect(await target.isPrepared()).toBe(true);
    expect(await target.isCommitted()).toBe(false);
    expect(await target.stagedEntries()).toEqual(
      asStaged(fixture.transactions),
    );
    expect(await target.stagedCount()).toBe(3);
    expect(await target.fullyStaged()).toBe(true);
    // Approvals do not deliver anything either.
    await approveQuorum(fixture);
    expect(await target.finalState()).toBeNull();
    await target.commit(commitRecordFor(fixture));
    const finalState = await target.finalState();
    if (finalState === null) {
      throw new Error("expected a delivered state after the commit");
    }
    expect(Object.fromEntries(finalState)).toEqual({
      k1: "v1",
      k2: "v2",
      k3: "v3",
    });
  });

  test("a transaction outside the plan is refused, whatever its index or proof", async () => {
    const fixture = await preparedEscrow(3);
    const { target } = fixture;
    const [first, second] = fixture.transactions;
    if (first === undefined || second === undefined) {
      throw new Error("fixture error: the plan needs two transactions");
    }
    // Another value under the index and proof of a plan transaction.
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            fixture.cStar,
            fixture.dStar,
            singleEntryBatchOf({
              ...first,
              value: "tampered",
            }),
          ),
        )
      ).violation,
    ).toBe("proof-invalid");
    // A plan transaction presented at another leaf index.
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            fixture.cStar,
            fixture.dStar,
            singleEntryBatchOf({
              ...first,
              index: second.index,
              proof: second.proof,
            }),
          ),
        )
      ).violation,
    ).toBe("proof-invalid");
    // A proof of the wrong length for the tree.
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            fixture.cStar,
            fixture.dStar,
            singleEntryBatchOf({
              ...first,
              proof: [],
            }),
          ),
        )
      ).violation,
    ).toBe("proof-invalid");
    // A leaf index beyond the plan.
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            fixture.cStar,
            fixture.dStar,
            singleEntryBatchOf({ ...first, index: 3 }),
          ),
        )
      ).violation,
    ).toBe("invalid-batch");
    // Other labels: a transaction copied from another run.
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            fixture.cStar,
            FOREIGN_LABEL,
            singleEntryBatchOf(second),
          ),
        )
      ).violation,
    ).toBe("labels-mismatch");
    // An empty key.
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            fixture.cStar,
            fixture.dStar,
            singleEntryBatchOf({
              ...first,
              key: "",
            }),
          ),
        )
      ).violation,
    ).toBe("invalid-entry");
    expect(await target.stagedCount()).toBe(0);
    expect(await target.fullyStaged()).toBe(false);
    // The honest transactions are still accepted afterwards.
    await stageAll(fixture);
    expect(await target.fullyStaged()).toBe(true);
  });

  test("a resubmission changes nothing; another transaction at a staged index is refused", async () => {
    const fixture = await preparedEscrow(2);
    const { target } = fixture;
    const [first] = fixture.transactions;
    if (first === undefined) {
      throw new Error("fixture error: the plan has no transaction");
    }
    await target.storeBatch(
      fixture.cStar,
      fixture.dStar,
      singleEntryBatchOf(first),
    );
    await target.storeBatch(
      fixture.cStar,
      fixture.dStar,
      singleEntryBatchOf(first),
    );
    await target.storeBatch(
      fixture.cStar,
      fixture.dStar,
      singleEntryBatchOf(first),
    );
    expect(await target.stagedCount()).toBe(1);
    expect(await target.stagedEntries()).toEqual(asStaged([first]));
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(fixture.cStar, fixture.dStar, {
            ...singleEntryBatchOf(first),
            entries: [
              planBodyHex({
                layer: first.layer,
                key: first.key,
                value: "another",
              }),
            ],
          }),
        )
      ).violation,
    ).toBe("proof-invalid");
    expect(await target.stagedCount()).toBe(1);
  });

  test("the plan may be staged in any order: every leaf is held at its index once it is the plan", async () => {
    const fixture = await preparedEscrow(5);
    const { target } = fixture;
    const reversed = [...fixture.transactions].reverse();
    for (const [position, transaction] of reversed.entries()) {
      await target.storeBatch(
        fixture.cStar,
        fixture.dStar,
        singleEntryBatchOf(transaction),
      );
      expect(await target.stagedCount()).toBe(position + 1);
      expect(await target.isStaged(transaction.index)).toBe(true);
    }
    expect(await target.stagedCount()).toBe(5);
    expect(await target.fullyStaged()).toBe(true);
    expect(await target.stagedEntries()).toEqual(
      [...fixture.transactions]
        .sort((left, right) => left.index - right.index)
        .map(({ layer, key, value }) => ({ layer, key, value })),
    );
  });

  test("a commit needs the quorum of distinct approvals, one per member", async () => {
    const fixture = await preparedEscrow(2);
    await stageAll(fixture);
    const { target, cStar, dStar } = fixture;
    const record = commitRecordFor(fixture);
    expect((await refusalOf(() => target.commit(record))).violation).toBe(
      "commit-without-quorum",
    );
    await target.approve("M1", cStar, dStar);
    expect((await refusalOf(() => target.commit(record))).violation).toBe(
      "commit-without-quorum",
    );
    // The same member does not count twice.
    expect(
      (await refusalOf(() => target.approve("M1", cStar, dStar))).violation,
    ).toBe("already-approved");
    expect(
      (await refusalOf(() => target.approve("Outsider", cStar, dStar)))
        .violation,
    ).toBe("not-a-member");
    expect(
      (await refusalOf(() => target.approve("M2", cStar, FOREIGN_LABEL)))
        .violation,
    ).toBe("labels-mismatch");
    expect(await target.approvals()).toEqual(["M1"]);
    expect(await target.isCommitted()).toBe(false);
    await target.approve("M2", cStar, dStar);
    // Q_e = 2 approvals are on the escrow; they deliver nothing by themselves.
    expect(await target.approvals()).toEqual(["M1", "M2"]);
    expect(await target.finalState()).toBeNull();
    await target.commit(record);
    expect((await target.commitRecord())?.approvers).toEqual(["M1", "M2"]);
  });

  test("a commit needs every transaction of the plan, even with the quorum of approvals", async () => {
    const fixture = await preparedEscrow(3);
    const { target } = fixture;
    const [first, second, third] = fixture.transactions;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("fixture error: the plan needs three transactions");
    }
    await target.storeBatch(
      fixture.cStar,
      fixture.dStar,
      singleEntryBatchOf(first),
    );
    await target.storeBatch(
      fixture.cStar,
      fixture.dStar,
      singleEntryBatchOf(second),
    );
    await approveQuorum(fixture);
    expect(await target.fullyStaged()).toBe(false);
    expect(
      (await refusalOf(() => target.commit(commitRecordFor(fixture))))
        .violation,
    ).toBe("plan-not-fully-staged");
    // The refused commit is inert.
    expect(await target.isCommitted()).toBe(false);
    expect(await target.activationCount()).toBe(0);
    expect(await target.finalState()).toBeNull();
    expect(await target.approvals()).toEqual(["M1", "M2"]);
    // The missing transaction completes the plan; the commit goes through.
    await target.storeBatch(
      fixture.cStar,
      fixture.dStar,
      singleEntryBatchOf(third),
    );
    expect(await target.fullyStaged()).toBe(true);
    await target.commit(commitRecordFor(fixture));
    expect(await target.isCommitted()).toBe(true);
  });

  test("commit is exactly-once: the second commit is refused and is inert", async () => {
    const fixture = await readyToCommit(2);
    const { target } = fixture;
    await target.commit(commitRecordFor(fixture));
    const finalBefore = await target.finalState();
    const recordBefore = await target.commitRecord();
    expect(
      (await refusalOf(() => target.commit(commitRecordFor(fixture))))
        .violation,
    ).toBe("already-committed");
    expect(await target.activationCount()).toBe(1);
    expect(await target.finalState()).toEqual(finalBefore);
    expect(await target.commitRecord()).toEqual(recordBefore);
  });

  test("the commit record the escrow holds names the pair, the approvers and the count, and nothing it cannot verify", async () => {
    const fixture = await readyToCommit(3);
    const { target } = fixture;
    const record = commitRecordFor(fixture);
    await target.commit(record);
    // As the contract reports itself: committed, and no longer prepared.
    expect(await target.isCommitted()).toBe(true);
    expect(await target.isPrepared()).toBe(false);
    expect(await target.activationCount()).toBe(1);
    expect(await target.fullyStaged()).toBe(false);
    expect(await target.preparedPair()).toEqual({
      cStar: fixture.cStar,
      dStar: fixture.dStar,
    });
    expect(await target.commitRecord()).toEqual({
      cStar: record.cStar,
      dStar: record.dStar,
      approvers: ["M1", "M2"],
      transactionCount: 3,
    });
    expect(await target.approvals()).toEqual(["M1", "M2"]);
    expect(await target.leafCount()).toBe(3);
  });

  test("nothing is staged or approved after the commit", async () => {
    const fixture = await readyToCommit(2);
    const { target } = fixture;
    await target.commit(commitRecordFor(fixture));
    const first = fixture.transactions[0];
    if (first === undefined) {
      throw new Error("fixture error: the plan has no transaction");
    }
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            fixture.cStar,
            fixture.dStar,
            singleEntryBatchOf(first),
          ),
        )
      ).violation,
    ).toBe("staging-after-commit");
    expect(
      (
        await refusalOf(() =>
          target.approve("M3", fixture.cStar, fixture.dStar),
        )
      ).violation,
    ).toBe("staging-after-commit");
    expect(await target.approvals()).toEqual(["M1", "M2"]);
    expect(await target.stagedCount()).toBe(2);
  });

  test("the commit record must name the prepared pair; the rest of it is the core's, not the escrow's", async () => {
    const fixture = await readyToCommit(2);
    const { target } = fixture;
    const record = commitRecordFor(fixture);
    expect(
      (
        await refusalOf(() =>
          target.commit({ ...record, cStar: FOREIGN_LABEL }),
        )
      ).violation,
    ).toBe("labels-mismatch");
    expect(
      (
        await refusalOf(() =>
          target.commit({ ...record, dStar: FOREIGN_LABEL }),
        )
      ).violation,
    ).toBe("labels-mismatch");
    // Refusals leave the escrow ready to commit the honest record.
    await target.commit(record);
    expect(await target.isCommitted()).toBe(true);
  });

  test("the escrow reads nothing of the record but its labels: the checkpoint and the endorsement lists stay off the ledger", async () => {
    const fixture = await readyToCommit(2);
    const { target } = fixture;
    const record = commitRecordFor(fixture);
    await target.commit({
      ...record,
      finalCheckpoint: `0x${"12".repeat(32)}`,
      cStarEndorsements: [],
      dStarEndorsements: [],
    });
    // The record the escrow holds carries what it could verify itself.
    expect(await target.commitRecord()).toEqual({
      cStar: record.cStar,
      dStar: record.dStar,
      approvers: ["M1", "M2"],
      transactionCount: 2,
    });
    const held = await target.commitRecord();
    if (held === null) {
      throw new Error("expected the record the escrow holds");
    }
    expect(Object.keys(held)).toEqual([
      "cStar",
      "dStar",
      "approvers",
      "transactionCount",
    ]);
  });

  test("hostile arguments fail closed with a typed refusal, never a TypeError", async () => {
    const fixture = await preparedEscrow(2);
    const { target } = fixture;
    const first = fixture.transactions[0];
    if (first === undefined) {
      throw new Error("fixture error: the plan has no transaction");
    }
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            fixture.cStar,
            fixture.dStar,
            null as unknown as StagedPlanBatch,
          ),
        )
      ).violation,
    ).toBe("invalid-batch");
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(
            undefined as unknown as string,
            fixture.dStar,
            singleEntryBatchOf(first),
          ),
        )
      ).violation,
    ).toBe("labels-mismatch");
    expect(
      (
        await refusalOf(() =>
          target.storeBatch(fixture.cStar, fixture.dStar, {
            ...singleEntryBatchOf(first),
            proof: "not-an-array" as unknown as readonly string[],
          }),
        )
      ).violation,
    ).toBe("invalid-batch");
    expect(
      (
        await refusalOf(() =>
          target.approve(42 as unknown as string, fixture.cStar, fixture.dStar),
        )
      ).violation,
    ).toBe("not-a-member");
    // A commit record that is no object is refused, typed, by the first rule
    // that applies: here the quorum, no approval being recorded.
    expect(
      (await refusalOf(() => target.commit(null as unknown as CommitRecord)))
        .violation,
    ).toBe("commit-without-quorum");
    expect(
      (await refusalOf(() => target.commit(7 as unknown as CommitRecord)))
        .violation,
    ).toBe("commit-without-quorum");
    expect(await target.stagedCount()).toBe(0);
    expect(await target.activationCount()).toBe(0);
  });

  test("the committee needs distinct members and a quorum between one and all", () => {
    const refused = (
      committee: readonly string[],
      quorum: number,
    ): EscrowDisciplineError => {
      try {
        new InMemoryTargetLedger({
          ledgerId: "mock-target",
          committee,
          quorum,
        });
      } catch (error) {
        if (error instanceof EscrowDisciplineError) {
          return error;
        }
        throw error;
      }
      throw new Error("expected the deployment of the escrow to be refused");
    };
    expect(refused(["M1", "M1"], 1).violation).toBe("invalid-committee");
    expect(refused(["M1", "M2"], 0).violation).toBe("invalid-committee");
    expect(refused(["M1", "M2"], 3).violation).toBe("invalid-committee");
    expect(refused([], 1).violation).toBe("invalid-committee");
    expect(refused(["M1", ""], 1).violation).toBe("invalid-committee");
  });

  test("a key is written by one leaf only: the second leaf that writes it is refused, whichever stages first", async () => {
    const writtenTwice = [
      { layer: 0, key: "k", value: "a" },
      { layer: 1, key: "k", value: "b" },
    ];
    for (const plan of [writtenTwice, [...writtenTwice].reverse()]) {
      const fixture: EscrowFixture = await preparedEscrowFor(plan);
      const [first, second] = fixture.transactions;
      if (first === undefined || second === undefined) {
        throw new Error("fixture error: two leaves expected");
      }
      // Both leaves are the plan's: the first one stages.
      await fixture.target.storeBatch(
        fixture.cStar,
        fixture.dStar,
        singleEntryBatchOf(first),
      );
      expect(
        (
          await refusalOf(() =>
            fixture.target.storeBatch(
              fixture.cStar,
              fixture.dStar,
              singleEntryBatchOf(second),
            ),
          )
        ).violation,
      ).toBe("duplicate-key");
      expect(await fixture.target.stagedCount()).toBe(1);
      // Such a plan never stages completely: even the quorum cannot commit it.
      await approveQuorum(fixture);
      expect(
        (await refusalOf(() => fixture.target.commit(commitRecordFor(fixture))))
          .violation,
      ).toBe("plan-not-fully-staged");
      expect(await fixture.target.finalState()).toBeNull();
    }
  });
});

// ---- State machine ---------------------------------------------------------------

describe("State machine: exhaustive transition-table complement (fig:stages)", () => {
  // The Aborted phase is never a resting state: abort() executes the
  // Aborted -> Idle return edge internally, so no (Aborted, to) pair is
  // reachable through transitionTo.
  const RESTING_PHASES = ALL_PHASES.filter(
    (phase) => phase !== MemberPhase.Aborted,
  );

  test("every illegal transitionTo throws the typed error; every legal edge works", () => {
    for (const from of RESTING_PHASES) {
      for (const to of ALL_PHASES) {
        const machine = driveTo(from);
        const legal = LEGAL_EDGES.some(
          ([edgeFrom, edgeTo]) => edgeFrom === from && edgeTo === to,
        );
        if (legal) {
          machine.transitionTo(to);
          expect(machine.phase).toBe(to);
        } else {
          expect(() => machine.transitionTo(to)).toThrow(
            IllegalPhaseTransitionError,
          );
          // The failed transition leaves the machine unchanged.
          expect(machine.phase).toBe(from);
        }
      }
    }
  });

  test("abort from every active phase leaves a coherent evidence state", () => {
    for (const phase of ABORTABLE) {
      const machine = driveTo(phase);
      if (phase === MemberPhase.Migrating) {
        machine.recordCheckpoint(); // legal only in Migrating
      }
      machine.abort("evidence-digest-42");
      expect(machine.phase).toBe(MemberPhase.Idle);
      expect(machine.isActive()).toBe(false);
      const records = machine.transitions;
      const abortRecord = records.find(
        (record) => record.to === MemberPhase.Aborted,
      );
      if (abortRecord === undefined) {
        throw new Error("expected an Aborted transition record");
      }
      expect(abortRecord.from).toBe(phase);
      expect(abortRecord.evidenceDigest).toBe("evidence-digest-42");
      // The Aborted -> Idle return is recorded and carries no evidence.
      const returnRecord = records[records.length - 1];
      expect(returnRecord.from).toBe(MemberPhase.Aborted);
      expect(returnRecord.to).toBe(MemberPhase.Idle);
      expect(returnRecord.evidenceDigest).toBeUndefined();
      // Coherent history: the abort replaces any pending forward edge.
      expect(
        records.filter((record) => record.to === MemberPhase.Aborted),
      ).toHaveLength(1);
    }
  });

  test("abort is refused from Idle, Committed and Aborted", () => {
    for (const phase of [MemberPhase.Idle, MemberPhase.Committed]) {
      const machine = driveTo(phase);
      expect(() => machine.abort("e")).toThrow(IllegalPhaseTransitionError);
      expect(machine.phase).toBe(phase);
    }
    const machine = driveTo(MemberPhase.Migrating);
    machine.abort("e");
    expect(() => machine.abort("e")).toThrow(IllegalPhaseTransitionError);
    expect(machine.phase).toBe(MemberPhase.Idle);
  });

  test("recordCheckpoint is refused outside Migrating and self-loops inside", () => {
    for (const phase of ALL_PHASES) {
      const machine = driveTo(phase);
      if (phase === MemberPhase.Migrating) {
        machine.recordCheckpoint();
        const last = machine.transitions[machine.transitions.length - 1];
        expect(last.from).toBe(MemberPhase.Migrating);
        expect(last.to).toBe(MemberPhase.Migrating);
      } else {
        expect(() => machine.recordCheckpoint()).toThrow(
          IllegalPhaseTransitionError,
        );
      }
    }
  });

  test("after Committed or an abort cycle no forward edge is available (Aborted returns to service via Idle)", () => {
    const committed = driveTo(MemberPhase.Committed);
    for (const to of ALL_PHASES) {
      expect(() => committed.transitionTo(to)).toThrow(
        IllegalPhaseTransitionError,
      );
    }
    const aborted = driveTo(MemberPhase.Consolidating);
    aborted.abort("e");
    // Aborted is terminal for the run; only the return edge to Idle exists.
    expect(() => aborted.transitionTo(MemberPhase.Extracting)).toThrow(
      IllegalPhaseTransitionError,
    );
    expect(aborted.phase).toBe(MemberPhase.Idle);
    // The member may serve a NEW run from Idle.
    expect(() => aborted.transitionTo(MemberPhase.Invited)).not.toThrow();
  });
});
