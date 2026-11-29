/*
 * The discipline of the migration escrow in the protocol core: arm, stage,
 * approve, commit, and every refusal. The plans are the differential
 * fixtures, so the Foundry suite and the chaincode tests run the same
 * scenarios against the same digests and proofs. Every violation name of
 * the module is reached by a literal assertion.
 */

import { readFileSync } from "fs";
import { resolve } from "path";

import {
  ESCROW_VIOLATIONS,
  EscrowResult,
  EscrowState,
  EscrowViolationName,
  approveEscrow,
  armEscrow,
  armTupleId,
  armsOf,
  commitEscrow,
  createEscrow,
  deliveredState,
  escrowFullyStaged,
  isStaged,
  stageEscrow,
  stagedGet,
  stagedInDeliveryOrder,
} from "../../../main/typescript/escrow-rules";
import { keccak256Hashing } from "../../../main/typescript/hashing";
import {
  PlanTransaction,
  buildPlanTree,
  planDepth,
} from "../../../main/typescript/plan-digest";
import {
  FixtureCase,
  FixtureTransaction,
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

/** `count` members arm the escrow with the plan's tuple. */
function armBy(
  plan: FixtureCase,
  state: EscrowState,
  count = fixture.quorum,
): EscrowState {
  for (const member of membersUpTo(count)) {
    state = ok(
      armEscrow(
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

/** The escrow, armed with the plan's tuple by the quorum. */
function armed(plan: FixtureCase): EscrowState {
  return armBy(plan, committee());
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

/** A fixture-shaped plan for transactions, with the tree the core builds. */
function planOf(transactions: readonly PlanTransaction[]): FixtureCase {
  const tree = buildPlanTree(hashing, transactions);
  return {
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
    blob: "0x",
  };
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
      let state = armed(plan);
      expect(escrowFullyStaged(state)).toBe(false);
      state = stageAllReverse(plan, state);
      expect(escrowFullyStaged(state)).toBe(true);
      expect(Object.keys(state.staged)).toHaveLength(plan.leafCount);
      expect(state.commit).toBeUndefined();

      state = approveAll(plan, state);
      expect(state.approvals).toEqual(membersUpTo(fixture.quorum));
      expect(state.phase).toBe("ARMED");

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
        commitEscrow(approveAll(plan, stageAllReverse(plan, armed(plan)))),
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

  test("one member cannot arm: the quorum of distinct members arms the first tuple that reaches it", () => {
    const plan = caseNamed("four-transactions-two-layers");
    const [m1, m2, m3] = fixture.members;
    if (m1 === undefined || m2 === undefined || m3 === undefined) {
      throw new Error("fixture: three members expected");
    }
    const tuple = [plan.cStar, plan.dStar, plan.leafCount, plan.depth] as const;
    let state = ok(armEscrow(hashing, committee(), ...tuple, m1));
    // One arm: the escrow stays open, and nothing can be staged.
    expect(state.phase).toBe("OPEN");
    expect(state.cStar).toBe("");
    expect(armsOf(hashing, state, plan)).toEqual([m1]);
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    refuse(stage(state, plan, tx), "staging-before-armed");
    // The same member cannot arm the same tuple twice.
    refuse(armEscrow(hashing, state, ...tuple, m1), "already-armed");
    // A member outside the committee cannot arm at all.
    refuse(armEscrow(hashing, state, ...tuple, "Outsider"), "not-a-member");
    // The quorum arms.
    state = ok(armEscrow(hashing, state, ...tuple, m2));
    expect(state).toMatchObject({
      phase: "ARMED",
      cStar: plan.cStar,
      dStar: plan.dStar,
      leafCount: plan.leafCount,
      depth: plan.depth,
    });
    expect(armsOf(hashing, state, plan)).toEqual([m1, m2]);
    // A member that arms since is recorded, and changes nothing.
    state = ok(armEscrow(hashing, state, ...tuple, m3));
    expect(state.phase).toBe("ARMED");
    expect(armsOf(hashing, state, plan)).toEqual([m1, m2, m3]);
  });

  test("an arm of another tuple counts for nothing, and no second tuple re-arms the escrow", () => {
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
      armEscrow(
        hashing,
        state,
        foreign.cStar,
        foreign.dStar,
        foreign.leafCount,
        foreign.depth,
        m1,
      ),
    );
    // The other tuple has one arm: the escrow stays open, whoever arms the plan's.
    state = ok(
      armEscrow(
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
    expect(armsOf(hashing, state, foreign)).toEqual([m1]);
    expect(armsOf(hashing, state, plan)).toEqual([m2]);
    // M1 arms the plan as well: the quorum is reached, on the plan's tuple.
    state = ok(
      armEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        m1,
      ),
    );
    expect(state.phase).toBe("ARMED");
    expect(state.dStar).toBe(plan.dStar);
    // M1 and M3 then arm the other tuple: it reaches the quorum too, and the
    // escrow stays armed with the plan.
    state = ok(
      armEscrow(
        hashing,
        state,
        foreign.cStar,
        foreign.dStar,
        foreign.leafCount,
        foreign.depth,
        m3,
      ),
    );
    expect(state.phase).toBe("ARMED");
    expect(state.dStar).toBe(plan.dStar);
    expect(armsOf(hashing, state, foreign)).toEqual([m1, m3]);
    refuse(
      stageEscrow(hashing, state, plan.cStar, OTHER, tx.index, tx, tx.proof),
      "labels-mismatch",
    );
  });

  test("an arm needs bytes32 labels, at least one transaction and the depth of a tree of that many leaves", () => {
    const plan = caseNamed("five-transactions");
    const state = committee();
    const arm = (
      cStar: string,
      dStar: string,
      leafCount: number,
      depth: number,
    ): EscrowResult =>
      armEscrow(hashing, state, cStar, dStar, leafCount, depth, "M1");
    refuse(arm(plan.cStar, plan.dStar, 0, 0), "invalid-arm");
    refuse(arm(plan.cStar, plan.dStar, -1, 0), "invalid-arm");
    refuse(arm(plan.cStar, plan.dStar, 2.5, 1), "invalid-arm");
    refuse(
      arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth + 1),
      "invalid-arm",
    );
    refuse(
      arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth - 1),
      "invalid-arm",
    );
    refuse(
      arm("not a digest", plan.dStar, plan.leafCount, plan.depth),
      "invalid-arm",
    );
    refuse(
      arm(plan.cStar, `0x${"ab".repeat(31)}`, plan.leafCount, plan.depth),
      "invalid-arm",
    );
    // Larger than a word of 64 bits holds.
    refuse(arm(plan.cStar, plan.dStar, 2 ** 70, 70), "invalid-arm");
    expect(state.phase).toBe("OPEN");
    expect(state.arms).toEqual({});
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
    expect(armTupleId(hashing, tuple)).toBe(expected);
    // Every field tells tuples apart.
    expect(armTupleId(hashing, { ...tuple, cStar: OTHER })).not.toBe(expected);
    expect(armTupleId(hashing, { ...tuple, dStar: OTHER })).not.toBe(expected);
    expect(
      armTupleId(hashing, { ...tuple, leafCount: tuple.leafCount + 1 }),
    ).not.toBe(expected);
    expect(armTupleId(hashing, { ...tuple, depth: tuple.depth + 1 })).not.toBe(
      expected,
    );
  });

  test("a commit needs the quorum of distinct approvals", () => {
    for (const plan of fixture.cases) {
      for (let approved = 0; approved < fixture.quorum; approved += 1) {
        refuse(
          commitEscrow(
            approveAll(plan, stageAllReverse(plan, armed(plan)), approved),
          ),
          "commit-without-quorum",
        );
      }
      expect(
        commitEscrow(approveAll(plan, stageAllReverse(plan, armed(plan)))).ok,
      ).toBe(true);
    }
  });

  test("a commit needs every transaction of the plan", () => {
    for (const plan of fixture.cases) {
      let state = armed(plan);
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
      expect(state.phase).toBe("ARMED");
      expect(state.commit).toBeUndefined();
    }
  });

  test("the armed labels are checked when staging and approving", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = armed(plan);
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
      const state = armed(plan);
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
    const state = armed(plan);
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
    const state = armed(plan);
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
    let state = armed(plan);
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
    let state = armed(plan);
    state = ok(stage(state, plan, first));
    refuse(stage(state, plan, second), "duplicate-key");
    expect(isStaged(state, second.index)).toBe(false);
    expect(stagedGet(hashing, state, first.key)).toBe(first.value);
    // In the other order the other leaf is the one refused: the key belongs
    // to the leaf that staged it first.
    let reversed = armed(plan);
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
    const state = ok(stage(armed(plan), plan, first));
    // A forged entry under the key of the staged leaf: not the plan's.
    refuse(stage(state, plan, second, first.key, "forged"), "duplicate-key");
    // The staged leaf itself may be resubmitted under its own key.
    expect(ok(stage(state, plan, first), false)).toBe(state);
  });

  test("a member approves once, and only members approve", () => {
    const plan = caseNamed("one-transaction");
    let state = armed(plan);
    state = ok(approveEscrow(state, plan.cStar, plan.dStar, "M1"));
    refuse(
      approveEscrow(state, plan.cStar, plan.dStar, "M1"),
      "already-approved",
    );
    refuse(approveEscrow(state, plan.cStar, plan.dStar, "w1"), "not-a-member");
    refuse(approveEscrow(state, plan.cStar, plan.dStar, ""), "not-a-member");
    expect(state.approvals).toEqual(["M1"]);
  });

  test("nothing is staged, approved or committed before the escrow is armed", () => {
    const plan = caseNamed("one-transaction");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = committee();
    refuse(stage(state, plan, tx), "staging-before-armed");
    refuse(
      approveEscrow(state, plan.cStar, plan.dStar, "M1"),
      "staging-before-armed",
    );
    refuse(commitEscrow(state), "commit-before-armed");
  });

  test("nothing is accepted after the commit", () => {
    const plan = caseNamed("three-transactions-one-layer");
    const tx = plan.transactions[0];
    if (tx === undefined) {
      throw new Error("fixture: a plan has transactions");
    }
    const state = ok(
      commitEscrow(approveAll(plan, stageAllReverse(plan, armed(plan)))),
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
      armEscrow(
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
    const state = approveAll(plan, stageAllReverse(plan, armed(plan)));
    const refusedCalls = [
      approveEscrow(state, plan.cStar, plan.dStar, "M1"),
      armEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        "M1",
      ),
      armEscrow(hashing, state, plan.cStar, plan.dStar, 0, 0, "M3"),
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

  test("a quorum of one arms and commits on one member; the whole committee may approve", () => {
    const plan = caseNamed("one-transaction");
    const created = createEscrow(fixture.members, 1);
    if (typeof created === "string") {
      throw new Error(`invalid committee: ${created}`);
    }
    let state = created;
    state = ok(
      armEscrow(
        hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        "M1",
      ),
    );
    expect(state.phase).toBe("ARMED");
    state = stageAllReverse(plan, state);
    state = ok(
      commitEscrow(ok(approveEscrow(state, plan.cStar, plan.dStar, "M1"))),
    );
    expect(state.commit?.approvers).toEqual(["M1"]);
    const all = approveAll(
      plan,
      stageAllReverse(plan, armed(plan)),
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
