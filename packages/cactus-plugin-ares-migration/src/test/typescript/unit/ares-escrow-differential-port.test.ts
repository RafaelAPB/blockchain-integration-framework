/*
 * The protocol core's escrow is the third implementation of the escrow
 * discipline, after the Solidity contract and the chaincode. This suite
 * drives it through the port (InMemoryTargetLedger) over the committed
 * differential fixture: the plans whose digest, leaf indices and proofs the
 * Foundry suite and the chaincode tests replay as well. The three
 * implementations must take and refuse the same calls.
 *
 * The expected deliveries are computed here independently of the escrow:
 * by layer, and by leaf index inside a layer, so that a key written in two
 * layers keeps the value of the higher one.
 */

import { readFileSync } from "fs";

import {
  EscrowDisciplineError,
  InMemoryTargetLedger,
  PlanTransaction,
  StagedPlanTransaction,
  buildPlanTree,
  keccak256Hashing,
  singleEntryBatchOf,
} from "../../../main/typescript/index";

import {
  ESCROW_FIXTURE_PATH,
  FIXTURE_MEMBERS,
  FIXTURE_QUORUM,
  EscrowFixture,
  FixtureCase,
  FixtureTransaction,
} from "../utils/escrow-fixture";

/** The fixture as committed, the file the contract and the chaincode tests read. */
const committed: EscrowFixture = JSON.parse(
  readFileSync(ESCROW_FIXTURE_PATH, "utf8"),
) as EscrowFixture;

/** A fixture transaction as the port's stage takes it. */
function asStaged(transaction: FixtureTransaction): StagedPlanTransaction {
  return {
    layer: transaction.layer,
    key: transaction.key,
    value: transaction.value,
    index: transaction.index,
    leaf: transaction.leaf,
    proof: transaction.proof,
  };
}

/**
 * An escrow deployed as the fixture's, prepared for one of the fixture's plans
 * by the quorum of its members.
 */
async function preparedEscrowFor(
  plan: FixtureCase,
): Promise<InMemoryTargetLedger> {
  const target = new InMemoryTargetLedger({
    ledgerId: `fixture:${plan.name}`,
    committee: FIXTURE_MEMBERS,
    quorum: FIXTURE_QUORUM,
  });
  await prepareUpTo(target, plan, FIXTURE_QUORUM);
  return target;
}

/** The first `count` members of the fixture prepare the escrow with the plan's tuple. */
async function prepareUpTo(
  target: InMemoryTargetLedger,
  plan: FixtureCase,
  count: number,
): Promise<void> {
  for (const memberId of FIXTURE_MEMBERS.slice(0, count)) {
    await target.prepare(
      memberId,
      plan.cStar,
      plan.dStar,
      plan.leafCount,
      plan.depth,
    );
  }
}

/** The state a plan delivers: layer by layer, leaf index by leaf index inside a layer. */
function deliveredBy(plan: FixtureCase): Readonly<Record<string, string>> {
  const delivered: Record<string, string> = {};
  const ordered = [...plan.transactions].sort(
    (left, right) => left.layer - right.layer || left.index - right.index,
  );
  for (const transaction of ordered) {
    delivered[transaction.key] = transaction.value;
  }
  return delivered;
}

/** The refusal of an escrow call: typed, and named after the rule it broke. */
async function refusalOf(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (error) {
    if (error instanceof EscrowDisciplineError) {
      return error.violation;
    }
    throw new Error(`expected an EscrowDisciplineError, got ${String(error)}`);
  }
  throw new Error("expected the escrow to refuse the call");
}

describe.each(committed.cases.map((plan) => [plan.name, plan] as const))(
  "The core's escrow over the fixture plan %s",
  (_name, plan) => {
    test("takes every transaction of the plan in any order, and delivers the committed state on the quorum", async () => {
      const target = await preparedEscrowFor(plan);
      const staged = plan.transactions.map(asStaged).reverse();
      expect(staged.length).toBe(plan.leafCount);
      for (const transaction of staged) {
        await target.storeBatch(
          plan.cStar,
          plan.dStar,
          singleEntryBatchOf(transaction),
        );
      }
      // A resubmission changes nothing.
      const again = staged[0];
      if (again === undefined) {
        throw new Error("fixture error: a plan with no transaction");
      }
      await target.storeBatch(
        plan.cStar,
        plan.dStar,
        singleEntryBatchOf(again),
      );
      expect(await target.stagedCount()).toBe(plan.leafCount);
      expect(await target.fullyStaged()).toBe(true);
      // The escrow holds every leaf of the plan, at its index.
      for (const transaction of staged) {
        expect(await target.isStaged(transaction.index)).toBe(true);
      }
      expect(await target.isPrepared()).toBe(true);
      expect(await target.finalState()).toBeNull();

      // Below the quorum the commit is refused, and the refusal is inert.
      const checkpoint = `0x${"ef".repeat(32)}`;
      const record = {
        cStar: plan.cStar,
        cStarEndorsements: [],
        dStar: plan.dStar,
        dStarEndorsements: [],
        finalCheckpoint: checkpoint,
      };
      await target.approve(FIXTURE_MEMBERS[0] ?? "", plan.cStar, plan.dStar);
      expect(await refusalOf(() => target.commit(record))).toBe(
        "commit-without-quorum",
      );
      expect(await target.isCommitted()).toBe(false);

      for (const memberId of FIXTURE_MEMBERS.slice(1, FIXTURE_QUORUM)) {
        await target.approve(memberId, plan.cStar, plan.dStar);
      }
      await target.commit(record);
      const finalState = await target.finalState();
      if (finalState === null) {
        throw new Error("final state unexpectedly null after the commit");
      }
      expect(Object.fromEntries(finalState)).toEqual(deliveredBy(plan));
      // The record the escrow holds is what it could verify itself.
      expect(await target.commitRecord()).toEqual({
        cStar: plan.cStar,
        dStar: plan.dStar,
        approvers: FIXTURE_MEMBERS.slice(0, FIXTURE_QUORUM),
        transactionCount: plan.leafCount,
      });
      expect(await target.activationCount()).toBe(1);
      expect(await target.isPrepared()).toBe(false);
    });

    test("refuses the calls the rules refuse, by name, and stays as it was", async () => {
      const target = await preparedEscrowFor(plan);
      const firstFixture = plan.transactions[0];
      if (firstFixture === undefined) {
        throw new Error("fixture error: a plan with no transaction");
      }
      const first = asStaged(firstFixture);
      const before = JSON.stringify(target.escrowState());

      // Another transaction under the first one's proof: not the plan's.
      expect(
        await refusalOf(() =>
          target.storeBatch(
            plan.cStar,
            plan.dStar,
            singleEntryBatchOf({
              ...first,
              value: `${first.value}-forged`,
            }),
          ),
        ),
      ).toBe("proof-invalid");
      // A proof at another leaf index.
      expect(
        await refusalOf(() =>
          target.storeBatch(
            plan.cStar,
            plan.dStar,
            singleEntryBatchOf({
              ...first,
              index: first.index + 1,
            }),
          ),
        ),
      ).toBe(
        first.index + 1 < plan.leafCount ? "proof-invalid" : "invalid-batch",
      );
      // Other labels than the pair the escrow is prepared with.
      expect(
        await refusalOf(() =>
          target.storeBatch(
            plan.cStar,
            `0x${"99".repeat(32)}`,
            singleEntryBatchOf(first),
          ),
        ),
      ).toBe("labels-mismatch");
      expect(
        await refusalOf(() =>
          target.approve(
            FIXTURE_MEMBERS[0] ?? "",
            plan.cStar,
            `0x${"99".repeat(32)}`,
          ),
        ),
      ).toBe("labels-mismatch");
      // A member outside the committee.
      expect(
        await refusalOf(() =>
          target.approve("Outsider", plan.cStar, plan.dStar),
        ),
      ).toBe("not-a-member");
      // Nothing before preparing: another preparing, a commit before the quorum.
      expect(
        await refusalOf(() =>
          target.prepare(
            FIXTURE_MEMBERS[0] ?? "",
            plan.cStar,
            plan.dStar,
            plan.leafCount,
            plan.depth,
          ),
        ),
      ).toBe("already-prepared");
      // A member outside the committee cannot prepare.
      expect(
        await refusalOf(() =>
          target.prepare(
            "Outsider",
            plan.cStar,
            plan.dStar,
            plan.leafCount,
            plan.depth,
          ),
        ),
      ).toBe("not-a-member");
      expect(
        await refusalOf(() =>
          target.commit({
            cStar: plan.cStar,
            cStarEndorsements: [],
            dStar: plan.dStar,
            dStarEndorsements: [],
            finalCheckpoint: `0x${"ef".repeat(32)}`,
          }),
        ),
      ).toBe("commit-without-quorum");
      // Every refusal left the escrow exactly as it was.
      expect(JSON.stringify(target.escrowState())).toBe(before);
      expect(await target.stagedCount()).toBe(0);
      expect(await target.approvals()).toEqual([]);
    });

    test("one transaction short of the plan: the commit is refused even with the quorum of approvals", async () => {
      const target = await preparedEscrowFor(plan);
      const first = plan.transactions[0];
      if (first === undefined) {
        throw new Error("fixture error: a plan with no transaction");
      }
      // Everything but the first transaction is staged.
      for (const transaction of plan.transactions.slice(1)) {
        await target.storeBatch(
          plan.cStar,
          plan.dStar,
          singleEntryBatchOf(asStaged(transaction)),
        );
      }
      for (const memberId of FIXTURE_MEMBERS.slice(0, FIXTURE_QUORUM)) {
        await target.approve(memberId, plan.cStar, plan.dStar);
      }
      expect(await target.approvals()).toHaveLength(FIXTURE_QUORUM);
      expect(await target.fullyStaged()).toBe(false);
      const record = {
        cStar: plan.cStar,
        cStarEndorsements: [],
        dStar: plan.dStar,
        dStarEndorsements: [],
        finalCheckpoint: `0x${"ef".repeat(32)}`,
      };
      expect(await refusalOf(() => target.commit(record))).toBe(
        "plan-not-fully-staged",
      );
      expect(await target.isCommitted()).toBe(false);
      expect(await target.finalState()).toBeNull();
      expect(await target.activationCount()).toBe(0);

      // The missing transaction completes the plan, and the commit goes through.
      await target.storeBatch(
        plan.cStar,
        plan.dStar,
        singleEntryBatchOf(asStaged(first)),
      );
      expect(await target.fullyStaged()).toBe(true);
      await target.commit(record);
      expect(await target.isCommitted()).toBe(true);
      expect(await target.activationCount()).toBe(1);
    });

    test("prepare needs the depth of a tree with that many leaves", async () => {
      const target = new InMemoryTargetLedger({
        ledgerId: `fixture:${plan.name}:depth`,
        committee: FIXTURE_MEMBERS,
        quorum: FIXTURE_QUORUM,
      });
      expect(
        await refusalOf(() =>
          target.prepare(
            FIXTURE_MEMBERS[0] ?? "",
            plan.cStar,
            plan.dStar,
            plan.leafCount,
            plan.depth + 1,
          ),
        ),
      ).toBe("invalid-prepare");
      expect(await target.isPrepared()).toBe(false);
      expect(await target.preparedPair()).toEqual({ cStar: "", dStar: "" });
    });

    test("the fixture is what the core computes: d*, the leaf indices and the proofs", () => {
      const transactions: PlanTransaction[] = plan.transactions.map(
        ({ layer, key, value }) => ({ layer, key, value }),
      );
      const tree = buildPlanTree(keccak256Hashing, transactions);
      expect(tree.root).toBe(plan.dStar);
      expect(tree.leafCount).toBe(plan.leafCount);
      expect(tree.depth).toBe(plan.depth);
      expect(
        tree.transactions.map((transaction) => [
          transaction.layer,
          transaction.key,
          transaction.value,
          transaction.index,
          transaction.leaf,
          transaction.proof,
        ]),
      ).toEqual(
        [...plan.transactions]
          .sort((left, right) => left.index - right.index)
          .map((transaction) => [
            transaction.layer,
            transaction.key,
            transaction.value,
            transaction.index,
            transaction.leaf,
            transaction.proof,
          ]),
      );
    });
  },
);

describe("The core's escrow over the duplicate-key plan of the fixture", () => {
  test("both leaves are the plan's, and the second one to stage is refused: a key is written by one leaf only", async () => {
    const plan = committed.duplicateKeyCase;
    const tree = buildPlanTree(
      keccak256Hashing,
      plan.transactions.map(({ layer, key, value }) => ({ layer, key, value })),
    );
    expect(tree.root).toBe(plan.dStar);
    const target = new InMemoryTargetLedger({
      ledgerId: `fixture:${plan.name}`,
      committee: FIXTURE_MEMBERS,
      quorum: FIXTURE_QUORUM,
    });
    await prepareUpTo(target, plan, FIXTURE_QUORUM);
    const [first, second] = [...plan.transactions].sort(
      (left, right) => left.index - right.index,
    );
    if (first === undefined || second === undefined) {
      throw new Error("fixture error: the duplicate-key plan has two leaves");
    }
    await target.storeBatch(
      plan.cStar,
      plan.dStar,
      singleEntryBatchOf(asStaged(first)),
    );
    expect(
      await refusalOf(() =>
        target.storeBatch(
          plan.cStar,
          plan.dStar,
          singleEntryBatchOf(asStaged(second)),
        ),
      ),
    ).toBe("duplicate-key");
    expect(await target.stagedCount()).toBe(1);
    expect(await target.isStaged(second.index)).toBe(false);
    // Even with the whole committee approving, the plan never commits.
    for (const memberId of FIXTURE_MEMBERS) {
      await target.approve(memberId, plan.cStar, plan.dStar);
    }
    expect(
      await refusalOf(() =>
        target.commit({
          cStar: plan.cStar,
          cStarEndorsements: [],
          dStar: plan.dStar,
          dStarEndorsements: [],
          finalCheckpoint: `0x${"ef".repeat(32)}`,
        }),
      ),
    ).toBe("plan-not-fully-staged");
    expect(await target.isCommitted()).toBe(false);
  });
});
