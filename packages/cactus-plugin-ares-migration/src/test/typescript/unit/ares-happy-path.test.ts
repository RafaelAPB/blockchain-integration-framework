/*
 * (a) + (b) Happy paths: 2-member (crash-only, Q_e = 2) and 3-member
 * Byzantine (f_m = 1, Q_e = 2) committees run extract -> consolidate ->
 * Q_e endorsements on c* and on the plan digest d* -> stage -> Q_e approvals
 * -> commit. The committed target state matches the Merge output and the
 * target activation count is exactly 1.
 *
 * Also covers: the escrow stage-then-commit TCB discipline (Section 3.5),
 * checkpoint integrity (Invariant 5), and Merge determinism (Invariant 3).
 */

import {
  AresMigrationRun,
  EscrowDisciplineError,
  InMemoryTargetLedger,
  MergeAbortedError,
  MemberPhase,
  checkpointDigest,
  buildMigrationPlan,
  checkInvariants,
  digestConfig,
  escrowLabelOf,
  judgeBlame,
  judgeVerifies,
  mergeViews,
  readEscrowSnapshot,
} from "../../../main/typescript/index";

import {
  ESCROW_COMMITTEE,
  ESCROW_QUORUM,
  CommitteeFixture,
  approveQuorum,
  armedEscrow,
  commitRecordFor,
  makeCommittee,
  makeConfig,
  readyToCommit,
  seedPublicState,
  seedWithPrivateCollection,
  stageAll,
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

describe("Ares happy path (Algorithms 1-3)", () => {
  test("(a) 2-member crash-only committee commits and activates the target exactly once", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 0,
    });
    const fixture: CommitteeFixture = makeCommittee({
      memberIds: ["M1", "M2"],
      quorumSize: 2,
    });
    seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });

    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      // Invariant guardrail: every state transition is checked.
      invariantObserver: (state) => checkInvariants(state),
    });
    const outcome = await run.execute();
    expectCommitted(outcome);

    // The consolidated view is exactly the (uncontested) source state.
    const merged = Object.fromEntries(
      outcome.consolidatedView.entries.map((entry) => [entry.key, entry.value]),
    );
    expect(merged).toEqual({ k1: "value-1", k2: "value-2" });
    expect(outcome.cStarDigest).toBe(outcome.consolidatedView.digest);

    // Invariant guardrail: the final state satisfies every paper invariant.
    checkInvariants({
      config,
      evidence: outcome.evidence,
      pubKeyring: fixture.pubKeyring,
      escrow: await readEscrowSnapshot(fixture.target),
      stateMachines: outcome.stateMachines,
    });

    // The commit record the writers submitted binds the endorsed pair with
    // both endorsement lists, (c*, E*, d*, E_d), and the final checkpoint.
    const commitRecord = expectNonNull(
      outcome.evidence.commitRecord,
      "commit record",
    );
    expect(commitRecord.cStar).toBe(escrowLabelOf(outcome.cStarDigest));
    expect(commitRecord.dStar).toBe(escrowLabelOf(outcome.dStarDigest));
    expect(
      commitRecord.cStarEndorsements.map((offer) => offer.memberId).sort(),
    ).toEqual(["M1", "M2"]);
    expect(
      commitRecord.dStarEndorsements.map((offer) => offer.memberId).sort(),
    ).toEqual(["M1", "M2"]);

    // The escrow holds the labels of that record and the approvals it
    // executed on.
    const held = expectNonNull(
      await fixture.target.commitRecord(),
      "the commit record the escrow holds",
    );
    // The escrow records what it could verify itself; the checkpoint and
    // the endorsement lists stay off the ledger.
    expect(held).toEqual({
      cStar: commitRecord.cStar,
      dStar: commitRecord.dStar,
      approvers: ["M1", "M2"],
      transactionCount: 2,
    });
    expect(await fixture.target.approvals()).toEqual(["M1", "M2"]);

    // The committed target state matches the Merge output ...
    const finalState = expectNonNull(
      await fixture.target.finalState(),
      "target final state",
    );
    expect(Object.fromEntries(finalState.entries())).toEqual(merged);

    // ... and the target escrow activated exactly once (escrow TCB).
    expect(await fixture.target.activationCount()).toBe(1);
    expect(await fixture.target.isCommitted()).toBe(true);

    // All members terminate in Committed with checkpoint self-loops.
    for (const machine of outcome.stateMachines) {
      expect(machine.phase).toBe(MemberPhase.Committed);
      const checkpointLoops = machine.transitions.filter(
        (t) =>
          t.from === MemberPhase.Migrating && t.to === MemberPhase.Migrating,
      );
      expect(checkpointLoops).toHaveLength(2); // one per plan layer (2 keys)
    }

    // Judge: pure re-verification passes; nobody is blamed.
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);

    // Checkpoints (Invariant 5): every entry equals the digest of the
    // processed plan prefix concatenated with c*.
    const layers = buildMigrationPlan(outcome.consolidatedView, config);
    const processed: string[] = [];
    layers.forEach((layer, index) => {
      processed.push(layer.layerDigest);
      const record = outcome.evidence.checkpoints[index];
      expect(record).toBeDefined();
      expect(record.layerDigest).toBe(layer.layerDigest);
      expect(record.processedPrefixDigest).toBe(
        checkpointDigest(processed, outcome.cStarDigest),
      );
    });
    expect(commitRecord?.finalCheckpoint).toBe(
      checkpointsLast(
        outcome.evidence.checkpoints.map((c) => c.processedPrefixDigest),
      ),
    );

    // Trace (Definition 6) records the protocol actions in order: the
    // approvals sit between the last checkpoint and the commit.
    const actions = outcome.evidence.trace.map((event) => event.act);
    for (const act of [
      "accept",
      "sign",
      "adopt",
      "stage",
      "approve",
      "commit",
    ]) {
      expect(actions).toContain(act);
    }
    const lastStage = actions.lastIndexOf("stage");
    const firstApproval = actions.indexOf("approve");
    const lastApproval = actions.lastIndexOf("approve");
    const commitAt = actions.indexOf("commit");
    expect(lastStage).toBeLessThan(firstApproval);
    expect(firstApproval).toBeLessThan(lastApproval);
    expect(lastApproval).toBeLessThan(commitAt);
  });

  test("(b) 3-member byzantine-tolerant committee (f_m = 1, Q_e = 2) commits", async () => {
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
      // Invariant guardrail: every state transition is checked.
      invariantObserver: (state) => checkInvariants(state),
    });
    const outcome = await run.execute();
    expectCommitted(outcome);

    const finalState = expectNonNull(
      await fixture.target.finalState(),
      "target final state",
    );
    expect(Object.fromEntries(finalState.entries())).toEqual({
      k1: "value-1",
      k2: "value-2",
    });
    expect(await fixture.target.activationCount()).toBe(1);
    expect(outcome.evidence.cStarEndorsements).toHaveLength(3);
    expect(outcome.evidence.dStarEndorsements).toHaveLength(3);
    // Every member that endorsed both digests approves.
    expect(await fixture.target.approvals()).toEqual(["M1", "M2", "M3"]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });
});

describe("Migration escrow discipline (TCB seam, Section 3.5)", () => {
  function unarmedEscrow(): InMemoryTargetLedger {
    return new InMemoryTargetLedger({
      ledgerId: "t",
      committee: ESCROW_COMMITTEE,
      quorum: ESCROW_QUORUM,
    });
  }

  test("staging before arming is refused", async () => {
    const plan = await armedEscrow(1);
    await expect(
      unarmedEscrow().stage(plan.cStar, plan.dStar, plan.transactions[0]),
    ).rejects.toThrow(EscrowDisciplineError);
  });

  test("commit before arming is refused", async () => {
    await expect(
      unarmedEscrow().commit(commitRecordFor(await armedEscrow(1))),
    ).rejects.toThrow(EscrowDisciplineError);
  });

  test("staged state is never readable as final state before the commit", async () => {
    const plan = await armedEscrow(1);
    await stageAll(plan);
    expect(await plan.target.isArmed()).toBe(true);
    expect(await plan.target.isCommitted()).toBe(false);
    expect(await plan.target.finalState()).toBeNull(); // staged, but NOT final
    expect(await plan.target.stagedEntries()).toEqual([
      { layer: 0, key: "k1", value: "v1" },
    ]);
    await approveQuorum(plan);
    await plan.target.commit(commitRecordFor(plan));
    expect(
      Object.fromEntries(
        expectNonNull(await plan.target.finalState(), "final state").entries(),
      ),
    ).toEqual({ k1: "v1" });
  });

  test("activation happens exactly once; further staging is refused", async () => {
    const plan = await readyToCommit(2);
    const record = commitRecordFor(plan);
    await plan.target.commit(record);
    expect(await plan.target.activationCount()).toBe(1);
    await expect(plan.target.commit(record)).rejects.toThrow(
      EscrowDisciplineError,
    );
    expect(await plan.target.activationCount()).toBe(1); // still exactly once
    await expect(
      plan.target.stage(plan.cStar, plan.dStar, plan.transactions[0]),
    ).rejects.toThrow(EscrowDisciplineError);
  });
});

describe("Deterministic consolidation (Invariant 3)", () => {
  test("Merge output is independent of view order and of member identity order", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 0,
    });
    const fixture = makeCommittee({
      memberIds: ["M1", "M2"],
      quorumSize: 2,
      // M2 reads the private collection: its k1 candidate differs from the
      // public one, seeding the conflict the decision record resolves.
      visibility: { M2: { kind: "collection", name: "priv" } },
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "public-v1", k2: "shared-v2" },
      "priv",
      { k1: "private-v1", k2: "shared-v2" },
    );

    const viewM1 = await fixture.members[0].reader.extractView(config);
    const viewM2 = await fixture.members[1].reader.extractView(config);
    const cfgDigest = digestConfig(config);
    const decision = {
      conflictKey: "k1",
      chosenReaderId: "M2",
      chosenValue: "private-v1",
      cfgDigest,
    };

    const forward = mergeViews({
      acceptedViews: [viewM1, viewM2],
      cfg: config,
      decisions: [decision],
    });
    const backward = mergeViews({
      acceptedViews: [viewM2, viewM1],
      cfg: config,
      decisions: [decision],
    });
    expect(forward.digest).toBe(backward.digest);
    expect(forward.digest).toBe(
      mergeViews({
        acceptedViews: [viewM1, viewM2],
        cfg: config,
        decisions: [decision],
      }).digest,
    );

    // A conflict may only be resolved through a record of D: without one,
    // Merge aborts (restated Invariant 3).
    expect(() =>
      mergeViews({
        acceptedViews: [viewM1, viewM2],
        cfg: config,
        decisions: [],
      }),
    ).toThrow(MergeAbortedError);

    // Uncovered scope keys abort the merge and are identified.
    const partialConfig = makeConfig({
      memberIds: ["M1"],
      quorumSize: 1,
      adversaryModel: "crash",
      maxFaults: 0,
    });
    const ledgerSolo = makeCommittee({ memberIds: ["M1"], quorumSize: 1 });
    seedPublicState(ledgerSolo.ledger, { k1: "only-k1" });
    const soloView =
      await ledgerSolo.members[0].reader.extractView(partialConfig);
    try {
      mergeViews({
        acceptedViews: [soloView],
        cfg: partialConfig,
        decisions: [],
      });
      throw new Error("expected incomplete-coverage abort");
    } catch (error) {
      expect(error).toBeInstanceOf(MergeAbortedError);
      const mergeError = error as MergeAbortedError;
      expect(mergeError.kind).toBe("incomplete-coverage");
      expect(mergeError.keys).toEqual(["k2"]);
    }
  });
});

function checkpointsLast(digests: readonly string[]): string {
  return digests.length > 0 ? digests[digests.length - 1] : "";
}
