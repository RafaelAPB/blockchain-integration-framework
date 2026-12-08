/*
 * (d) Conflict without quorum: the decision record for a seeded conflict
 * attracts fewer than Q_e endorsements, so the run aborts with evidence
 * instead of committing an arbitrarily resolved view (Invariant 3/4
 * fallback). Also covers a c* endorsement round that falls short of Q_e.
 *
 * Note: an abort is the correct, sound outcome - correct members withheld
 * their endorsements, so nobody is blamed (termination fallback, not a
 * violation).
 */

import {
  AresMigrationRun,
  MemberPhase,
  judgeBlame,
} from "../../../main/typescript/index";
import { checkInvariants } from "../../../main/typescript/index";

import {
  makeCommittee,
  makeConfig,
  seedPublicState,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

function expectAborted(
  outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>,
): asserts outcome is Extract<typeof outcome, { status: "aborted" }> {
  if (outcome.status !== "aborted") {
    throw new Error("expected aborted run");
  }
}

describe("Abort when a quorum does not form", () => {
  test("(d) conflict decision without Q_e endorsements aborts the run with evidence", async () => {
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

    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
      // Only M1 returns Sig_i(delta_kappa): no quorum forms.
      rounds: { decisionEndorsers: { k1: ["M1"] } },
    });
    const outcome = await run.execute();
    expectAborted(outcome);

    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("no-quorum-for-conflict");
    expect(outcome.keys).toEqual(["k1"]);

    // Evidence identifies the conflict and the single (insufficient) offer.
    expect(outcome.evidence.failedDecisions).toHaveLength(1);
    expect(outcome.evidence.decisions).toHaveLength(0);
    expect(outcome.evidence.failedDecisions[0].quorumMet).toBe(false);
    expect(outcome.evidence.failedDecisions[0].endorsements).toHaveLength(1);
    expect(outcome.evidence.commitRecord).toBeNull();

    // The target escrow was never prepared: staged state stays inert.
    expect(await fixture.target.isPrepared()).toBe(false);
    expect(await fixture.target.activationCount()).toBe(0);
    expect(await fixture.target.finalState()).toBeNull();

    // Correct members withheld legally: nobody is blamed.
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);

    // Every member returns to Idle after the abort (Figure fig:stages).
    for (const machine of outcome.stateMachines) {
      expect(machine.phase).toBe(MemberPhase.Idle);
      expect(
        machine.transitions.some(
          (transition) => transition.to === MemberPhase.Aborted,
        ),
      ).toBe(true);
    }
  });

  test("c* endorsement round without Q_e aborts after consolidation", async () => {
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
    });
    seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });

    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
      // Only M1 returns Sig_i(c*): no quorum forms.
      rounds: { cStarEndorsers: ["M1"] },
    });
    const outcome = await run.execute();
    expectAborted(outcome);

    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("insufficient valid endorsements of c*");
    // The abort names the members whose endorsement is missing.
    expect(outcome.members).toEqual(["M2", "M3"]);
    // Consolidation itself completed deterministically...
    expect(outcome.evidence.consolidatedView).not.toBeNull();
    expect(outcome.evidence.cStarDigest).not.toBeNull();
    // ...but without Q_e on c* the plan is never derived nor endorsed, and
    // the run never reaches the target.
    expect(outcome.evidence.dStarDigest).toBeNull();
    expect(outcome.evidence.commitRecord).toBeNull();
    expect(await fixture.target.isPrepared()).toBe(false);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });
});
