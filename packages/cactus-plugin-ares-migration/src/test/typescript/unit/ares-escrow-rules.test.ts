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
  EscrowViolationName,
  GRANULARITY_CODES,
  StagedPlanBatch,
  approveEscrow,
  claimEscrow,
  claimedCountOf,
  cloneEscrowState,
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
  singleEntryBatch,
  storeBatchEscrow,
  stagedCountOf,
  stagedGet,
  stagedInDeliveryOrder,
} from "../../../main/typescript/migration/escrow-rules";
import { keccak256Hashing } from "../../../main/typescript/cryptography/hashing";
import {
  PlanTransaction,
  buildPlanTree,
  planBlock,
  planBlockRoot,
  planBlockSize,
  planBodyHex,
  planDepth,
  readPlanBody,
  verifyPlanBlock,
} from "../../../main/typescript/migration/plan-digest";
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
      granularity !== "packed-digest"
        ? bodiesOf(transactionsOf(plan, block))
        : [],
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
  return storeBatchEscrow(hashing, state, plan.cStar, plan.dStar, batch);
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

/** Stages one transaction of a fixture plan as a 1-entry block. */
function stage(
  state: EscrowState,
  plan: FixtureCase,
  tx: FixtureTransaction,
  key = tx.key,
  value = tx.value,
): EscrowResult {
  return storeBatchEscrow(
    hashing,
    state,
    plan.cStar,
    plan.dStar,
    singleEntryBatch(
      hashing,
      { layer: tx.layer, key, value },
      tx.index,
      tx.proof,
      state.migrationGranularity,
    ),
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
      storeBatchEscrow(
        hashing,
        state,
        plan.cStar,
        OTHER,
        singleEntryBatch(hashing, tx, tx.index, tx.proof, "packed"),
      ),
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
      storeBatchEscrow(
        hashing,
        state,
        OTHER,
        plan.dStar,
        singleEntryBatch(hashing, tx, tx.index, tx.proof, "packed"),
      ),
      "labels-mismatch",
    );
    refuse(
      storeBatchEscrow(
        hashing,
        state,
        plan.cStar,
        OTHER,
        singleEntryBatch(hashing, tx, tx.index, tx.proof, "packed"),
      ),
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
        storeBatchEscrow(
          hashing,
          state,
          plan.cStar,
          plan.dStar,
          singleEntryBatch(hashing, tx, elsewhere, tx.proof, "packed"),
        ),
        "proof-invalid",
      );
      refuse(
        storeBatchEscrow(
          hashing,
          state,
          plan.cStar,
          plan.dStar,
          singleEntryBatch(hashing, tx, tx.index, tx.proof.slice(1), "packed"),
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
      storeBatchEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        singleEntryBatch(hashing, tx, plan.leafCount, tx.proof, "packed"),
      ),
      "invalid-batch",
    );
    refuse(
      storeBatchEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        singleEntryBatch(hashing, tx, -1, tx.proof, "packed"),
      ),
      "invalid-batch",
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
    refuse(stage(state, plan, tx, tx.key, "another value"), "proof-invalid");
    // Defense-in-depth: if staged[index] holds another value, storeBatchEscrow refuses with already-staged.
    const corrupted = cloneEscrowState(state);
    (corrupted.staged as Record<number, EscrowEntry>)[tx.index] = {
      layer: tx.layer,
      key: tx.key,
      value: "corrupted-in-memory",
    };
    refuse(stage(corrupted, plan, tx), "already-staged");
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

  test("a forged entry under the key of a staged leaf is refused by proof verification", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const [first, second] = plan.transactions;
    if (first === undefined || second === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = ok(stage(prepared(plan), plan, first));
    refuse(stage(state, plan, second, first.key, "forged"), "proof-invalid");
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
    expect(createEscrow(fixture.members, fixture.quorum, "packed", 0)).toBe(
      "invalid-global-timeout",
    );
    expect(createEscrow(fixture.members, fixture.quorum, "packed", 5, 5)).toBe(
      "invalid-global-timeout",
    );
    seenViolations.add("invalid-global-timeout");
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
    refuse(claim(state, plan, tx), "already-claimed");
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
    refuse(claim(packed, plan, tx), "claim-not-allowed");
    const digest = ok(
      commitEscrow(
        approveAll(
          plan,
          stageAllBatches(plan, preparedAt(plan, "digest"), "digest"),
        ),
      ),
    );
    refuse(claim(digest, plan, tx), "claim-not-allowed");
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
    const completed = stageBatch(state, plan, {
      firstIndex: 0,
      blockSize: 8,
      blockRoot: wide.blockRoot,
      entries: bodiesOf(tree.transactions),
      proof: wide.proof,
    });
    expect(completed).toMatchObject({ ok: true, changed: true });
    expect(stagedCountOf(state)).toBe(8);
    // Resubmitting the now wholly staged block is a clean no-op.
    expect(
      stageBatch(state, plan, {
        firstIndex: 0,
        blockSize: 8,
        blockRoot: wide.blockRoot,
        entries: bodiesOf(tree.transactions),
        proof: wide.proof,
      }),
    ).toMatchObject({ ok: true, changed: false });
    // Commit at or below globalTimeoutHeight succeeds; past globalTimeoutHeight is refused.
    let timeoutState = createEscrow(
      fixture.members,
      fixture.quorum,
      "packed-digest",
      100,
    );
    if (typeof timeoutState === "string") {
      throw new Error(timeoutState);
    }
    for (const member of fixture.members.slice(0, fixture.quorum)) {
      timeoutState = ok(
        prepareEscrow(
          hashing,
          timeoutState,
          plan.cStar,
          plan.dStar,
          plan.leafCount,
          plan.depth,
          member,
        ),
      );
    }
    timeoutState = ok(
      stageBatch(timeoutState, plan, {
        firstIndex: 0,
        blockSize: 8,
        blockRoot: wide.blockRoot,
        entries: [],
        proof: wide.proof,
      }),
    );
    for (const member of fixture.members.slice(0, fixture.quorum)) {
      timeoutState = ok(
        approveEscrow(timeoutState, plan.cStar, plan.dStar, member),
      );
    }
    refuse(commitEscrow(timeoutState, 101), "commit-after-global-timeout");
    const committedOnTime = ok(commitEscrow(timeoutState, 100));
    expect(committedOnTime.commit?.commitHeight).toBe(100);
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
      storeBatchEscrow(hashing, open, OTHER, plan.dStar, batch),
      "labels-mismatch",
    );
    refuse(
      storeBatchEscrow(hashing, open, plan.cStar, OTHER, batch),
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
      storeBatchEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        singleEntryBatch(hashing, tx, tx.index, tx.proof, "packed"),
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
      storeBatchEscrow(
        hashing,
        state,
        OTHER,
        plan.dStar,
        singleEntryBatch(
          hashing,
          { layer: 0, key: "k", value: "v" },
          0,
          [],
          "packed",
        ),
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
