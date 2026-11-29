/*
 * (c) Seeded conflict: two members' readers submit different values for the
 * same key (public state vs. a mock private data collection). The
 * quorum-endorsed decision record delta_kappa resolves the conflict and the
 * Merge follows the endorsed decision (Invariants 3 + 4).
 */

import {
  AresMigrationRun,
  ConsolidatedView,
  decisionRecordDigest,
  digestConfig,
  judgeBlame,
  judgeVerifies,
} from "../../../main/typescript/index";
import { checkInvariants } from "../../../main/typescript/index";

import {
  makeCommittee,
  makeConfig,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

function expectCommitted(
  outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>,
): asserts outcome is Extract<typeof outcome, { status: "committed" }> {
  if (outcome.status !== "committed") {
    throw new Error(
      `expected committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
}

function expectNonNull<T>(value: T | null, label: string): T {
  if (value === null) {
    throw new Error(`${label} unexpectedly null`);
  }
  return value;
}

describe("Conflict resolution through endorsed decision records", () => {
  test("(c) quorum-endorsed delta_kappa decides the merged value of a contested key", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      // 3 members, f_m = 1: the paper's crash-only accountable path
      // (|M| = 2*f_m + 1 = 3, Q_e = f_m + 1 = 2).
      adversaryModel: "crash",
      maxFaults: 1,
    });
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      // M2 reads through a (mock) private data collection: it reports a
      // different value for k1 than the public-state readers do.
      visibility: {
        M2: { kind: "collection", name: "priv" },
      },
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "public-v1", k2: "shared-v2" },
      "priv",
      { k1: "private-v1", k2: "shared-v2" },
    );

    // The quorum endorses the decision to take M2's (collection) candidate.
    const cfgDigest = digestConfig(config);
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
      decisionProposals: {
        k1: {
          conflictKey: "k1",
          chosenReaderId: "M2",
          chosenValue: "private-v1",
          cfgDigest,
        },
      },
    });
    const outcome = await run.execute();
    expectCommitted(outcome);

    // Merge followed the endorsed decision for the contested key.
    const viewStar: ConsolidatedView = outcome.consolidatedView;
    const merged = Object.fromEntries(
      viewStar.entries.map((entry) => [entry.key, entry.value]),
    );
    expect(merged).toEqual({
      k1: "private-v1", // decided by the endorsed delta_kappa ...
      k2: "shared-v2", // ... uncontested keys come from accepted views
    });

    // The decision record is part of D with a Q_e-sized endorsement set.
    expect(outcome.evidence.decisions).toHaveLength(1);
    const decision = outcome.evidence.decisions[0];
    expect(decision.quorumMet).toBe(true);
    expect(decision.record.conflictKey).toBe("k1");
    expect(decision.record.chosenValue).toBe("private-v1");
    expect(decision.record.cfgDigest).toBe(cfgDigest);
    const distinctEndorsers = new Set(
      decision.endorsements.map((endorsement) => endorsement.memberId),
    );
    expect(distinctEndorsers.size).toBeGreaterThanOrEqual(
      config.endorsementQuorumSize,
    );
    // Endorsement binding (Invariant 4): signatures bind the record digest.
    expect(decisionRecordDigest(decision.record)).toBeDefined();

    // The target received exactly the endorsed consolidated view, once.
    const finalState = expectNonNull(
      await fixture.target.finalState(),
      "target final state",
    );
    expect(Object.fromEntries(finalState.entries())).toEqual(merged);
    expect(await fixture.target.activationCount()).toBe(1);

    // Both views were accepted (both state roots are ledger-committed);
    // the conflict was detected and resolved, nobody misbehaved.
    expect(outcome.evidence.acceptedViews).toHaveLength(3);
    expect(outcome.evidence.rejectedViews).toHaveLength(0);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);

    // The judge's independent recomputation reproduces exactly this c*.
    expect(outcome.evidence.cStarDigest).toBe(outcome.cStarDigest);
  });
});
