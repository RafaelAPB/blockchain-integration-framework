/*
 * State keys named like members of Object.prototype: "constructor",
 * "__proto__", "toString", "hasOwnProperty". A ledger state is a set of
 * entries, and such a key is an entry like any other: the in-memory
 * ledgers, the readers, the escrow and the judge must neither drop it nor
 * read a member of Object.prototype in its place.
 */

import {
  AresMigrationRun,
  InMemoryTargetLedger,
  MemberPhase,
  buildPlanTree,
  buildPlanWithDigest,
  checkInvariants,
  judgeBlame,
  judgeVerifiesBundle,
  keccak256Hashing,
  readEscrowSnapshot,
  singleEntryBatchOf,
  validateSignedViewStructure,
} from "../../../main/typescript/index";
import { SimulatedKvLedgerCore } from "../../../main/typescript/ledgers/simulated/simulated-kv-core";

import {
  C_STAR,
  ESCROW_COMMITTEE,
  ESCROW_QUORUM,
  makeCommittee,
  makeConfig,
  seedPublicState,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

/** The scope of this suite: four names every plain object already answers for. */
const SCOPE: readonly string[] = [
  "constructor",
  "__proto__",
  "toString",
  "hasOwnProperty",
];

/** The value of a key of the scope. */
function valueOf(key: string): string {
  return `value of ${key}`;
}

/** The scope as a state object that holds every key (computed keys make own entries). */
function stateOfScope(): Record<string, string> {
  return Object.fromEntries(SCOPE.map((key) => [key, valueOf(key)]));
}

function configFor(scope: readonly string[], cutoffHeight = 1) {
  return makeConfig({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 3,
    scope,
    cutoffHeight,
  });
}

function expectCommitted(
  outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>,
): Extract<typeof outcome, { status: "committed" }> {
  if (outcome.status !== "committed") {
    throw new Error(
      `expected committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
  return outcome;
}

describe("Keys named like members of Object.prototype, absent from the source", () => {
  test("every correct reader publishes a well-formed, empty view: an absent key is not read off a prototype", async () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      scope: SCOPE,
    });
    seedPublicState(fixture.ledger, { unrelated: "entry" });
    const config = configFor(SCOPE);
    for (const member of fixture.members) {
      const view = await member.reader.extractView(config);
      expect(view.entries).toEqual([]);
      expect(validateSignedViewStructure(view).ok).toBe(true);
    }
    // The state answers for none of them.
    const state = fixture.ledger.publicStateAt(1);
    for (const key of SCOPE) {
      expect(Object.hasOwn(state, key)).toBe(false);
      expect(state[key]).toBeUndefined();
    }
  });

  test("the run aborts on the uncovered scope, naming the keys, and blames nobody", async () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      scope: SCOPE,
    });
    seedPublicState(fixture.ledger, { unrelated: "entry" });
    const run = new AresMigrationRun({
      config: configFor(SCOPE),
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
    });
    const outcome = await run.execute();
    if (outcome.status !== "aborted") {
      throw new Error(`expected aborted run, got ${outcome.status}`);
    }
    expect(outcome.reason).toBe("merge-abort:incomplete-coverage");
    expect(outcome.keys).toEqual([...SCOPE].sort());
    // A reader that holds no entry for a key published no entry: nobody
    // published a malformed view, nobody is blamed.
    expect(outcome.evidence.rejectedViews).toEqual([]);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });
});

describe("Keys named like members of Object.prototype, present in the source", () => {
  test("the state holds them as entries, with no prototype to answer in their place", () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      scope: SCOPE,
    });
    seedPublicState(fixture.ledger, stateOfScope());
    const state = fixture.ledger.publicStateAt(1);
    expect(Object.keys(state).sort()).toEqual([...SCOPE].sort());
    expect(Object.getPrototypeOf(state)).toBeNull();
    for (const key of SCOPE) {
      expect(state[key]).toBe(valueOf(key));
    }
    // A later block leaves them as they are.
    fixture.ledger.appendBlock({ later: "write" });
    const later = fixture.ledger.publicStateAt(2);
    expect(Object.keys(later).sort()).toEqual(["later", ...SCOPE].sort());
    expect(later["__proto__"]).toBe(valueOf("__proto__"));
    expect(later["constructor"]).toBe(valueOf("constructor"));
    expect(later["valueOf"]).toBeUndefined();
  });

  test("the views carry them, the plan writes them, and the target holds them all after the commit", async () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      scope: SCOPE,
    });
    seedPublicState(fixture.ledger, stateOfScope());
    const config = configFor(SCOPE);
    const views = await Promise.all(
      fixture.members.map((member) => member.reader.extractView(config)),
    );
    for (const view of views) {
      expect(view.entries.map((entry) => entry.key).sort()).toEqual(
        [...SCOPE].sort(),
      );
      expect(view.entries.map((entry) => entry.value)).toEqual(
        view.entries.map((entry) => valueOf(entry.key)),
      );
    }
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
    });
    const outcome = expectCommitted(await run.execute());
    // The plan has one transaction per key of the scope, in the order of
    // the consolidated view: nothing is dropped on the way.
    expect(outcome.consolidatedView.entries.map((entry) => entry.key)).toEqual(
      [...SCOPE].sort(),
    );
    expect(outcome.evidence.dStarDigest).toBe(
      buildPlanWithDigest(outcome.consolidatedView, config).tree.root.slice(2),
    );
    expect(await fixture.target.leafCount()).toBe(SCOPE.length);
    const finalState = await fixture.target.finalState();
    if (finalState === null) {
      throw new Error("expected the delivered state");
    }
    expect([...finalState.keys()].sort()).toEqual([...SCOPE].sort());
    for (const key of SCOPE) {
      expect(finalState.get(key)).toBe(valueOf(key));
    }
    // The delivered state the evidence carries holds them too.
    const delivered = outcome.evidence.finalTargetState;
    if (delivered === null) {
      throw new Error("expected the delivered state in the evidence");
    }
    expect(Object.keys(delivered).sort()).toEqual([...SCOPE].sort());
    expect(delivered["__proto__"]).toBe(valueOf("__proto__"));
    expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
      true,
    );
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
    checkInvariants({
      config,
      evidence: outcome.evidence,
      pubKeyring: fixture.pubKeyring,
      escrow: await readEscrowSnapshot(fixture.target),
      stateMachines: outcome.stateMachines,
    });
  });

  test("a conflict on such a key, in a private collection, is resolved by an endorsed decision and commits", async () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      scope: SCOPE,
      visibility: { M2: { kind: "collection", name: "priv" } },
    });
    // M2 reads the collection, where "__proto__" has another value.
    const privateState = stateOfScope();
    privateState["__proto__"] = "the private value";
    seedWithPrivateCollection(
      fixture.ledger,
      stateOfScope(),
      "priv",
      privateState,
    );
    const config = configFor(SCOPE);
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
    });
    const outcome = expectCommitted(await run.execute());
    expect(
      outcome.evidence.decisions.map((decision) => decision.record.conflictKey),
    ).toEqual(["__proto__"]);
    // The default proposal picks the first candidate in canonical order.
    const finalState = await fixture.target.finalState();
    expect(finalState?.get("__proto__")).toBe(
      outcome.consolidatedView.entries.find(
        (entry) => entry.key === "__proto__",
      )?.value,
    );
    expect(["value of __proto__", "the private value"]).toContain(
      finalState?.get("__proto__"),
    );
    expect(
      outcome.evidence.acceptedViews.every(
        (machine) => machine.entries.length === SCOPE.length,
      ),
    ).toBe(true);
    expect(
      outcome.stateMachines.every(
        (machine) => machine.phase === MemberPhase.Committed,
      ),
    ).toBe(true);
  });
});

describe("The escrow and the simulated ledgers hold such keys", () => {
  test("the escrow stages and delivers them; its delivered state has no prototype", async () => {
    const target = new InMemoryTargetLedger({
      ledgerId: "mock-target",
      committee: ESCROW_COMMITTEE,
      quorum: ESCROW_QUORUM,
    });
    const tree = buildPlanTree(
      keccak256Hashing,
      SCOPE.map((key) => ({ layer: 0, key, value: valueOf(key) })),
    );
    for (const memberId of ESCROW_COMMITTEE.slice(0, ESCROW_QUORUM)) {
      await target.prepare(
        memberId,
        C_STAR,
        tree.root,
        tree.leafCount,
        tree.depth,
      );
    }
    for (const transaction of tree.transactions) {
      await target.storeBatch(
        C_STAR,
        tree.root,
        singleEntryBatchOf(transaction),
      );
    }
    // Staging another transaction under a staged key is refused as usual.
    await expect(
      target.storeBatch(
        C_STAR,
        tree.root,
        singleEntryBatchOf({
          ...tree.transactions[0],
          value: "forged",
        }),
      ),
    ).rejects.toThrow(/already-staged|proof-invalid/);
    for (const memberId of ESCROW_COMMITTEE.slice(0, ESCROW_QUORUM)) {
      await target.approve(memberId, C_STAR, tree.root);
    }
    await target.commit({
      cStar: C_STAR,
      cStarEndorsements: [],
      dStar: tree.root,
      dStarEndorsements: [],
      finalCheckpoint: "0x" + "00".repeat(32),
    });
    const finalState = await target.finalState();
    if (finalState === null) {
      throw new Error("expected the delivered state");
    }
    expect([...finalState.keys()].sort()).toEqual([...SCOPE].sort());
    expect(finalState.get("constructor")).toBe(valueOf("constructor"));
    expect(finalState.get("__proto__")).toBe(valueOf("__proto__"));
    expect(Object.entries(Object.fromEntries(finalState)).sort()).toEqual(
      Object.entries(stateOfScope()).sort(),
    );
  });

  test("the simulated key-value core stores and reads them", async () => {
    const core = new SimulatedKvLedgerCore({
      ledgerId: "sim",
      kvInstanceNames: ["ns"],
    });
    await core.putBatch("ns", stateOfScope());
    const entries = core.instanceEntriesAt("ns", core.currentHeight);
    expect([...entries.keys()].sort()).toEqual([...SCOPE].sort());
    expect(entries.get("__proto__")).toBe(valueOf("__proto__"));
    expect(entries.get("constructor")).toBe(valueOf("constructor"));
    expect(entries.get("valueOf")).toBeUndefined();
  });
});
