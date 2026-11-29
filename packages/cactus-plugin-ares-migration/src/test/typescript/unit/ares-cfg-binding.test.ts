/*
 * (f) Configuration binding (Invariant 1): a member that signs the digest of
 * a DIFFERENT migration configuration (different escrow code digest) does
 * not contribute to the quorum, so the run is rejected - endorsements only
 * count when they bind the run's digest(cfg).
 */

import {
  AresConfig,
  AresMigrationRun,
  digestConfig,
  judgeBlame,
  judgeReport,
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

describe("Configuration binding (Invariant 1)", () => {
  test("(f) run with members endorsing a different escrow digest is rejected", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      // 3 members, f_m = 1: the paper's crash-only accountable path
      // (|M| = 2*f_m + 1 = 3, Q_e = f_m + 1 = 2).
      adversaryModel: "crash",
      maxFaults: 1,
    });
    // A different migration configuration: same committee, different
    // escrow code digest -> different digest(cfg).
    const divergentConfig: AresConfig = {
      ...config,
      escrowCodeDigest: "escrow-code-digest-OTHER",
    };
    expect(digestConfig(config)).not.toBe(digestConfig(divergentConfig));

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
      // M2 and M3 were (somehow) led to endorse the divergent config: their
      // signatures bind a DIFFERENT digest(cfg).
      configEndorsementDigests: {
        M2: digestConfig(divergentConfig),
        M3: digestConfig(divergentConfig),
      },
    });
    const outcome = await run.execute();
    expectAborted(outcome);

    expect(outcome.phase).toBe("agreement");
    expect(outcome.reason).toBe("insufficient valid config endorsements");
    // Only M1's endorsement binds this run's digest(cfg): below Q_e.
    expect(outcome.evidence.configEndorsements).toHaveLength(3);
    expect(outcome.evidence.commitRecord).toBeNull();
    expect(await fixture.target.activationCount()).toBe(0);

    // Their signatures verify over no digest the evidence holds: the abort
    // names them as the non-responders, and the judge records the invalid
    // endorsements against nobody, since anyone could have produced them
    // in their name.
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
    expect(judgeReport(outcome.evidence, fixture.pubKeyring).blame).toEqual([
      {
        memberId: "<unattributable>",
        violations: ["invalid-config-endorsement"],
      },
    ]);
  });

  test("a decision record bound to a foreign cfg digest never reaches quorum", async () => {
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
      visibility: { M2: { kind: "collection", name: "priv" } },
    });
    // Seed the conflict at the cut-off height: k1 differs between the
    // public state and the (mock) private collection; k2 is identical.
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "seed", k2: "shared" },
      "priv",
      { k1: "collection-v1", k2: "shared" },
    );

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
          chosenValue: "collection-v1",
          cfgDigest: digestConfig({ ...config, escrowCodeDigest: "other" }),
        },
      },
    });
    const outcome = await run.execute();
    expectAborted(outcome);

    // No correct member signs a record bound to a foreign configuration.
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("no-quorum-for-conflict");
    expect(outcome.evidence.failedDecisions).toHaveLength(1);
    expect(outcome.evidence.failedDecisions[0].endorsements).toHaveLength(0);
    expect(await fixture.target.activationCount()).toBe(0);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });
});
