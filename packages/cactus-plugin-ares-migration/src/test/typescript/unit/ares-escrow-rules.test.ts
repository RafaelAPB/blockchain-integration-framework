/*
 * The discipline of the migration escrow in the protocol core: prepare, stage,
 * approve, commit, and every refusal. The plans are the differential
 * fixtures, so the Foundry suite and the chaincode tests run the same
 * scenarios against the same digests and proofs. Every violation name of
 * the module is reached by a literal assertion.
 *
 * The rules write the records of the state in place. Their contract is
 * pinned here (a refused call leaves the state as it was, an accepted call
 * returns the state it was given, a clone for a caller that keeps it), and
 * they are checked, over random sequences of calls, against the rules as
 * they were when they copied their records at every call.
 */

import { readFileSync } from "fs";
import { resolve } from "path";

import {
  ESCROW_GRANULARITIES,
  ESCROW_VIOLATIONS,
  EscrowEntry,
  EscrowGranularity,
  EscrowResult,
  EscrowState,
  EscrowSuccess,
  EscrowViolation,
  EscrowViolationName,
  GRANULARITY_CODES,
  StagedPlanBatch,
  approveEscrow,
  claimEscrow,
  claimedCountOf,
  cloneEscrowState,
  keyIdOf,
  prepareEscrow,
  prepareTupleId,
  preparersOf,
  commitEscrow,
  createEscrow,
  deliveredState,
  escrowFullyStaged,
  granularityOfCode,
  isClaimed,
  isStaged,
  stageBatchEscrow,
  stageEscrow,
  stagedCountOf,
  stagedGet,
  stagedInDeliveryOrder,
} from "../../../main/typescript/escrow-rules";
import { keccak256Hashing } from "../../../main/typescript/hashing";
import {
  Hashing,
  PlanTransaction,
  buildPlanTree,
  planBlock,
  planBlockRoot,
  planBlockSize,
  planBodyHex,
  planDepth,
  normalizeBytes32,
  readPlanBody,
  verifyPlanBlock,
  verifyPlanInclusion,
} from "../../../main/typescript/plan-digest";
import { SeededRandom } from "../utils/ares-fuzz-utils";
import {
  FIXTURE_BATCH_SIZE,
  FixtureBatch,
  FixtureCase,
  FixtureTransaction,
  batchesOf,
  buildEscrowFixture,
} from "../utils/escrow-fixture";

const hashing = keccak256Hashing;
const fixture = buildEscrowFixture();
/** The Solidity escrow, whose violation names must equal the module's. */
const CONTRACT_PATH = resolve(
  __dirname,
  "../../../main/typescript/contracts/AresEscrow.sol",
);
/** A bytes32 label that is no plan's digest. */
const OTHER = `0x${"ab".repeat(32)}`;

/** Every violation name that a scenario produced, for the coverage check. */
const seenViolations = new Set<EscrowViolationName>();

function refuse(result: EscrowResult, name: EscrowViolationName): void {
  seenViolations.add(name);
  expect(result.ok).toBe(false);
  if (result.ok) {
    return;
  }
  expect(result.violation).toBe(name);
}

function ok(result: EscrowResult, changed = true): EscrowState {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`refused: ${result.violation}`);
  }
  expect(result.changed).toBe(changed);
  return result.state;
}

/** An escrow deployed for the fixture's committee and quorum. */
function committee(): EscrowState {
  const created = createEscrow(fixture.members, fixture.quorum);
  if (typeof created === "string") {
    throw new Error(`invalid committee: ${created}`);
  }
  return created;
}

/** The first `count` members of the fixture, in order. */
function membersUpTo(count: number): readonly string[] {
  return fixture.members.slice(0, count);
}

/** `count` members prepare the escrow with the plan's tuple. */
function prepareBy(
  plan: FixtureCase,
  state: EscrowState,
  count = fixture.quorum,
): EscrowState {
  for (const member of membersUpTo(count)) {
    state = ok(
      prepareEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        member,
      ),
    );
  }
  return state;
}

/** The escrow, prepared with the plan's tuple by the quorum. */
function prepared(plan: FixtureCase): EscrowState {
  return prepareBy(plan, committee());
}

/** An escrow deployed for the fixture's committee and quorum, storing `granularity`. */
function committeeAt(granularity: EscrowGranularity): EscrowState {
  const created = createEscrow(fixture.members, fixture.quorum, granularity);
  if (typeof created === "string") {
    throw new Error(`invalid committee: ${created}`);
  }
  return created;
}

/** The escrow storing `granularity`, prepared with the plan's tuple by the quorum. */
function preparedAt(
  plan: FixtureCase,
  granularity: EscrowGranularity,
): EscrowState {
  return prepareBy(plan, committeeAt(granularity));
}

/** The transactions of a block of the plan, by leaf index. */
function transactionsOf(
  plan: FixtureCase,
  block: Pick<FixtureBatch, "firstIndex" | "blockSize">,
): readonly FixtureTransaction[] {
  return plan.transactions
    .filter((tx) => tx.index >= block.firstIndex)
    .slice(0, block.blockSize);
}

/** The body of a transaction, as a block of the digest level carries it. */
function bodyOf(tx: {
  readonly layer: number;
  readonly key: string;
  readonly value: string;
}): string {
  return planBodyHex({ layer: tx.layer, key: tx.key, value: tx.value });
}

/** The bodies of transactions, as a block of the digest level carries them. */
function bodiesOf(
  transactions: readonly {
    readonly layer: number;
    readonly key: string;
    readonly value: string;
  }[],
): readonly string[] {
  return transactions.map(bodyOf);
}

/** A block whose text at `offset` is `entry` instead of the body of its own transaction. */
function withEntry(
  batch: StagedPlanBatch,
  offset: number,
  entry: string,
): StagedPlanBatch {
  const entries = [...batch.entries];
  entries[offset] = entry;
  return { ...batch, entries };
}

/** A block whose body at `offset` is the body of `tx` instead of its own. */
function withBody(
  batch: StagedPlanBatch,
  offset: number,
  tx: { readonly layer: number; readonly key: string; readonly value: string },
): StagedPlanBatch {
  return withEntry(batch, offset, bodyOf(tx));
}

/**
 * A block of the plan as the writers stage it: at digest it carries the
 * body of each of its transactions, at packed digest its root and its proof
 * only.
 */
function batchOf(
  plan: FixtureCase,
  block: FixtureBatch,
  granularity: EscrowGranularity,
): StagedPlanBatch {
  return {
    firstIndex: block.firstIndex,
    blockSize: block.blockSize,
    blockRoot: block.blockRoot,
    entries:
      granularity === "digest" ? bodiesOf(transactionsOf(plan, block)) : [],
    proof: block.proof,
  };
}

/** Every block of the plan, in staging order, as the writers stage it under a granularity. */
function batchesOfPlan(
  plan: FixtureCase,
  granularity: EscrowGranularity,
): StagedPlanBatch[] {
  return plan.batches.map((block) => batchOf(plan, block, granularity));
}

function stageBatch(
  state: EscrowState,
  plan: FixtureCase,
  batch: StagedPlanBatch,
): EscrowResult {
  return stageBatchEscrow(hashing, state, plan.cStar, plan.dStar, batch);
}

/** Stages every block of the plan, in staging order. */
function stageAllBatches(
  plan: FixtureCase,
  state: EscrowState,
  granularity: EscrowGranularity,
): EscrowState {
  for (const batch of batchesOfPlan(plan, granularity)) {
    state = ok(stageBatch(state, plan, batch));
  }
  return state;
}

/** Claims one transaction of a fixture plan, with the proof of its leaf. */
function claim(
  state: EscrowState,
  plan: FixtureCase,
  tx: FixtureTransaction,
  key = tx.key,
  value = tx.value,
): EscrowResult {
  return claimEscrow(
    hashing,
    state,
    plan.cStar,
    plan.dStar,
    tx.index,
    { layer: tx.layer, key, value },
    tx.proof,
  );
}

/** Stages one transaction of a fixture plan. */
function stage(
  state: EscrowState,
  plan: FixtureCase,
  tx: FixtureTransaction,
  key = tx.key,
  value = tx.value,
): EscrowResult {
  return stageEscrow(
    hashing,
    state,
    plan.cStar,
    plan.dStar,
    tx.index,
    { layer: tx.layer, key, value },
    tx.proof,
  );
}

function stageAllReverse(plan: FixtureCase, state: EscrowState): EscrowState {
  for (const tx of [...plan.transactions].reverse()) {
    state = ok(stage(state, plan, tx));
  }
  return state;
}

function approveAll(
  plan: FixtureCase,
  state: EscrowState,
  count = fixture.quorum,
): EscrowState {
  for (const member of membersUpTo(count)) {
    state = ok(approveEscrow(state, plan.cStar, plan.dStar, member));
  }
  return state;
}

/** The plan as one entry per transaction, computed independently of the module. */
function expectedDelivery(plan: FixtureCase): Record<string, string> {
  const delivered: Record<string, string> = {};
  for (const tx of plan.transactions) {
    delivered[tx.key] = tx.value;
  }
  return delivered;
}

function caseNamed(name: string): FixtureCase {
  const plan = fixture.cases.find((candidate) => candidate.name === name);
  if (plan === undefined) {
    throw new Error(`fixture case missing: ${name}`);
  }
  return plan;
}

/** A fixture-shaped plan for transactions, with the tree the core builds and blocks of at most `maxBlockSize` entries. */
function planOf(
  transactions: readonly PlanTransaction[],
  maxBlockSize: number = FIXTURE_BATCH_SIZE,
): FixtureCase {
  const tree = buildPlanTree(hashing, transactions);
  const fields = {
    name: "built",
    cStar: `0x${"cd".repeat(32)}`,
    dStar: tree.root,
    leafCount: tree.leafCount,
    depth: tree.depth,
    transactions: tree.transactions.map((tx) => ({
      layer: tx.layer,
      key: tx.key,
      value: tx.value,
      index: tx.index,
      leaf: tx.leaf,
      proof: tx.proof,
    })),
    batches: batchesOf(tree, maxBlockSize),
  };
  return { ...fields, blob: "0x" };
}

/** The transaction of a plan at a leaf index, by leaf index. */
function leafOf(plan: FixtureCase, index: number): FixtureTransaction {
  const tx = plan.transactions[index];
  if (tx === undefined) {
    throw new Error(`fixture: no transaction at leaf ${index}`);
  }
  return tx;
}

describe("Escrow rules (protocol core)", () => {
  test("the committee needs distinct members and a quorum between one and all", () => {
    expect(createEscrow(fixture.members, 2)).toMatchObject({ phase: "OPEN" });
    expect(createEscrow(["M1", "M1"], 1)).toBe("invalid-committee");
    expect(createEscrow(["M1", ""], 1)).toBe("invalid-committee");
    expect(createEscrow(["M1"], 0)).toBe("invalid-committee");
    expect(createEscrow(["M1"], 2)).toBe("invalid-committee");
    expect(createEscrow(["M1"], 1.5)).toBe("invalid-committee");
    seenViolations.add("invalid-committee");
  });

  test("the fixture plans stage in any order, reach the quorum and deliver the plan", () => {
    for (const plan of fixture.cases) {
      let state = prepared(plan);
      expect(escrowFullyStaged(state)).toBe(false);
      state = stageAllReverse(plan, state);
      expect(escrowFullyStaged(state)).toBe(true);
      expect(Object.keys(state.staged)).toHaveLength(plan.leafCount);
      expect(state.commit).toBeUndefined();

      state = approveAll(plan, state);
      expect(state.approvals).toEqual(membersUpTo(fixture.quorum));
      expect(state.phase).toBe("PREPARED");

      // The commit activates the plan and records what the escrow could
      // verify itself: the labels, the approvers, the count.
      state = ok(commitEscrow(state));
      expect(state.phase).toBe("COMMITTED");
      expect(state.commit).toEqual({
        cStar: plan.cStar,
        dStar: plan.dStar,
        approvers: membersUpTo(fixture.quorum),
        transactionCount: plan.leafCount,
      });
      expect(deliveredState(state)).toEqual(expectedDelivery(plan));
      // The staged entries are the delivered entries, by leaf index.
      expect(
        stagedInDeliveryOrder(state).map((entry) => [entry.key, entry.value]),
      ).toEqual(
        [...plan.transactions]
          .sort((a, b) => a.index - b.index)
          .map((tx) => [tx.key, tx.value]),
      );
      expect(plan.depth).toBe(planDepth(plan.leafCount));
    }
  });

  test("the delivered state holds keys named like members of Object.prototype", () => {
    for (const key of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
    ]) {
      const plan = planOf([{ layer: 0, key, value: `value of ${key}` }]);
      const state = ok(
        commitEscrow(approveAll(plan, stageAllReverse(plan, prepared(plan)))),
      );
      const delivered = deliveredState(state);
      // An object without a prototype: the key is an entry like any other.
      expect(Object.getPrototypeOf(delivered)).toBeNull();
      expect(Object.keys(delivered)).toEqual([key]);
      expect(JSON.parse(JSON.stringify(delivered))).toEqual({
        [key]: `value of ${key}`,
      });
      expect(stagedGet(hashing, state, key)).toBe(`value of ${key}`);
    }
  });

  test("one member cannot prepare: the quorum of distinct members prepares the first tuple that reaches it", () => {
    const plan = caseNamed("four-transactions-two-layers");
    const [m1, m2, m3] = fixture.members;
    if (m1 === undefined || m2 === undefined || m3 === undefined) {
      throw new Error("fixture: three members expected");
    }
    const tuple = [plan.cStar, plan.dStar, plan.leafCount, plan.depth] as const;
    let state = ok(prepareEscrow(hashing, committee(), ...tuple, m1));
    // One prepare: the escrow stays open, and nothing can be staged.
    expect(state.phase).toBe("OPEN");
    expect(state.cStar).toBe("");
    expect(preparersOf(hashing, state, plan)).toEqual([m1]);
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    refuse(stage(state, plan, tx), "staging-before-prepared");
    // The same member cannot prepare the same tuple twice.
    refuse(prepareEscrow(hashing, state, ...tuple, m1), "already-prepared");
    // A member outside the committee cannot prepare at all.
    refuse(prepareEscrow(hashing, state, ...tuple, "Outsider"), "not-a-member");
    // The quorum prepares.
    state = ok(prepareEscrow(hashing, state, ...tuple, m2));
    expect(state).toMatchObject({
      phase: "PREPARED",
      cStar: plan.cStar,
      dStar: plan.dStar,
      leafCount: plan.leafCount,
      depth: plan.depth,
    });
    expect(preparersOf(hashing, state, plan)).toEqual([m1, m2]);
    // A member that prepares since is recorded, and changes nothing.
    state = ok(prepareEscrow(hashing, state, ...tuple, m3));
    expect(state.phase).toBe("PREPARED");
    expect(preparersOf(hashing, state, plan)).toEqual([m1, m2, m3]);
  });

  test("an prepare of another tuple counts for nothing, and no second tuple re-prepares the escrow", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const [m1, m2, m3] = fixture.members;
    const tx = plan.transactions[0];
    if (
      m1 === undefined ||
      m2 === undefined ||
      m3 === undefined ||
      tx === undefined
    ) {
      throw new Error("fixture: three members and a transaction expected");
    }
    const foreign = { ...plan, dStar: OTHER };
    let state = committee();
    state = ok(
      prepareEscrow(
        hashing,
        state,
        foreign.cStar,
        foreign.dStar,
        foreign.leafCount,
        foreign.depth,
        m1,
      ),
    );
    // The other tuple has one prepare: the escrow stays open, whoever prepares the plan's.
    state = ok(
      prepareEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        m2,
      ),
    );
    expect(state.phase).toBe("OPEN");
    expect(preparersOf(hashing, state, foreign)).toEqual([m1]);
    expect(preparersOf(hashing, state, plan)).toEqual([m2]);
    // M1 prepares the plan as well: the quorum is reached, on the plan's tuple.
    state = ok(
      prepareEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        m1,
      ),
    );
    expect(state.phase).toBe("PREPARED");
    expect(state.dStar).toBe(plan.dStar);
    // M1 and M3 then prepare the other tuple: it reaches the quorum too, and the
    // escrow stays prepared with the plan.
    state = ok(
      prepareEscrow(
        hashing,
        state,
        foreign.cStar,
        foreign.dStar,
        foreign.leafCount,
        foreign.depth,
        m3,
      ),
    );
    expect(state.phase).toBe("PREPARED");
    expect(state.dStar).toBe(plan.dStar);
    expect(preparersOf(hashing, state, foreign)).toEqual([m1, m3]);
    refuse(
      stageEscrow(hashing, state, plan.cStar, OTHER, tx.index, tx, tx.proof),
      "labels-mismatch",
    );
  });

  test("an prepare needs bytes32 labels, at least one transaction and the depth of a tree of that many leaves", () => {
    const plan = caseNamed("five-transactions");
    const state = committee();
    const prepare = (
      cStar: string,
      dStar: string,
      leafCount: number,
      depth: number,
    ): EscrowResult =>
      prepareEscrow(hashing, state, cStar, dStar, leafCount, depth, "M1");
    refuse(prepare(plan.cStar, plan.dStar, 0, 0), "invalid-prepare");
    refuse(prepare(plan.cStar, plan.dStar, -1, 0), "invalid-prepare");
    refuse(prepare(plan.cStar, plan.dStar, 2.5, 1), "invalid-prepare");
    refuse(
      prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth + 1),
      "invalid-prepare",
    );
    refuse(
      prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth - 1),
      "invalid-prepare",
    );
    refuse(
      prepare("not a digest", plan.dStar, plan.leafCount, plan.depth),
      "invalid-prepare",
    );
    refuse(
      prepare(plan.cStar, `0x${"ab".repeat(31)}`, plan.leafCount, plan.depth),
      "invalid-prepare",
    );
    // Larger than a word of 64 bits holds.
    refuse(prepare(plan.cStar, plan.dStar, 2 ** 70, 70), "invalid-prepare");
    expect(state.phase).toBe("OPEN");
    expect(state.preparers).toEqual({});
  });

  test("the id of a tuple is keccak-256 of its four fields as 32-byte words", () => {
    const plan = caseNamed("one-transaction");
    const tuple = {
      cStar: plan.cStar,
      dStar: plan.dStar,
      leafCount: plan.leafCount,
      depth: plan.depth,
    };
    const word = (value: number): Uint8Array => {
      const out = new Uint8Array(32);
      new DataView(out.buffer).setBigUint64(24, BigInt(value));
      return out;
    };
    const expected = `0x${Buffer.from(
      hashing.keccak256([
        new Uint8Array(Buffer.from(plan.cStar.slice(2), "hex")),
        new Uint8Array(Buffer.from(plan.dStar.slice(2), "hex")),
        word(plan.leafCount),
        word(plan.depth),
      ]),
    ).toString("hex")}`;
    expect(prepareTupleId(hashing, tuple)).toBe(expected);
    // Every field tells tuples apart.
    expect(prepareTupleId(hashing, { ...tuple, cStar: OTHER })).not.toBe(
      expected,
    );
    expect(prepareTupleId(hashing, { ...tuple, dStar: OTHER })).not.toBe(
      expected,
    );
    expect(
      prepareTupleId(hashing, { ...tuple, leafCount: tuple.leafCount + 1 }),
    ).not.toBe(expected);
    expect(
      prepareTupleId(hashing, { ...tuple, depth: tuple.depth + 1 }),
    ).not.toBe(expected);
  });

  test("a commit needs the quorum of distinct approvals", () => {
    for (const plan of fixture.cases) {
      for (let approved = 0; approved < fixture.quorum; approved += 1) {
        refuse(
          commitEscrow(
            approveAll(plan, stageAllReverse(plan, prepared(plan)), approved),
          ),
          "commit-without-quorum",
        );
      }
      expect(
        commitEscrow(approveAll(plan, stageAllReverse(plan, prepared(plan))))
          .ok,
      ).toBe(true);
    }
  });

  test("a commit needs every transaction of the plan", () => {
    for (const plan of fixture.cases) {
      let state = prepared(plan);
      const missing = plan.transactions[Math.floor(plan.leafCount / 2)];
      for (const tx of plan.transactions) {
        if (tx !== missing) {
          state = ok(stage(state, plan, tx));
        }
      }
      expect(escrowFullyStaged(state)).toBe(false);
      // Even with the whole committee approving.
      state = approveAll(plan, state, fixture.members.length);
      refuse(commitEscrow(state), "plan-not-fully-staged");
      expect(state.phase).toBe("PREPARED");
      expect(state.commit).toBeUndefined();
    }
  });

  test("the prepared labels are checked when staging and approving", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = prepared(plan);
    refuse(
      stageEscrow(hashing, state, OTHER, plan.dStar, tx.index, tx, tx.proof),
      "labels-mismatch",
    );
    refuse(
      stageEscrow(hashing, state, plan.cStar, OTHER, tx.index, tx, tx.proof),
      "labels-mismatch",
    );
    refuse(approveEscrow(state, OTHER, plan.dStar, "M1"), "labels-mismatch");
    refuse(approveEscrow(state, plan.cStar, OTHER, "M1"), "labels-mismatch");
  });

  test("a transaction outside the plan does not verify, whatever its proof", () => {
    for (const plan of fixture.cases) {
      const state = prepared(plan);
      const tx = plan.transactions[0];
      if (tx === undefined) {
        throw new Error("fixture: a plan has transactions");
      }
      refuse(stage(state, plan, tx, tx.key, "off-plan"), "proof-invalid");
      refuse(
        stage(state, plan, tx, "k-not-in-plan", tx.value),
        "proof-invalid",
      );
      // Another layer under the same proof.
      const otherLayer: FixtureTransaction = { ...tx, layer: tx.layer + 1 };
      refuse(stage(state, plan, otherLayer), "proof-invalid");
      expect(Object.keys(state.staged)).toHaveLength(0);
    }
  });

  test("the proof of a transaction verifies only at its own index", () => {
    const plan = caseNamed("sixty-four-transactions-eight-layers");
    const state = prepared(plan);
    for (const tx of plan.transactions.slice(0, 8)) {
      const elsewhere = (tx.index + 1) % plan.leafCount;
      refuse(
        stageEscrow(
          hashing,
          state,
          plan.cStar,
          plan.dStar,
          elsewhere,
          tx,
          tx.proof,
        ),
        "proof-invalid",
      );
      refuse(
        stageEscrow(
          hashing,
          state,
          plan.cStar,
          plan.dStar,
          tx.index,
          tx,
          tx.proof.slice(1),
        ),
        "proof-invalid",
      );
    }
  });

  test("the leaf index must lie inside the plan and the key must not be empty", () => {
    const plan = caseNamed("four-transactions-two-layers");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = prepared(plan);
    refuse(
      stageEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        tx,
        tx.proof,
      ),
      "index-out-of-range",
    );
    refuse(
      stageEscrow(hashing, state, plan.cStar, plan.dStar, -1, tx, tx.proof),
      "index-out-of-range",
    );
    refuse(stage(state, plan, tx, "", tx.value), "invalid-entry");
  });

  test("a resubmission changes nothing; another transaction at a staged index is refused", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    let state = prepared(plan);
    state = ok(stage(state, plan, tx));
    // The same transaction again: accepted, and nothing changed.
    expect(ok(stage(state, plan, tx), false)).toBe(state);
    expect(isStaged(state, tx.index)).toBe(true);
    refuse(stage(state, plan, tx, tx.key, "another value"), "already-staged");
    expect(Object.keys(state.staged)).toHaveLength(1);
    expect(stagedGet(hashing, state, tx.key)).toBe(tx.value);
    expect(stagedGet(hashing, state, "k-not-staged")).toBeNull();
  });

  test("a key is written by one leaf only", () => {
    const plan = fixture.duplicateKeyCase;
    const [first, second] = [...plan.transactions].sort(
      (a, b) => a.index - b.index,
    );
    if (first === undefined || second === undefined) {
      throw new Error("fixture: the duplicate-key plan has two transactions");
    }
    // Both leaves verify against d*: the plan itself writes the key twice.
    expect(new Set(plan.transactions.map((tx) => tx.key)).size).toBe(1);
    let state = prepared(plan);
    state = ok(stage(state, plan, first));
    refuse(stage(state, plan, second), "duplicate-key");
    expect(isStaged(state, second.index)).toBe(false);
    expect(stagedGet(hashing, state, first.key)).toBe(first.value);
    // In the other order the other leaf is the one refused: the key belongs
    // to the leaf that staged it first.
    let reversed = prepared(plan);
    reversed = ok(stage(reversed, plan, second));
    refuse(stage(reversed, plan, first), "duplicate-key");
    expect(stagedGet(hashing, reversed, second.key)).toBe(second.value);
    // Such a plan is never fully staged: even the whole committee cannot commit it.
    refuse(
      commitEscrow(approveAll(plan, state, fixture.members.length)),
      "plan-not-fully-staged",
    );
  });

  test("a key owned by a staged leaf is refused before its proof is looked at", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const [first, second] = plan.transactions;
    if (first === undefined || second === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = ok(stage(prepared(plan), plan, first));
    // A forged entry under the key of the staged leaf: not the plan's.
    refuse(stage(state, plan, second, first.key, "forged"), "duplicate-key");
    // The staged leaf itself may be resubmitted under its own key.
    expect(ok(stage(state, plan, first), false)).toBe(state);
  });

  // ---- The migration granularity: blocks, bits and claims ------------------

  test("an escrow stores the granularity of its deployment; a level it does not store is refused before it exists", () => {
    expect(
      createEscrow(fixture.members, fixture.quorum, "digest"),
    ).toMatchObject({
      migrationGranularity: "digest",
      phase: "OPEN",
    });
    expect(
      createEscrow(fixture.members, fixture.quorum, "packed-digest"),
    ).toMatchObject({ migrationGranularity: "packed-digest" });
    // The latest value of each key when the deployment names none.
    expect(committee()).toMatchObject({ migrationGranularity: "packed" });
    expect(
      createEscrow(
        fixture.members,
        fixture.quorum,
        "full" as EscrowGranularity,
      ),
    ).toBe("invalid-granularity");
    expect(
      createEscrow(
        fixture.members,
        fixture.quorum,
        "history" as EscrowGranularity,
      ),
    ).toBe("invalid-granularity");
    seenViolations.add("invalid-granularity");
    // The code of the contract's enum names each level, and nothing else.
    expect(
      ESCROW_GRANULARITIES.map((level) => GRANULARITY_CODES[level]),
    ).toEqual([0, 1, 2]);
    for (const level of ESCROW_GRANULARITIES) {
      expect(granularityOfCode(GRANULARITY_CODES[level])).toBe(level);
    }
    expect(() => granularityOfCode(3)).toThrow("names no granularity");
    expect(() => granularityOfCode(-1)).toThrow("names no granularity");
  });

  test("a plan is staged in aligned and complete blocks: one proof covers each, and the last may be shorter", () => {
    const shapes: readonly (readonly [string, readonly number[]])[] = [
      ["one-transaction", [1]],
      ["five-transactions", [4, 1]],
      ["six-transactions-three-layers", [4, 2]],
      ["seven-transactions", [4, 2, 1]],
      ["eight-transactions", [4, 4]],
    ];
    for (const [name, sizes] of shapes) {
      const plan = caseNamed(name);
      expect(plan.batches.map((block) => block.blockSize)).toEqual(sizes);
      let firstIndex = 0;
      for (const block of plan.batches) {
        // Aligned: the block starts at a multiple of its size.
        expect(block.firstIndex).toBe(firstIndex);
        // Complete: one node of the plan tree, with a proof from its level up.
        expect(block.proof).toHaveLength(
          plan.depth - Math.log2(block.blockSize),
        );
        expect(
          verifyPlanBlock(
            hashing,
            block.blockRoot,
            block.firstIndex,
            block.blockSize,
            block.proof,
            plan.dStar,
            plan.leafCount,
          ),
        ).toBe(true);
        // The root the core computes from the leaves of the block is the block's.
        const leaves = plan.transactions
          .filter((tx) => tx.index >= firstIndex)
          .slice(0, block.blockSize)
          .map((tx) => tx.leaf);
        expect(planBlockRoot(hashing, leaves)).toBe(block.blockRoot);
        firstIndex += block.blockSize;
      }
      expect(firstIndex).toBe(plan.leafCount);
    }
    // The largest block at each step, whatever the bound: 9 leaves with
    // blocks of at most 4 take blocks of 4, 4 and 1.
    const nine = buildPlanTree(
      hashing,
      Array.from({ length: 9 }, (_, i) => ({
        layer: 0,
        key: `k${i}`,
        value: "v",
      })),
    );
    expect(batchesOf(nine, 4).map((block) => block.blockSize)).toEqual([
      4, 4, 1,
    ]);
    expect(planBlockSize(9, 8, 16)).toBe(1);
    expect(planBlockSize(64, 32, 16)).toBe(16);
    expect(planBlockSize(64, 32, 128)).toBe(32);
    expect(() => planBlock(nine, 1, 2)).toThrow("not aligned and complete");
    expect(() => planBlock(nine, 8, 2)).toThrow("not aligned and complete");
  });

  test("at digest, a block stages its entries with one proof: the key and the digest of the value", () => {
    for (const plan of fixture.cases) {
      let state = preparedAt(plan, "digest");
      // One transaction per entry is the form of the packed level.
      const tx = plan.transactions[0];
      if (tx === undefined) {
        throw new Error("fixture: a plan has transactions");
      }
      refuse(stage(state, plan, tx), "stage-form-not-allowed");
      state = stageAllBatches(plan, state, "digest");
      expect(escrowFullyStaged(state)).toBe(true);
      expect(Object.keys(state.staged)).toHaveLength(plan.leafCount);
      // What the target holds: the identifier of the key and a digest of the value.
      const digests = Object.fromEntries(
        plan.transactions.map((tx) => [tx.key, tx.leaf]),
      );
      expect(deliveredState(state)).toEqual(digests);
      expect(
        stagedInDeliveryOrder(state).every((entry) => entry.layer === 0),
      ).toBe(true);
      state = ok(commitEscrow(approveAll(plan, state)));
      expect(state.commit?.transactionCount).toBe(plan.leafCount);
      expect(deliveredState(state)).toEqual(digests);
      expect(claimedCountOf(state)).toBe(0);
    }
  });

  test("at packed digest, a block stages one bit per entry; the users claim the entries after the commit", () => {
    const plan = caseNamed("five-transactions");
    let state = preparedAt(plan, "packed-digest");
    state = stageAllBatches(plan, state, "packed-digest");
    expect(escrowFullyStaged(state)).toBe(true);
    expect(stagedCountOf(state)).toBe(plan.leafCount);
    // Nothing per entry until the users claim: only the bits.
    expect(deliveredState(state)).toEqual({});
    expect(stagedInDeliveryOrder(state)).toEqual([]);
    // A claim waits for the commit.
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    refuse(claim(state, plan, tx), "claim-before-commit");
    state = ok(commitEscrow(approveAll(plan, state)));
    expect(deliveredState(state)).toEqual({});
    for (const tx of plan.transactions) {
      expect(isClaimed(state, tx.index)).toBe(false);
      state = ok(claim(state, plan, tx));
      expect(isClaimed(state, tx.index)).toBe(true);
    }
    expect(claimedCountOf(state)).toBe(plan.leafCount);
    expect(deliveredState(state)).toEqual(expectedDelivery(plan));
    expect(stagedInDeliveryOrder(state).map((entry) => entry.layer)).toEqual(
      plan.transactions.map((tx) => tx.layer),
    );
    // The same claim again changes nothing; another claim of the entry is refused.
    expect(ok(claim(state, plan, tx), false)).toBe(state);
    refuse(claim(state, plan, tx, tx.key, "another value"), "already-claimed");
    refuse(claim(state, plan, tx, "another key"), "already-claimed");
    expect(claimedCountOf(state)).toBe(plan.leafCount);
  });

  test("a claim verifies like a stage: its proof, its index, its key and the labels", () => {
    const plan = caseNamed("four-transactions-two-layers");
    const tx = plan.transactions[1];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = ok(
      commitEscrow(
        approveAll(
          plan,
          stageAllBatches(
            plan,
            preparedAt(plan, "packed-digest"),
            "packed-digest",
          ),
        ),
      ),
    );
    // Off plan, under another key, at another index, with a short proof.
    refuse(claim(state, plan, tx, tx.key, "off-plan"), "proof-invalid");
    refuse(claim(state, plan, tx, "k-not-in-plan"), "proof-invalid");
    refuse(
      claimEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        (tx.index + 1) % plan.leafCount,
        { layer: tx.layer, key: tx.key, value: tx.value },
        tx.proof,
      ),
      "proof-invalid",
    );
    refuse(
      claimEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        tx.index,
        { layer: tx.layer, key: tx.key, value: tx.value },
        tx.proof.slice(1),
      ),
      "proof-invalid",
    );
    refuse(claim(state, plan, tx, ""), "invalid-entry");
    refuse(
      claimEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        { layer: tx.layer, key: tx.key, value: tx.value },
        tx.proof,
      ),
      "index-out-of-range",
    );
    refuse(
      claimEscrow(hashing, state, OTHER, plan.dStar, tx.index, tx, tx.proof),
      "labels-mismatch",
    );
    refuse(
      claimEscrow(hashing, state, plan.cStar, OTHER, tx.index, tx, tx.proof),
      "labels-mismatch",
    );
    expect(claimedCountOf(state)).toBe(0);
  });

  test("the claim is the form of the packed digest level only", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const packed = ok(
      commitEscrow(approveAll(plan, stageAllReverse(plan, prepared(plan)))),
    );
    refuse(claim(packed, plan, tx), "stage-form-not-allowed");
    const digest = ok(
      commitEscrow(
        approveAll(
          plan,
          stageAllBatches(plan, preparedAt(plan, "digest"), "digest"),
        ),
      ),
    );
    refuse(claim(digest, plan, tx), "stage-form-not-allowed");
    // And a block is the form of the digest and packed digest levels only.
    const block = batchesOfPlan(plan, "digest")[0];
    if (block === undefined) {
      throw new Error("fixture: a plan has blocks");
    }
    refuse(stageBatch(prepared(plan), plan, block), "stage-form-not-allowed");
  });

  test("a block is aligned and complete, with the arrays its level prescribes", () => {
    const plan = caseNamed("five-transactions");
    const [first, last] = plan.batches;
    if (first === undefined || last === undefined) {
      throw new Error("fixture: the plan takes two blocks");
    }
    const state = preparedAt(plan, "digest");
    // Misaligned: a block of four cannot start at index 2.
    refuse(
      stageBatch(
        state,
        plan,
        batchOf(plan, { ...first, firstIndex: 2 }, "digest"),
      ),
      "invalid-batch",
    );
    // Not a power of two, and no size at all.
    refuse(
      stageBatch(
        state,
        plan,
        batchOf(plan, { ...first, blockSize: 3 }, "digest"),
      ),
      "invalid-batch",
    );
    refuse(
      stageBatch(
        state,
        plan,
        batchOf(plan, { ...first, blockSize: 0 }, "digest"),
      ),
      "invalid-batch",
    );
    // Beyond the plan: four entries from index 4 of a plan of five.
    refuse(
      stageBatch(
        state,
        plan,
        batchOf(plan, { ...first, firstIndex: 4 }, "digest"),
      ),
      "invalid-batch",
    );
    refuse(
      stageBatch(
        state,
        plan,
        batchOf(plan, { ...first, firstIndex: -4 }, "digest"),
      ),
      "invalid-batch",
    );
    // At digest the block carries the body of each of its entries; at packed
    // digest none.
    const firstBatch = batchOf(plan, first, "digest");
    refuse(
      stageBatch(state, plan, { ...firstBatch, entries: [] }),
      "invalid-batch",
    );
    // One body fewer than the block holds entries, and twice as many.
    refuse(
      stageBatch(state, plan, {
        ...firstBatch,
        entries: firstBatch.entries.slice(1),
      }),
      "invalid-batch",
    );
    refuse(
      stageBatch(state, plan, {
        ...firstBatch,
        entries: [...firstBatch.entries, ...firstBatch.entries],
      }),
      "invalid-batch",
    );
    const bits = preparedAt(plan, "packed-digest");
    refuse(stageBatch(bits, plan, firstBatch), "invalid-batch");
    // A body that names no key.
    const firstEntry = transactionsOf(plan, first)[0];
    if (firstEntry === undefined) {
      throw new Error("fixture: the block holds entries");
    }
    refuse(
      stageBatch(
        state,
        plan,
        withBody(firstBatch, 0, { ...firstEntry, key: "" }),
      ),
      "invalid-entry",
    );
    // Bodies that are not the body of a transaction: nothing, a header
    // without its key, a key shorter than its length names, text that is
    // not hex, an odd number of hex digits.
    const own = firstBatch.entries[0] ?? "";
    const malformed = [
      "",
      "0x",
      "0x00000000",
      "0x0000000000000000",
      "0x00000000000000056b",
      "0xzz",
      `${own}0`,
      own.slice(2),
    ];
    expect(malformed).toHaveLength(8);
    for (const entry of malformed) {
      refuse(
        stageBatch(state, plan, withEntry(firstBatch, 1, entry)),
        "invalid-entry",
      );
    }
    expect(stagedCountOf(state)).toBe(0);
    expect(stagedCountOf(bits)).toBe(0);
  });

  test("the proof of a block verifies only where the block lies", () => {
    const plan = caseNamed("eight-transactions");
    const [first, second] = plan.batches;
    if (first === undefined || second === undefined) {
      throw new Error("fixture: the plan takes two blocks");
    }
    const state = preparedAt(plan, "digest");
    const firstBatch = batchOf(plan, first, "digest");
    // Another root under the proof of the first block.
    refuse(
      stageBatch(state, plan, { ...firstBatch, blockRoot: OTHER }),
      "proof-invalid",
    );
    // The proof of another block.
    refuse(
      stageBatch(state, plan, { ...firstBatch, proof: second.proof }),
      "proof-invalid",
    );
    // A short proof.
    refuse(
      stageBatch(state, plan, {
        ...firstBatch,
        proof: firstBatch.proof.slice(1),
      }),
      "proof-invalid",
    );
    // At digest the leaves of the bodies must build the root the proof names.
    const reversed = [...firstBatch.entries].reverse();
    refuse(
      stageBatch(state, plan, { ...firstBatch, entries: reversed }),
      "proof-invalid",
    );
    // The blocks can come in any order.
    let staged = ok(stageBatch(state, plan, batchOf(plan, second, "digest")));
    staged = ok(stageBatch(staged, plan, firstBatch));
    expect(escrowFullyStaged(staged)).toBe(true);
  });

  test("at digest the escrow stores nothing the plan does not carry: a block whose identifiers are exchanged among its entries is refused, and what it stores is the plan's", () => {
    const plan = caseNamed("eight-transactions");
    const [first] = plan.batches;
    if (first === undefined) {
      throw new Error("fixture: the plan takes blocks");
    }
    const transactions = transactionsOf(plan, first);
    const batch = batchOf(plan, first, "digest");
    expect(transactions.length).toBeGreaterThan(1);
    const state = preparedAt(plan, "digest");
    // Each entry keeps its layer and its value, and takes the key of the next
    // one: the bodies no longer build the root of the block, whose proof and
    // root are the plan's.
    const exchanged: StagedPlanBatch = {
      ...batch,
      entries: transactions.map((tx, at) => {
        const next = transactions[(at + 1) % transactions.length] ?? tx;
        return bodyOf({ ...tx, key: next.key });
      }),
    };
    expect(exchanged.entries).not.toEqual(batch.entries);
    refuse(stageBatch(state, plan, exchanged), "proof-invalid");
    // Under the root of the exchanged bodies: the plan carries no such block,
    // so the proof names a root that d* does not hold.
    const leaves = exchanged.entries.map(
      (entry) => readPlanBody(hashing, entry)?.leaf ?? "",
    );
    refuse(
      stageBatch(state, plan, {
        ...exchanged,
        blockRoot: planBlockRoot(hashing, leaves),
      }),
      "proof-invalid",
    );
    expect(stagedCountOf(state)).toBe(0);
    // A block of the plan stores each identifier beside the leaf of its own
    // body. The layer is bound by the proof and is not recorded: an entry
    // holds zero, whatever the layer of its transaction, since on a ledger
    // that meters storage a value other than zero costs a written slot.
    const accepted = ok(stageBatch(state, plan, batch));
    expect(deliveredState(accepted)).toEqual(
      Object.fromEntries(transactions.map((tx) => [tx.key, tx.leaf])),
    );
    expect(transactions.some((tx) => tx.layer !== 0)).toBe(true);
    for (const tx of transactions) {
      expect(accepted.staged[tx.index]).toEqual({
        layer: 0,
        key: tx.key,
        value: tx.leaf,
      });
    }
  });

  test("a resubmitted block changes nothing; a block over staged leaves is refused", () => {
    const plan = caseNamed("eight-transactions");
    const [first] = plan.batches;
    if (first === undefined) {
      throw new Error("fixture: the plan takes blocks");
    }
    for (const granularity of ["digest", "packed-digest"] as const) {
      let state = preparedAt(plan, granularity);
      const batch = batchOf(plan, first, granularity);
      state = ok(stageBatch(state, plan, batch));
      // The same block again: accepted, and nothing changed.
      expect(ok(stageBatch(state, plan, batch), false)).toBe(state);
      expect(stagedCountOf(state)).toBe(4);
      if (granularity === "digest") {
        // At digest a body that differs from the plan's is another leaf: the
        // block no longer builds its root, and the escrow refuses it before
        // it looks at what it holds.
        const firstEntry = transactionsOf(plan, first)[0];
        if (firstEntry === undefined) {
          throw new Error("fixture: the block holds entries");
        }
        refuse(
          stageBatch(
            state,
            plan,
            withBody(batch, 0, { ...firstEntry, key: `${firstEntry.key}'` }),
          ),
          "proof-invalid",
        );
      }
    }
    // A block that covers staged leaves meets them, however valid it is.
    let state = preparedAt(plan, "digest");
    state = ok(stageBatch(state, plan, batchOf(plan, first, "digest")));
    const tree = buildPlanTree(
      hashing,
      plan.transactions.map((tx) => ({
        layer: tx.layer,
        key: tx.key,
        value: tx.value,
      })),
    );
    const wide = planBlock(tree, 0, 8);
    refuse(
      stageBatch(state, plan, {
        firstIndex: 0,
        blockSize: 8,
        blockRoot: wide.blockRoot,
        entries: bodiesOf(tree.transactions),
        proof: wide.proof,
      }),
      "already-staged",
    );
    expect(stagedCountOf(state)).toBe(4);
  });

  test("nothing is staged by a block before the escrow is prepared, nor after the commit", () => {
    const plan = caseNamed("four-transactions-two-layers");
    const block = plan.batches[0];
    if (block === undefined) {
      throw new Error("fixture: a plan has blocks");
    }
    const batch = batchOf(plan, block, "digest");
    refuse(
      stageBatch(committeeAt("digest"), plan, batch),
      "staging-before-prepared",
    );
    const state = ok(
      commitEscrow(
        approveAll(
          plan,
          stageAllBatches(plan, preparedAt(plan, "digest"), "digest"),
        ),
      ),
    );
    refuse(stageBatch(state, plan, batch), "staging-after-commit");
    // The prepared labels are checked for a block too.
    const open = preparedAt(plan, "digest");
    refuse(
      stageBatchEscrow(hashing, open, OTHER, plan.dStar, batch),
      "labels-mismatch",
    );
    refuse(
      stageBatchEscrow(hashing, open, plan.cStar, OTHER, batch),
      "labels-mismatch",
    );
  });

  test("at digest a key is written by one leaf only, in a block as in a transaction", () => {
    const plan = fixture.duplicateKeyCase;
    const block = plan.batches[0];
    const [first, second] = [...plan.transactions].sort(
      (a, b) => a.index - b.index,
    );
    if (block?.blockSize !== 2 || first === undefined || second === undefined) {
      throw new Error("fixture: the duplicate-key plan is one block of two");
    }
    // Both leaves verify against d*; in one block, the second key is the first's.
    const state = preparedAt(plan, "digest");
    refuse(
      stageBatch(state, plan, batchOf(plan, block, "digest")),
      "duplicate-key",
    );
    expect(stagedCountOf(state)).toBe(0);
    // No key is known at packed digest until the claims: the block stages,
    // and the claim of the second leaf is the one refused.
    let bits = stageAllBatches(
      plan,
      preparedAt(plan, "packed-digest"),
      "packed-digest",
    );
    expect(escrowFullyStaged(bits)).toBe(true);
    bits = ok(commitEscrow(approveAll(plan, bits)));
    bits = ok(claim(bits, plan, first));
    refuse(claim(bits, plan, second), "duplicate-key");
    expect(claimedCountOf(bits)).toBe(1);
    expect(stagedGet(hashing, bits, first.key)).toBe(first.value);
  });

  test("a member approves once, and only members approve", () => {
    const plan = caseNamed("one-transaction");
    let state = prepared(plan);
    state = ok(approveEscrow(state, plan.cStar, plan.dStar, "M1"));
    refuse(
      approveEscrow(state, plan.cStar, plan.dStar, "M1"),
      "already-approved",
    );
    refuse(approveEscrow(state, plan.cStar, plan.dStar, "w1"), "not-a-member");
    refuse(approveEscrow(state, plan.cStar, plan.dStar, ""), "not-a-member");
    expect(state.approvals).toEqual(["M1"]);
  });

  test("nothing is staged, approved or committed before the escrow is prepared", () => {
    const plan = caseNamed("one-transaction");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = committee();
    refuse(stage(state, plan, tx), "staging-before-prepared");
    refuse(
      approveEscrow(state, plan.cStar, plan.dStar, "M1"),
      "staging-before-prepared",
    );
    refuse(commitEscrow(state), "commit-before-prepared");
  });

  test("nothing is accepted after the commit", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = ok(
      commitEscrow(approveAll(plan, stageAllReverse(plan, prepared(plan)))),
    );
    refuse(commitEscrow(state), "already-committed");
    refuse(
      stageEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        tx.index,
        tx,
        tx.proof,
      ),
      "staging-after-commit",
    );
    refuse(
      approveEscrow(state, plan.cStar, plan.dStar, "M3"),
      "staging-after-commit",
    );
    refuse(
      prepareEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        "M3",
      ),
      "staging-after-commit",
    );
    // The delivered state is the staged one.
    expect(deliveredState(state)).toEqual(expectedDelivery(plan));
  });

  test("a refused call leaves the state untouched", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const state = approveAll(plan, stageAllReverse(plan, prepared(plan)));
    const refusedCalls = [
      approveEscrow(state, plan.cStar, plan.dStar, "M1"),
      prepareEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        "M1",
      ),
      prepareEscrow(hashing, state, plan.cStar, plan.dStar, 0, 0, "M3"),
      stageEscrow(
        hashing,
        state,
        OTHER,
        plan.dStar,
        0,
        { layer: 0, key: "k", value: "v" },
        [],
      ),
    ];
    for (const result of refusedCalls) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.state).toBe(state);
      }
    }
  });

  test("a quorum of one prepares and commits on one member; the whole committee may approve", () => {
    const plan = caseNamed("one-transaction");
    const created = createEscrow(fixture.members, 1);
    if (typeof created === "string") {
      throw new Error(`invalid committee: ${created}`);
    }
    let state = created;
    state = ok(
      prepareEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        "M1",
      ),
    );
    expect(state.phase).toBe("PREPARED");
    state = stageAllReverse(plan, state);
    state = ok(
      commitEscrow(ok(approveEscrow(state, plan.cStar, plan.dStar, "M1"))),
    );
    expect(state.commit?.approvers).toEqual(["M1"]);
    const all = approveAll(
      plan,
      stageAllReverse(plan, prepared(plan)),
      fixture.members.length,
    );
    expect(all.approvals).toEqual(fixture.members);
  });

  test("every violation name of the module is reached by a literal assertion", () => {
    expect([...seenViolations].sort()).toEqual([...ESCROW_VIOLATIONS].sort());
  });

  test("the Solidity contract reverts with the same violation names", () => {
    const source = readFileSync(CONTRACT_PATH, "utf8");
    const errors = new Set(
      [...source.matchAll(/^\s*error (\w+)\(\);/gm)].map((match) => match[1]),
    );
    const expected = new Set(
      ESCROW_VIOLATIONS.map((name) =>
        name
          .split("-")
          .map((part) => part[0].toUpperCase() + part.slice(1))
          .join(""),
      ),
    );
    expect([...errors].sort()).toEqual([...expected].sort());
  });
});

// ---- The writes of the rules ---------------------------------------------------

/**
 * The records of a state as a test writes them, to probe a copy: in the
 * package the rules alone write them.
 */
type RecordsOfATest = {
  readonly staged: Record<number, EscrowEntry>;
  readonly stagedLeaves: Record<number, boolean>;
  readonly claimed: Record<number, EscrowEntry>;
  readonly keyLeaf: Record<string, number>;
};

/** The three rules that write, under one shape: the rules and their reference are called alike. */
interface WritingRules {
  readonly stage: typeof stageEscrow;
  readonly batch: typeof stageBatchEscrow;
  readonly claim: typeof claimEscrow;
}

const rules: WritingRules = {
  stage: stageEscrow,
  batch: stageBatchEscrow,
  claim: claimEscrow,
};

/** The rules as they were before they wrote in place; the reference is at the end of this file. */
const copyingRules: WritingRules = {
  stage: referenceStageEscrow,
  batch: referenceStageBatchEscrow,
  claim: referenceClaimEscrow,
};

/** The state a call starts from, and the call. */
interface Started {
  readonly state: EscrowState;
  readonly call: (state: EscrowState) => EscrowResult;
}

/**
 * The contract of a refused call: it returns the state it was given, and
 * leaves the state deep-equal to a clone taken before the call.
 */
function expectRefusedUntouched(
  violation: EscrowViolationName,
  start: () => Started,
): void {
  const { state, call } = start();
  const before = cloneEscrowState(state);
  const result = call(state);
  if (result.ok) {
    throw new Error(`${violation}: the call was accepted`);
  }
  if (result.violation !== violation) {
    throw new Error(
      `refused as ${result.violation}, where ${violation} was expected`,
    );
  }
  if (result.state !== state) {
    throw new Error(
      `${violation}: the call returned another state than the one it was given`,
    );
  }
  if (!holdTheSame(state, before)) {
    throw new Error(`${violation}: a refused call wrote into the state`);
  }
}

/** The escrow of a packed plan with the transactions at `indexes` staged. */
function stagedAt(plan: FixtureCase, ...indexes: number[]): EscrowState {
  let state = prepared(plan);
  for (const index of indexes) {
    state = ok(stage(state, plan, leafOf(plan, index)));
  }
  return state;
}

/** The committed escrow of a packed digest plan with the entries at `indexes` claimed. */
function claimedAt(plan: FixtureCase, ...indexes: number[]): EscrowState {
  let state = ok(
    commitEscrow(
      approveAll(
        plan,
        stageAllBatches(
          plan,
          preparedAt(plan, "packed-digest"),
          "packed-digest",
        ),
      ),
    ),
  );
  for (const index of indexes) {
    state = ok(claim(state, plan, leafOf(plan, index)));
  }
  return state;
}

/** The two blocks of a fixture plan that takes two. */
function twoBlocksOf(plan: FixtureCase): readonly [FixtureBatch, FixtureBatch] {
  const [first, second] = plan.batches;
  if (first === undefined || second === undefined) {
    throw new Error(`fixture: ${plan.name} takes two blocks`);
  }
  return [first, second];
}

describe("The rules write the records of the state in place", () => {
  test("a refused stage returns the state it was given and leaves it as it was, whatever the violation", () => {
    const plan = caseNamed("eight-transactions");
    const [block] = twoBlocksOf(plan);
    const first = leafOf(plan, 0);
    const third = leafOf(plan, 3);
    const partlyStaged = (): EscrowState => stagedAt(plan, 1, 3, 5);
    const cases: readonly (readonly [EscrowViolationName, () => Started])[] = [
      [
        "staging-after-commit",
        () => ({
          state: ok(
            commitEscrow(
              approveAll(plan, stageAllReverse(plan, prepared(plan))),
            ),
          ),
          call: (state) => stage(state, plan, first),
        }),
      ],
      [
        "staging-before-prepared",
        () => ({
          state: committee(),
          call: (state) => stage(state, plan, first),
        }),
      ],
      [
        "labels-mismatch",
        () => ({
          state: partlyStaged(),
          call: (state) =>
            stageEscrow(
              hashing,
              state,
              OTHER,
              plan.dStar,
              first.index,
              first,
              first.proof,
            ),
        }),
      ],
      [
        "stage-form-not-allowed",
        () => ({
          state: ok(
            stageBatch(
              preparedAt(plan, "digest"),
              plan,
              batchOf(plan, block, "digest"),
            ),
          ),
          call: (state) => stage(state, plan, first),
        }),
      ],
      [
        "invalid-entry",
        () => ({
          state: partlyStaged(),
          call: (state) => stage(state, plan, first, ""),
        }),
      ],
      [
        "index-out-of-range",
        () => ({
          state: partlyStaged(),
          call: (state) =>
            stageEscrow(
              hashing,
              state,
              plan.cStar,
              plan.dStar,
              plan.leafCount,
              first,
              first.proof,
            ),
        }),
      ],
      [
        "already-staged",
        () => ({
          state: partlyStaged(),
          call: (state) =>
            stage(state, plan, third, third.key, "another value"),
        }),
      ],
      [
        "duplicate-key",
        () => ({
          state: partlyStaged(),
          call: (state) =>
            stage(state, plan, first, leafOf(plan, 1).key, "forged"),
        }),
      ],
      [
        "proof-invalid",
        () => ({
          state: partlyStaged(),
          call: (state) =>
            stageEscrow(
              hashing,
              state,
              plan.cStar,
              plan.dStar,
              first.index,
              first,
              first.proof.slice(1),
            ),
        }),
      ],
    ];
    // One case per violation the rule names.
    expect(new Set(cases.map(([violation]) => violation)).size).toBe(
      cases.length,
    );
    for (const [violation, start] of cases) {
      expectRefusedUntouched(violation, start);
    }
  });

  test("a refused block returns the state it was given and leaves it as it was, whatever the violation", () => {
    const plan = caseNamed("eight-transactions");
    const [firstBlock, secondBlock] = twoBlocksOf(plan);
    const first = batchOf(plan, firstBlock, "digest");
    const second = batchOf(plan, secondBlock, "digest");
    const [firstEntry] = transactionsOf(plan, firstBlock);
    const [secondEntry] = transactionsOf(plan, secondBlock);
    if (firstEntry === undefined || secondEntry === undefined) {
      throw new Error("fixture: the blocks hold entries");
    }
    const withFirstBlock = (): EscrowState =>
      ok(stageBatch(preparedAt(plan, "digest"), plan, first));
    const tree = buildPlanTree(
      hashing,
      plan.transactions.map(({ layer, key, value }) => ({ layer, key, value })),
    );
    const wide = planBlock(tree, 0, 8);
    // The plan that writes one key from two leaves: its block holds both,
    // and each leaf alone is a block of one.
    const twice = fixture.duplicateKeyCase;
    const twiceTree = buildPlanTree(
      hashing,
      twice.transactions.map(({ layer, key, value }) => ({
        layer,
        key,
        value,
      })),
    );
    const leafAsBlock = (index: number): StagedPlanBatch =>
      batchOf(twice, planBlock(twiceTree, index, 1), "digest");
    const cases: readonly (readonly [EscrowViolationName, () => Started])[] = [
      [
        "staging-after-commit",
        () => ({
          state: ok(
            commitEscrow(
              approveAll(
                plan,
                stageAllBatches(plan, preparedAt(plan, "digest"), "digest"),
              ),
            ),
          ),
          call: (state) => stageBatch(state, plan, first),
        }),
      ],
      [
        "staging-before-prepared",
        () => ({
          state: committeeAt("digest"),
          call: (state) => stageBatch(state, plan, first),
        }),
      ],
      [
        "labels-mismatch",
        () => ({
          state: withFirstBlock(),
          call: (state) =>
            stageBatchEscrow(hashing, state, OTHER, plan.dStar, second),
        }),
      ],
      [
        "stage-form-not-allowed",
        () => ({
          state: stagedAt(plan, 0, 1, 2, 3),
          call: (state) => stageBatch(state, plan, second),
        }),
      ],
      [
        "invalid-batch",
        () => ({
          state: withFirstBlock(),
          call: (state) =>
            stageBatch(state, plan, { ...second, firstIndex: 5 }),
        }),
      ],
      [
        "invalid-entry",
        () => ({
          state: withFirstBlock(),
          call: (state) =>
            stageBatch(
              state,
              plan,
              withBody(second, 0, { ...secondEntry, key: "" }),
            ),
        }),
      ],
      // The proof of the block, then the bodies whose leaves must build its root.
      [
        "proof-invalid",
        () => ({
          state: withFirstBlock(),
          call: (state) =>
            stageBatch(state, plan, {
              ...second,
              proof: second.proof.slice(1),
            }),
        }),
      ],
      [
        "proof-invalid",
        () => ({
          state: withFirstBlock(),
          call: (state) =>
            stageBatch(state, plan, {
              ...second,
              entries: [...second.entries].reverse(),
            }),
        }),
      ],
      // A staged block whose one body differs from the plan's, which is
      // another leaf, then a block over leaves another block staged.
      [
        "proof-invalid",
        () => ({
          state: withFirstBlock(),
          call: (state) =>
            stageBatch(
              state,
              plan,
              withBody(first, 0, { ...firstEntry, key: `${firstEntry.key}'` }),
            ),
        }),
      ],
      [
        "already-staged",
        () => ({
          state: withFirstBlock(),
          call: (state) =>
            stageBatch(state, plan, {
              firstIndex: 0,
              blockSize: 8,
              blockRoot: wide.blockRoot,
              entries: bodiesOf(tree.transactions),
              proof: wide.proof,
            }),
        }),
      ],
      // The key of a leaf another block staged, then the key that two
      // leaves of the block write.
      [
        "duplicate-key",
        () => ({
          state: ok(
            stageBatch(preparedAt(twice, "digest"), twice, leafAsBlock(0)),
          ),
          call: (state) => stageBatch(state, twice, leafAsBlock(1)),
        }),
      ],
      [
        "duplicate-key",
        () => ({
          state: preparedAt(twice, "digest"),
          call: (state) =>
            stageBatch(
              state,
              twice,
              batchOf(twice, planBlock(twiceTree, 0, 2), "digest"),
            ),
        }),
      ],
    ];
    // One case per violation the rule names, and one more where it refuses
    // from two places under the same name.
    expect(new Set(cases.map(([violation]) => violation)).size).toBe(9);
    expect(cases).toHaveLength(12);
    for (const [violation, start] of cases) {
      expectRefusedUntouched(violation, start);
    }
  });

  test("a refused claim returns the state it was given and leaves it as it was, whatever the violation", () => {
    const plan = caseNamed("eight-transactions");
    const first = leafOf(plan, 0);
    const third = leafOf(plan, 3);
    const partlyClaimed = (): EscrowState => claimedAt(plan, 1, 3, 5);
    const beforeTheCommit = (): EscrowState =>
      stageAllBatches(plan, preparedAt(plan, "packed-digest"), "packed-digest");
    const cases: readonly (readonly [EscrowViolationName, () => Started])[] = [
      [
        "stage-form-not-allowed",
        () => ({
          state: ok(
            commitEscrow(
              approveAll(plan, stageAllReverse(plan, prepared(plan))),
            ),
          ),
          call: (state) => claim(state, plan, first),
        }),
      ],
      [
        "claim-before-commit",
        () => ({
          state: beforeTheCommit(),
          call: (state) => claim(state, plan, first),
        }),
      ],
      [
        "labels-mismatch",
        () => ({
          state: partlyClaimed(),
          call: (state) =>
            claimEscrow(
              hashing,
              state,
              OTHER,
              plan.dStar,
              first.index,
              first,
              first.proof,
            ),
        }),
      ],
      [
        "invalid-entry",
        () => ({
          state: partlyClaimed(),
          call: (state) => claim(state, plan, first, ""),
        }),
      ],
      [
        "index-out-of-range",
        () => ({
          state: partlyClaimed(),
          call: (state) =>
            claimEscrow(
              hashing,
              state,
              plan.cStar,
              plan.dStar,
              plan.leafCount,
              first,
              first.proof,
            ),
        }),
      ],
      [
        "already-claimed",
        () => ({
          state: partlyClaimed(),
          call: (state) =>
            claim(state, plan, third, third.key, "another value"),
        }),
      ],
      [
        "duplicate-key",
        () => ({
          state: partlyClaimed(),
          call: (state) =>
            claim(state, plan, first, leafOf(plan, 1).key, "forged"),
        }),
      ],
      [
        "proof-invalid",
        () => ({
          state: partlyClaimed(),
          call: (state) =>
            claimEscrow(
              hashing,
              state,
              plan.cStar,
              plan.dStar,
              first.index,
              first,
              first.proof.slice(1),
            ),
        }),
      ],
    ];
    // One case per violation the rule names.
    expect(new Set(cases.map(([violation]) => violation)).size).toBe(
      cases.length,
    );
    for (const [violation, start] of cases) {
      expectRefusedUntouched(violation, start);
    }
  });

  test("an accepted stage writes its entry into the state it was given, and returns that state", () => {
    const plan = caseNamed("eight-transactions");
    const state = stagedAt(plan, 1, 3);
    const before = cloneEscrowState(state);
    const first = leafOf(plan, 0);
    const result = stage(state, plan, first);
    expect(ok(result)).toBe(state);
    expect(Object.keys(state.staged).map(Number)).toEqual([0, 1, 3]);
    expect(state.staged[0]).toEqual({
      layer: first.layer,
      key: first.key,
      value: first.value,
    });
    // What was staged stays as it was.
    expect(state.staged[1]).toEqual(before.staged[1]);
    expect(state.staged[3]).toEqual(before.staged[3]);
    expect(state.keyLeaf[keyIdOf(hashing, first.key)]).toBe(first.index);
    // A key is written where it was not: after those of the leaves staged
    // before, as the copies wrote it.
    expect(Object.keys(state.keyLeaf)).toEqual(
      [leafOf(plan, 1), leafOf(plan, 3), first].map((tx) =>
        keyIdOf(hashing, tx.key),
      ),
    );
    // The other records are not the stage's to write.
    expect(state.stagedLeaves).toEqual({});
    expect(state.claimed).toEqual({});
    expect(stagedGet(hashing, state, first.key)).toBe(first.value);
  });

  test("an accepted block writes its entries into the state it was given, and returns that state", () => {
    const plan = caseNamed("eight-transactions");
    const [firstBlock, secondBlock] = twoBlocksOf(plan);
    // At digest, the second block first: the first then lands before it.
    const state = ok(
      stageBatch(
        preparedAt(plan, "digest"),
        plan,
        batchOf(plan, secondBlock, "digest"),
      ),
    );
    const result = stageBatch(state, plan, batchOf(plan, firstBlock, "digest"));
    expect(ok(result)).toBe(state);
    expect(Object.keys(state.staged).map(Number)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
    for (const tx of plan.transactions) {
      expect(state.staged[tx.index]).toEqual({
        layer: 0,
        key: tx.key,
        value: tx.leaf,
      });
      expect(state.keyLeaf[keyIdOf(hashing, tx.key)]).toBe(tx.index);
    }
    expect(Object.keys(state.keyLeaf)).toHaveLength(plan.leafCount);
    expect(state.stagedLeaves).toEqual({});
    expect(state.claimed).toEqual({});
    expect(deliveredState(state)).toEqual(
      Object.fromEntries(plan.transactions.map((tx) => [tx.key, tx.leaf])),
    );
    // At packed digest: one bit per leaf, and no entry.
    const bits = preparedAt(plan, "packed-digest");
    const written = stageBatch(
      bits,
      plan,
      batchOf(plan, firstBlock, "packed-digest"),
    );
    expect(ok(written)).toBe(bits);
    expect(bits.stagedLeaves).toEqual({ 0: true, 1: true, 2: true, 3: true });
    expect(bits.staged).toEqual({});
    expect(bits.claimed).toEqual({});
    expect(bits.keyLeaf).toEqual({});
  });

  test("an accepted claim writes its entry into the state it was given, and returns that state", () => {
    const plan = caseNamed("eight-transactions");
    const state = claimedAt(plan, 1, 3);
    const before = cloneEscrowState(state);
    const first = leafOf(plan, 0);
    const result = claim(state, plan, first);
    expect(ok(result)).toBe(state);
    expect(Object.keys(state.claimed).map(Number)).toEqual([0, 1, 3]);
    expect(state.claimed[0]).toEqual({
      layer: first.layer,
      key: first.key,
      value: first.value,
    });
    // What was claimed stays as it was, and so do the bits.
    expect(state.claimed[1]).toEqual(before.claimed[1]);
    expect(state.claimed[3]).toEqual(before.claimed[3]);
    expect(state.stagedLeaves).toEqual(before.stagedLeaves);
    expect(state.keyLeaf[keyIdOf(hashing, first.key)]).toBe(first.index);
    expect(state.staged).toEqual({});
    expect(deliveredState(state)).toEqual(
      Object.fromEntries(
        [first, leafOf(plan, 1), leafOf(plan, 3)].map((tx) => [
          tx.key,
          tx.value,
        ]),
      ),
    );
  });

  test("a resubmission returns the state it was given, and leaves it as it was", () => {
    const plan = caseNamed("eight-transactions");
    const [firstBlock] = twoBlocksOf(plan);
    const atDigest = batchOf(plan, firstBlock, "digest");
    const atPackedDigest = batchOf(plan, firstBlock, "packed-digest");
    const cases: readonly (readonly [string, () => Started])[] = [
      [
        "a stage",
        () => ({
          state: stagedAt(plan, 0, 2),
          call: (state) => stage(state, plan, leafOf(plan, 2)),
        }),
      ],
      [
        "a block at digest",
        () => ({
          state: ok(stageBatch(preparedAt(plan, "digest"), plan, atDigest)),
          call: (state) => stageBatch(state, plan, atDigest),
        }),
      ],
      [
        "a block at packed digest",
        () => ({
          state: ok(
            stageBatch(preparedAt(plan, "packed-digest"), plan, atPackedDigest),
          ),
          call: (state) => stageBatch(state, plan, atPackedDigest),
        }),
      ],
      [
        "a claim",
        () => ({
          state: claimedAt(plan, 5),
          call: (state) => claim(state, plan, leafOf(plan, 5)),
        }),
      ],
    ];
    for (const [what, start] of cases) {
      const { state, call } = start();
      const before = cloneEscrowState(state);
      const result = call(state);
      expect(ok(result, false)).toBe(state);
      if (!holdTheSame(state, before)) {
        throw new Error(`${what}: a resubmission wrote into the state`);
      }
    }
  });

  test("cloneEscrowState gives a copy whose records are written without the state changing, for the four records", () => {
    const plan = caseNamed("eight-transactions");
    const [firstBlock] = twoBlocksOf(plan);
    const forged: EscrowEntry = { layer: 0, key: "k", value: "v" };
    /** A write into one record of the copy. */
    const probes: readonly {
      readonly record: keyof RecordsOfATest;
      readonly write: (records: RecordsOfATest) => void;
    }[] = [
      {
        record: "staged",
        write: (records) => {
          records.staged[99] = forged;
        },
      },
      {
        record: "stagedLeaves",
        write: (records) => {
          records.stagedLeaves[99] = true;
        },
      },
      {
        record: "claimed",
        write: (records) => {
          records.claimed[99] = forged;
        },
      },
      {
        record: "keyLeaf",
        write: (records) => {
          records.keyLeaf["a key of no entry"] = 7;
        },
      },
    ];
    // A state that holds entries and keys, at digest, and one that holds
    // bits, entries and keys, at packed digest after the commit.
    const states: readonly EscrowState[] = [
      ok(
        stageBatch(
          preparedAt(plan, "digest"),
          plan,
          batchOf(plan, firstBlock, "digest"),
        ),
      ),
      claimedAt(plan, 1, 3),
    ];
    for (const state of states) {
      const copy = cloneEscrowState(state);
      // The copy holds what the state holds, in objects of its own.
      expect(copy).toEqual(state);
      expect(JSON.stringify(copy)).toBe(JSON.stringify(state));
      for (const { record } of probes) {
        expect(copy[record]).not.toBe(state[record]);
      }
      // The entries are copies too.
      for (const index of [0, 1]) {
        const entry = state.staged[index] ?? state.claimed[index];
        if (entry !== undefined) {
          const copied = copy.staged[index] ?? copy.claimed[index];
          expect(copied).toEqual(entry);
          expect(copied).not.toBe(entry);
        }
      }
      // The fields no call writes in place are shared.
      expect(copy.members).toBe(state.members);
      // The copy is written, record by record: the state does not move.
      const untouched = cloneEscrowState(state);
      const records = copy as RecordsOfATest;
      for (const { write } of probes) {
        write(records);
        expect(holdTheSame(state, untouched)).toBe(true);
        expect(holdTheSame(copy, untouched)).toBe(false);
      }
    }
    // The rules write the state, record by record: the copy does not move.
    const writes: readonly (readonly [
      string,
      () => EscrowState,
      (state: EscrowState) => EscrowState,
    ])[] = [
      [
        "staged and keyLeaf by a stage",
        () => stagedAt(plan, 1),
        (state) => ok(stage(state, plan, leafOf(plan, 0))),
      ],
      [
        "stagedLeaves by a block",
        () => preparedAt(plan, "packed-digest"),
        (state) =>
          ok(
            stageBatch(state, plan, batchOf(plan, firstBlock, "packed-digest")),
          ),
      ],
      [
        "claimed and keyLeaf by a claim",
        () => claimedAt(plan, 1),
        (state) => ok(claim(state, plan, leafOf(plan, 0))),
      ],
    ];
    for (const [what, start, write] of writes) {
      const state = start();
      const copy = cloneEscrowState(state);
      const before = cloneEscrowState(state);
      expect(write(state)).toBe(state);
      if (!holdTheSame(copy, before)) {
        throw new Error(`${what}: the copy moved with the state`);
      }
    }
  });
});

// ---- The rules against the rules as they were -----------------------------------

/**
 * Whether two values hold the same: every own enumerable property, by
 * name, as deep as the values go. It is written for the sequences, where a
 * comparison stands at every call: it sees a property that holds undefined,
 * which a comparison after JSON would not.
 */
function holdTheSame(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null
  ) {
    return false;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (const key of leftKeys) {
    if (
      !Object.prototype.hasOwnProperty.call(right, key) ||
      !holdTheSame(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      )
    ) {
      return false;
    }
  }
  return true;
}

/** One call of a sequence, as the rules take it. */
type SequenceCall =
  | {
      readonly rule: "stage" | "claim";
      readonly cStar: string;
      readonly dStar: string;
      readonly index: number;
      readonly tx: PlanTransaction;
      readonly proof: readonly string[];
    }
  | {
      readonly rule: "batch";
      readonly cStar: string;
      readonly dStar: string;
      readonly batch: StagedPlanBatch;
    }
  | {
      readonly rule: "prepare";
      readonly member: string;
      readonly cStar: string;
      readonly dStar: string;
      readonly leafCount: number;
      readonly depth: number;
    }
  | {
      readonly rule: "approve";
      readonly member: string;
      readonly cStar: string;
      readonly dStar: string;
    }
  | { readonly rule: "commit" };

/** The call, made to one set of writing rules over a state. */
function callTheRules(
  writing: WritingRules,
  hashing: Hashing,
  state: EscrowState,
  call: SequenceCall,
): EscrowResult {
  switch (call.rule) {
    case "stage":
      return writing.stage(
        hashing,
        state,
        call.cStar,
        call.dStar,
        call.index,
        call.tx,
        call.proof,
      );
    case "batch":
      return writing.batch(hashing, state, call.cStar, call.dStar, call.batch);
    case "claim":
      return writing.claim(
        hashing,
        state,
        call.cStar,
        call.dStar,
        call.index,
        call.tx,
        call.proof,
      );
    case "prepare":
      return prepareEscrow(
        hashing,
        state,
        call.cStar,
        call.dStar,
        call.leafCount,
        call.depth,
        call.member,
      );
    case "approve":
      return approveEscrow(state, call.cStar, call.dStar, call.member);
    case "commit":
      return commitEscrow(state);
  }
}

/** A plan of `leafCount` leaves with distinct keys, in three layers, staged in blocks of at most 16. */
function planOfLeaves(leafCount: number): FixtureCase {
  return planOf(
    Array.from({ length: leafCount }, (_, index) => ({
      layer: index % 3,
      key: `k${index}`,
      value: `v${index}`,
    })),
    16,
  );
}

/**
 * A sequence of calls at one level, over the life of an escrow: before it
 * is prepared, the prepares, the staging with the forms of the other levels
 * between its calls, the approvals and the commit, then what comes after.
 * Each transaction is staged, claimed or passed in a block as the plan has
 * it, or deviating: other labels, another index, another key, value or
 * layer, an empty key, another proof; a block misaligned, of another size,
 * under another root or another proof, its bodies reversed, without its
 * bodies or with a body that names no key, its identifiers exchanged among
 * its entries, or the bodies of another part of the plan.
 * The calls of the plan come again, so that what is staged is resubmitted,
 * and a fifth of them once more, mostly deviating, so that a staged leaf or
 * block, or a claimed entry, meets another submission.
 */
function sequenceOf(
  plan: FixtureCase,
  granularity: EscrowGranularity,
  random: SeededRandom,
): SequenceCall[] {
  const calls: SequenceCall[] = [];
  const { transactions, batches } = plan;
  const [m1, m2, m3] = fixture.members;
  const firstBatch = batches[0];
  if (m1 === undefined || m2 === undefined || m3 === undefined) {
    throw new Error("fixture: three members expected");
  }
  if (firstBatch === undefined) {
    throw new Error("fixture: a plan has blocks");
  }
  const pair = { cStar: plan.cStar, dStar: plan.dStar };
  const pick = <T>(items: readonly T[]): T =>
    items[random.int(0, items.length - 1)] as T;
  /** The labels of a deviating call: one of the plan's two, the other one. */
  const otherLabels = (): { readonly cStar: string; readonly dStar: string } =>
    random.bool(0.5) ? { ...pair, cStar: OTHER } : { ...pair, dStar: OTHER };
  const prepare = (
    member: string,
    tuple: { readonly cStar: string; readonly dStar: string } = pair,
    size: readonly [number, number] = [plan.leafCount, plan.depth],
  ): SequenceCall => ({
    rule: "prepare",
    member,
    ...tuple,
    leafCount: size[0],
    depth: size[1],
  });
  const approve = (
    member: string,
    tuple: { readonly cStar: string; readonly dStar: string } = pair,
  ): SequenceCall => ({ rule: "approve", member, ...tuple });
  /** A stage or a claim of the leaf at `index`: the plan's, or a deviation. */
  const entryCall = (
    rule: "stage" | "claim",
    index: number,
    deviate: boolean,
  ): SequenceCall => {
    const tx = leafOf(plan, index);
    let at = index;
    let submitted: PlanTransaction = {
      layer: tx.layer,
      key: tx.key,
      value: tx.value,
    };
    let proof: readonly string[] = tx.proof;
    let labels: { readonly cStar: string; readonly dStar: string } = pair;
    if (deviate) {
      switch (random.int(0, 7)) {
        case 0:
          at = pick([-1, plan.leafCount, random.int(0, plan.leafCount - 1)]);
          break;
        case 1:
          submitted = { ...submitted, value: `${submitted.value}'` };
          break;
        case 2:
          submitted = { ...submitted, key: pick(transactions).key };
          break;
        case 3:
          submitted = { ...submitted, key: "" };
          break;
        case 4:
          submitted = { ...submitted, layer: tx.layer + 1 };
          break;
        case 5:
          proof = random.bool(0.5)
            ? tx.proof.slice(1)
            : pick(transactions).proof;
          break;
        case 6:
          submitted = { ...submitted, key: `${tx.key}-forged` };
          break;
        default:
          labels = otherLabels();
          break;
      }
    }
    return { rule, ...labels, index: at, tx: submitted, proof };
  };
  /** A block of the plan in the form of the level: the plan's, or a deviation. */
  const batchCall = (block: FixtureBatch, deviate: boolean): SequenceCall => {
    const held = transactionsOf(plan, block);
    const named = granularity === "digest";
    let batch: StagedPlanBatch = {
      firstIndex: block.firstIndex,
      blockSize: block.blockSize,
      blockRoot: block.blockRoot,
      entries: named ? bodiesOf(held) : [],
      proof: block.proof,
    };
    let labels: { readonly cStar: string; readonly dStar: string } = pair;
    if (deviate) {
      switch (random.int(0, 8)) {
        case 0:
          batch = { ...batch, firstIndex: block.firstIndex + 1 };
          break;
        case 1:
          batch = { ...batch, blockSize: block.blockSize * 2 };
          break;
        case 2:
          batch = { ...batch, blockRoot: OTHER };
          break;
        case 3:
          batch = {
            ...batch,
            proof: random.bool(0.5)
              ? block.proof.slice(1)
              : pick(batches).proof,
          };
          break;
        case 4:
          batch = { ...batch, entries: [...batch.entries].reverse() };
          break;
        case 5: {
          // No body at all, or a body that names no key.
          const firstHeld = held[0];
          if (firstHeld === undefined) {
            throw new Error("fixture: the block holds entries");
          }
          batch = random.bool(0.5)
            ? { ...batch, entries: [] }
            : withBody(batch, 0, { ...firstHeld, key: "" });
          break;
        }
        case 6:
          // The identifiers exchanged among the entries: each body takes the
          // key of the next one.
          batch = {
            ...batch,
            entries: held.map((tx, at) =>
              bodyOf({ ...tx, key: (held[(at + 1) % held.length] ?? tx).key }),
            ),
          };
          break;
        case 7:
          batch = {
            ...batch,
            entries: bodiesOf(transactions.slice(0, block.blockSize)),
          };
          break;
        default:
          labels = otherLabels();
          break;
      }
    }
    return { rule: "batch", ...labels, batch };
  };
  /** The unit of the level at `at`: a transaction at packed, a block otherwise. */
  const unit = (at: number, deviate: boolean): SequenceCall =>
    granularity === "packed"
      ? entryCall("stage", at, deviate)
      : batchCall(batches[at] as FixtureBatch, deviate);
  const unitCount =
    granularity === "packed" ? transactions.length : batches.length;
  /** The indexes of a fifth of the units, in any order: the units called again. */
  const aFifthOf = (count: number): number[] =>
    random
      .shuffle(Array.from({ length: count }, (_, at) => at))
      .slice(0, Math.ceil(count / 5));
  // The forms of the other levels, as the plan would call them.
  const otherForms: readonly SequenceCall[] = [
    entryCall("stage", 0, false),
    entryCall("claim", 0, false),
    batchCall(firstBatch, false),
  ];

  // Before the escrow is prepared: every entry point is called as the plan
  // calls it; the prepare is the one call that is accepted.
  calls.push(
    entryCall("stage", 0, false),
    entryCall("claim", 0, false),
    batchCall(firstBatch, false),
    approve(m1),
    { rule: "commit" },
    prepare(m1),
  );
  // The prepares: what counts for nothing, then the quorum.
  calls.push(
    prepare("Outsider"),
    prepare(m1),
    prepare(m1, { ...pair, dStar: OTHER }),
    prepare(m2, pair, [plan.leafCount, plan.depth + 1]),
    prepare(m2),
    prepare(m3),
    { rule: "commit" },
    approve("Outsider"),
  );
  // The staging, in any order: each unit as the plan has it or deviating,
  // with the forms of the other levels between its calls.
  const order = random.shuffle(
    Array.from({ length: unitCount }, (_, at) => at),
  );
  for (const at of order) {
    calls.push(unit(at, random.bool(0.55)));
    if (random.bool(0.2)) {
      calls.push(pick(otherForms));
    }
  }
  // The quorum approves what is staged so far; a commit says whether that
  // is the plan.
  calls.push(
    approve("Outsider"),
    approve(m1, { ...pair, dStar: OTHER }),
    approve(m1),
    approve(m1),
    approve(m2),
    { rule: "commit" },
  );
  // The plan completes: every unit as the plan has it, so that what is
  // staged already is resubmitted.
  for (let at = 0; at < unitCount; at += 1) {
    calls.push(unit(at, false));
  }
  // A fifth of the plan is called again, mostly deviating: a staged leaf
  // or block meets another submission.
  for (const at of aFifthOf(unitCount)) {
    calls.push(unit(at, random.bool(0.7)));
  }
  // The committee completes its approvals, and the escrow commits once.
  calls.push(approve(m2), approve(m3), { rule: "commit" }, { rule: "commit" });
  // After the commit: the forms of the staging are closed, and at packed
  // digest the users claim their entries, each as the plan has it or
  // deviating, then as the plan has it.
  calls.push(
    entryCall("stage", 0, false),
    batchCall(firstBatch, false),
    approve(m3),
    prepare(m3),
    entryCall("claim", 0, false),
  );
  if (granularity === "packed-digest") {
    const leafCount = transactions.length;
    for (const index of random.shuffle(
      Array.from({ length: leafCount }, (_, at) => at),
    )) {
      calls.push(entryCall("claim", index, random.bool(0.55)));
    }
    for (const { index } of transactions) {
      calls.push(entryCall("claim", index, false));
    }
    // A fifth of the entries are claimed again, mostly deviating: a
    // claimed leaf meets another claim.
    for (const index of aFifthOf(leafCount)) {
      calls.push(entryCall("claim", index, random.bool(0.7)));
    }
  }
  return calls;
}

/** The rules that write the records of the state in place. */
const WRITING_RULES: readonly SequenceCall["rule"][] = [
  "stage",
  "batch",
  "claim",
];

/** Every violation an entry point returns: the names of the module, save the two only createEscrow returns. */
const ENTRY_POINT_VIOLATIONS: readonly EscrowViolationName[] =
  ESCROW_VIOLATIONS.filter(
    (name) => name !== "invalid-committee" && name !== "invalid-granularity",
  );

/** What the sequences produced between them: the violations, and the calls by outcome. */
const ofTheSequences = {
  violations: new Set<EscrowViolationName>(),
  writes: 0,
  resubmissions: 0,
  refusals: 0,
};

/** The outcome of a call, as it is compared and reported. */
function outcomeOf(result: EscrowResult): string {
  return result.ok
    ? `accepted, changed ${String(result.changed)}`
    : `refused, ${result.violation}`;
}

/**
 * Runs a sequence on two escrows: the rules on one, the rules as they were
 * on the other. Every call must have the same outcome on both and leave
 * the two states holding the same, and the rules must keep the contract of
 * their writes at every call.
 */
function runSequence(
  plan: FixtureCase,
  granularity: EscrowGranularity,
  seed: number,
): void {
  const calls = sequenceOf(plan, granularity, new SeededRandom(seed));
  const actualStart = createEscrow(
    fixture.members,
    fixture.quorum,
    granularity,
  );
  const expectedStart = createEscrow(
    fixture.members,
    fixture.quorum,
    granularity,
  );
  if (typeof actualStart === "string" || typeof expectedStart === "string") {
    throw new Error("fixture: the committee is refused");
  }
  let actual = actualStart;
  let expected = expectedStart;
  calls.forEach((call, at): void => {
    const passed = actual;
    // The rules as they were copy the records, so the state they are given
    // stays the state before the call, whatever they answer.
    const before = expected;
    const actualOutcome = callTheRules(rules, hashing, passed, call);
    const expectedOutcome = callTheRules(copyingRules, hashing, before, call);
    actual = actualOutcome.state;
    expected = expectedOutcome.state;
    const changed = actualOutcome.ok && actualOutcome.changed;
    if (outcomeOf(actualOutcome) !== outcomeOf(expectedOutcome)) {
      throw new Error(
        `call ${at}, ${call.rule}: the rules answer "${outcomeOf(actualOutcome)}", the rules as they were "${outcomeOf(expectedOutcome)}"`,
      );
    }
    if (WRITING_RULES.includes(call.rule)) {
      if (actual !== passed) {
        throw new Error(
          `call ${at}, ${call.rule}: the rules returned another state than the one they were given`,
        );
      }
      // The rules as they were return the state they were given when a call
      // changes nothing, and a new one when it writes.
      if ((expected !== before) !== changed) {
        throw new Error(
          `call ${at}, ${call.rule}: the rules as they were returned ${expected !== before ? "a new state" : "the state they were given"} for a call that ${changed ? "writes" : "changes nothing"}`,
        );
      }
    }
    // One comparison by call. After a call that changes nothing it stands
    // between the state the rules returned and the state before the call,
    // which the rules as they were still hold: a write shows there.
    if (!holdTheSame(actual, expected)) {
      throw new Error(
        `call ${at}, ${call.rule}, ${outcomeOf(actualOutcome)}: the rules and the rules as they were hold different states`,
      );
    }
    if (actualOutcome.ok) {
      if (changed) {
        ofTheSequences.writes += 1;
      } else {
        ofTheSequences.resubmissions += 1;
      }
    } else {
      ofTheSequences.refusals += 1;
      ofTheSequences.violations.add(
        actualOutcome.violation as EscrowViolationName,
      );
    }
  });
  // At the end of the sequence the two escrows read the same, and their
  // serialized form is the same: it is the form the chaincode stores.
  expect(actual).toEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  expect(stagedInDeliveryOrder(actual)).toEqual(
    stagedInDeliveryOrder(expected),
  );
  expect(deliveredState(actual)).toEqual(deliveredState(expected));
  expect([
    stagedCountOf(actual),
    claimedCountOf(actual),
    escrowFullyStaged(actual),
  ]).toEqual([
    stagedCountOf(expected),
    claimedCountOf(expected),
    escrowFullyStaged(expected),
  ]);
  for (const { key } of plan.transactions) {
    expect(stagedGet(hashing, actual, key)).toBe(
      stagedGet(hashing, expected, key),
    );
  }
}

describe("The rules against the rules as they were, over sequences of random calls", () => {
  /** The sizes of the plans, at the three levels. */
  const cases = [1, 17, 100, 1000].flatMap((leafCount) =>
    ESCROW_GRANULARITIES.map(
      (granularity) => [leafCount, granularity] as const,
    ),
  );

  test("the comparison the sequences stand on tells apart states that differ in any record", () => {
    const plan = caseNamed("eight-transactions");
    const state = claimedAt(plan, 1, 3);
    expect(holdTheSame(state, cloneEscrowState(state))).toBe(true);
    const differences: readonly ((other: RecordsOfATest) => void)[] = [
      (other) => {
        Reflect.deleteProperty(other.claimed, 1);
      },
      (other) => {
        other.claimed[3] = { layer: 9, key: "k3", value: "v3" };
      },
      (other) => {
        other.keyLeaf["a key of no entry"] = 1;
      },
      (other) => {
        Reflect.deleteProperty(other.stagedLeaves, 2);
      },
      (other) => {
        other.claimed[7] = undefined as unknown as EscrowEntry;
      },
    ];
    for (const differ of differences) {
      const other = cloneEscrowState(state) as RecordsOfATest;
      differ(other);
      expect(holdTheSame(other, state)).toBe(false);
    }
    // A state the rules wrote since is told apart as well.
    const written = cloneEscrowState(state);
    ok(claim(written, plan, leafOf(plan, 0)));
    expect(holdTheSame(written, state)).toBe(false);
  });

  test.each(cases)(
    "a plan of size %s at %s: every call has the outcome it had, and the states hold the same",
    (leafCount, granularity) => {
      runSequence(
        planOfLeaves(leafCount),
        granularity,
        leafCount * 3 + ESCROW_GRANULARITIES.indexOf(granularity) + 1,
      );
    },
  );

  test("the sequences reach every violation of the entry points, and every outcome of the rules", () => {
    expect([...ofTheSequences.violations].sort()).toEqual(
      [...ENTRY_POINT_VIOLATIONS].sort(),
    );
    expect(ofTheSequences.writes).toBeGreaterThan(cases.length);
    expect(ofTheSequences.resubmissions).toBeGreaterThan(cases.length);
    expect(ofTheSequences.refusals).toBeGreaterThan(cases.length);
  });
});

// ---- The reference: the rules as they were -------------------------------------
//
// The three rules that write, as the module stood before they wrote their
// records in place: an accepted call returned a new state, made of copies of
// the records. They are copied here as they were, renamed, to be the
// reference the rules are checked against over the sequences above: the two
// must take and refuse the same calls, and end in the same state. The
// private helpers they use are repeated with them; the rest is the module's.
// A rule the module changed since, the reading of the bodies of a block at
// digest, is carried into its copy as the module has it.

function sameEntryOfTheReference(a: EscrowEntry, b: PlanTransaction): boolean {
  return a.layer === b.layer && a.key === b.key && a.value === b.value;
}

function refusedByTheReference(
  state: EscrowState,
  violation: EscrowViolationName,
): EscrowViolation {
  return { ok: false, violation, state };
}

function acceptedByTheReference(
  state: EscrowState,
  changed: boolean,
): EscrowSuccess {
  return { ok: true, state, changed };
}

/**
 * stage: verifies one plan transaction and stores it at its leaf index.
 * `tx` is the transaction the entry stores: its layer, key and value.
 */
function referenceStageEscrow(
  hashing: Hashing,
  state: EscrowState,
  cStar: string,
  dStar: string,
  index: number,
  tx: PlanTransaction,
  proof: readonly string[],
): EscrowResult {
  if (state.phase === "COMMITTED") {
    return refusedByTheReference(state, "staging-after-commit");
  }
  if (state.phase !== "PREPARED") {
    return refusedByTheReference(state, "staging-before-prepared");
  }
  if (
    normalizeBytes32(cStar) !== state.cStar ||
    normalizeBytes32(dStar) !== state.dStar
  ) {
    return refusedByTheReference(state, "labels-mismatch");
  }
  // One transaction with its own proof is the form of the packed level.
  if (state.migrationGranularity !== "packed") {
    return refusedByTheReference(state, "stage-form-not-allowed");
  }
  if (tx.key.length === 0) {
    return refusedByTheReference(state, "invalid-entry");
  }
  if (!Number.isInteger(index) || index < 0 || index >= state.leafCount) {
    return refusedByTheReference(state, "index-out-of-range");
  }
  const staged = state.staged[index];
  if (staged !== undefined) {
    // A resubmission of the same transaction changes nothing.
    return sameEntryOfTheReference(staged, tx)
      ? acceptedByTheReference(state, false)
      : refusedByTheReference(state, "already-staged");
  }
  // One key, one leaf: the staged entries are the delivered entries, so no
  // two of them may write the same key.
  const keyId = keyIdOf(hashing, tx.key);
  const owner = state.keyLeaf[keyId];
  if (owner !== undefined && owner !== index) {
    return refusedByTheReference(state, "duplicate-key");
  }
  if (
    !verifyPlanInclusion(
      hashing,
      tx,
      index,
      proof,
      state.dStar,
      state.leafCount,
    )
  ) {
    return refusedByTheReference(state, "proof-invalid");
  }
  return acceptedByTheReference(
    {
      ...state,
      staged: { ...state.staged, [index]: { ...tx } },
      keyLeaf: { ...state.keyLeaf, [keyId]: index },
    },
    true,
  );
}

/**
 * stageBatch: verifies the proof of a block of the plan against d* and
 * stages its leaves. At digest the block carries the body of each of its
 * entries, the escrow reads each body and hashes its bytes, and the entries
 * become what it holds; at packed digest it names its root only and the
 * escrow keeps one bit per leaf. A resubmission of a staged block changes
 * nothing.
 */
function referenceStageBatchEscrow(
  hashing: Hashing,
  state: EscrowState,
  cStar: string,
  dStar: string,
  batch: StagedPlanBatch,
): EscrowResult {
  if (state.phase === "COMMITTED") {
    return refusedByTheReference(state, "staging-after-commit");
  }
  if (state.phase !== "PREPARED") {
    return refusedByTheReference(state, "staging-before-prepared");
  }
  if (
    normalizeBytes32(cStar) !== state.cStar ||
    normalizeBytes32(dStar) !== state.dStar
  ) {
    return refusedByTheReference(state, "labels-mismatch");
  }
  // A block with one proof is the form of the digest and packed digest levels.
  if (state.migrationGranularity === "packed") {
    return refusedByTheReference(state, "stage-form-not-allowed");
  }
  const { firstIndex, blockSize, blockRoot, entries, proof } = batch;
  const atDigest = state.migrationGranularity === "digest";
  // A block is aligned and complete: at a multiple of its size, a power of
  // two of leaves, none beyond the plan.
  const aligned =
    Number.isInteger(firstIndex) &&
    Number.isInteger(blockSize) &&
    blockSize >= 1 &&
    (blockSize & (blockSize - 1)) === 0 &&
    firstIndex >= 0 &&
    firstIndex % blockSize === 0 &&
    firstIndex + blockSize <= state.leafCount;
  // At digest the block carries the body of each of its entries; at packed digest none.
  const arrays = atDigest ? entries.length === blockSize : entries.length === 0;
  if (!aligned || !arrays) {
    return refusedByTheReference(state, "invalid-batch");
  }
  // The leaf and the key of each entry are read from its body.
  const leaves: string[] = [];
  const keys: string[] = [];
  if (atDigest) {
    for (let offset = 0; offset < blockSize; offset += 1) {
      const body = readPlanBody(hashing, entries[offset]);
      if (body === undefined) {
        return refusedByTheReference(state, "invalid-entry");
      }
      leaves.push(body.leaf);
      keys.push(body.key);
    }
  }
  // The proof names the block among the nodes of its level.
  if (
    !verifyPlanBlock(
      hashing,
      blockRoot,
      firstIndex,
      blockSize,
      proof,
      state.dStar,
      state.leafCount,
    )
  ) {
    return refusedByTheReference(state, "proof-invalid");
  }
  // At digest the leaves must build the root the proof names.
  if (
    atDigest &&
    planBlockRoot(hashing, leaves) !== normalizeBytes32(blockRoot)
  ) {
    return refusedByTheReference(state, "proof-invalid");
  }
  const indices: number[] = [];
  for (let index = firstIndex; index < firstIndex + blockSize; index += 1) {
    indices.push(index);
  }
  const stagedInBlock = indices.filter((index) => isStaged(state, index));
  if (stagedInBlock.length === blockSize) {
    // The block is staged: a resubmission changes nothing when it repeats
    // what the escrow holds, which at packed digest its proof ensures.
    const repeats =
      !atDigest ||
      indices.every((index, offset) => {
        const held = state.staged[index];
        return (
          held !== undefined &&
          held.key === keys[offset] &&
          held.value === normalizeBytes32(leaves[offset])
        );
      });
    return repeats
      ? acceptedByTheReference(state, false)
      : refusedByTheReference(state, "already-staged");
  }
  if (stagedInBlock.length > 0) {
    // Part of the block is staged by another submission.
    return refusedByTheReference(state, "already-staged");
  }
  // One key, one leaf, at digest where the keys are known.
  const keyLeaf = { ...state.keyLeaf };
  if (atDigest) {
    for (let offset = 0; offset < blockSize; offset += 1) {
      const keyId = keyIdOf(hashing, keys[offset]);
      const owner = keyLeaf[keyId];
      const index = firstIndex + offset;
      if (owner !== undefined && owner !== index) {
        return refusedByTheReference(state, "duplicate-key");
      }
      keyLeaf[keyId] = index;
    }
  }
  if (atDigest) {
    const staged = { ...state.staged };
    for (let offset = 0; offset < blockSize; offset += 1) {
      staged[firstIndex + offset] = {
        layer: 0,
        key: keys[offset],
        value: normalizeBytes32(leaves[offset]),
      };
    }
    return acceptedByTheReference({ ...state, staged, keyLeaf }, true);
  }
  const stagedLeaves = { ...state.stagedLeaves };
  for (const index of indices) {
    stagedLeaves[index] = true;
  }
  return acceptedByTheReference({ ...state, stagedLeaves }, true);
}

/**
 * claim: at packed digest, after the commit, verifies the proof of one
 * entry against d* and writes the entry as final. A resubmission of the
 * same claim changes nothing.
 */
function referenceClaimEscrow(
  hashing: Hashing,
  state: EscrowState,
  cStar: string,
  dStar: string,
  index: number,
  tx: PlanTransaction,
  proof: readonly string[],
): EscrowResult {
  // The claim is the form of the packed digest level only.
  if (state.migrationGranularity !== "packed-digest") {
    return refusedByTheReference(state, "stage-form-not-allowed");
  }
  if (state.phase !== "COMMITTED") {
    return refusedByTheReference(state, "claim-before-commit");
  }
  if (
    normalizeBytes32(cStar) !== state.cStar ||
    normalizeBytes32(dStar) !== state.dStar
  ) {
    return refusedByTheReference(state, "labels-mismatch");
  }
  if (tx.key.length === 0) {
    return refusedByTheReference(state, "invalid-entry");
  }
  if (!Number.isInteger(index) || index < 0 || index >= state.leafCount) {
    return refusedByTheReference(state, "index-out-of-range");
  }
  const claimed = state.claimed[index];
  if (claimed !== undefined) {
    return sameEntryOfTheReference(claimed, tx)
      ? acceptedByTheReference(state, false)
      : refusedByTheReference(state, "already-claimed");
  }
  // One key, one leaf: the claimed entries are delivered entries.
  const keyId = keyIdOf(hashing, tx.key);
  const owner = state.keyLeaf[keyId];
  if (owner !== undefined && owner !== index) {
    return refusedByTheReference(state, "duplicate-key");
  }
  if (
    !verifyPlanInclusion(
      hashing,
      tx,
      index,
      proof,
      state.dStar,
      state.leafCount,
    )
  ) {
    return refusedByTheReference(state, "proof-invalid");
  }
  return acceptedByTheReference(
    {
      ...state,
      claimed: { ...state.claimed, [index]: { ...tx } },
      keyLeaf: { ...state.keyLeaf, [keyId]: index },
    },
    true,
  );
}
