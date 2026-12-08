/*
 * (a) + (b) Happy paths: 2-member (crash-only, Q_e = 2) and 3-member
 * Byzantine (f_m = 1, Q_e = 2) committees run extract -> consolidate ->
 * Q_e endorsements on c* and on the plan digest d* -> stage -> Q_e approvals
 * -> commit. The committed target state matches the Merge output and the
 * target activation count is exactly 1.
 *
 * Also covers: the escrow stage-then-commit TCB discipline (Section 3.5),
 * the chain of the checkpoints and what it costs (Invariant 5), and Merge
 * determinism (Invariant 3).
 */

import {
  AresMigrationRun,
  EscrowDisciplineError,
  InMemoryTargetLedger,
  MergeAbortedError,
  MemberPhase,
  buildMigrationPlan,
  checkInvariants,
  checkpointDigest,
  digestConfig,
  escrowLabelOf,
  judgeBlame,
  judgeReport,
  judgeVerifies,
  canonicalJson,
  keccak256Hex,
  mergeViews,
  readEscrowSnapshot,
} from "../../../main/typescript/index";

import {
  ESCROW_COMMITTEE,
  ESCROW_QUORUM,
  CommitteeFixture,
  approveQuorum,
  preparedEscrow,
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
    // checkpoint before it and of the layer it closes, back to c*.
    // Changed on 2026-12-06: before, an entry was the digest of all the
    // digests confirmed so far, hashed again at every layer.
    const layers = buildMigrationPlan(outcome.consolidatedView, config);
    let previousCheckpoint = outcome.cStarDigest;
    layers.forEach((layer, index) => {
      const record = outcome.evidence.checkpoints[index];
      expect(record).toBeDefined();
      expect(record.layerDigest).toBe(layer.layerDigest);
      previousCheckpoint = checkpointDigest(
        previousCheckpoint,
        layer.layerDigest,
      );
      expect(record.processedPrefixDigest).toBe(previousCheckpoint);
    });
    expect(commitRecord?.finalCheckpoint).toBe(previousCheckpoint);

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
    // Changed on 2026-12-05: before, every member that endorsed both digests
    // approved, so the escrow held three approvals; now the approval round ends
    // once the quorum is in, and the third member is not asked.
    expect(await fixture.target.approvals()).toEqual(["M1", "M2"]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });
});

describe("Migration escrow discipline (TCB seam, Section 3.5)", () => {
  function unpreparedEscrow(): InMemoryTargetLedger {
    return new InMemoryTargetLedger({
      ledgerId: "t",
      committee: ESCROW_COMMITTEE,
      quorum: ESCROW_QUORUM,
    });
  }

  test("staging before preparing is refused", async () => {
    const plan = await preparedEscrow(1);
    await expect(
      unpreparedEscrow().stage(plan.cStar, plan.dStar, plan.transactions[0]),
    ).rejects.toThrow(EscrowDisciplineError);
  });

  test("commit before preparing is refused", async () => {
    await expect(
      unpreparedEscrow().commit(commitRecordFor(await preparedEscrow(1))),
    ).rejects.toThrow(EscrowDisciplineError);
  });

  test("staged state is never readable as final state before the commit", async () => {
    const plan = await preparedEscrow(1);
    await stageAll(plan);
    expect(await plan.target.isPrepared()).toBe(true);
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

/**
 * The canonical serialization and its digest, as the core requires them: a
 * checkpoint is digested there, and its two keys name nothing else.
 */
const canonical = jest.requireActual<
  typeof import("../../../main/typescript/canonical")
>("../../../main/typescript/canonical");

/** A 32-byte digest, as the protocol writes it: 64 characters of hex. */
const DIGEST = /^[0-9a-f]{64}$/;

/**
 * What is digested for a checkpoint: the digest of the batch and of the
 * digest of the checkpoint before it, under their two keys and no third.
 */
function isCheckpoint(
  value: unknown,
): value is { readonly batch: string; readonly previous: string } {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const { batch, previous } = value as Record<string, unknown>;
  return (
    Object.keys(value).length === 2 &&
    DIGEST.test(String(batch)) &&
    DIGEST.test(String(previous))
  );
}

/**
 * The chain a test computes for itself, by the digest and not by
 * checkpointDigest: the checkpoint of each batch from the one before it and
 * from the digest of the batch, the first from c*.
 */
function chainOf(cStar: string, batches: readonly string[]): string[] {
  const chain: string[] = [];
  let previous = cStar;
  for (const batch of batches) {
    previous = keccak256Hex({ previous, batch });
    chain.push(previous);
  }
  return chain;
}

/** A committee of two over a source of `count` public keys, `k00` on: at packed, one batch a key. */
function committeeOfKeys(count: number): {
  readonly config: ReturnType<typeof makeConfig>;
  readonly fixture: CommitteeFixture;
} {
  const keys = Array.from(
    { length: count },
    (_, index) => `k${String(index).padStart(2, "0")}`,
  );
  const config = makeConfig({
    memberIds: ["M1", "M2"],
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 0,
    scope: keys,
  });
  const fixture = makeCommittee({ memberIds: ["M1", "M2"], quorumSize: 2 });
  seedPublicState(
    fixture.ledger,
    Object.fromEntries(keys.map((key, index) => [key, `value-${index}`])),
  );
  return { config, fixture };
}

type Committed = Extract<
  Awaited<ReturnType<AresMigrationRun["execute"]>>,
  { status: "committed" }
>;

/**
 * A committed run over `count` keys, with no invariant observer: each
 * snapshot of the self-check is a pass of the judge, which the tests count
 * apart from the run.
 */
async function committedOver(count: number): Promise<{
  readonly config: ReturnType<typeof makeConfig>;
  readonly fixture: CommitteeFixture;
  readonly outcome: Committed;
}> {
  const { config, fixture } = committeeOfKeys(count);
  const outcome = await new AresMigrationRun({
    config,
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
  }).execute();
  expectCommitted(outcome);
  return { config, fixture, outcome };
}

describe("The checkpoints form a chain (Invariant 5)", () => {
  /** The digest of the core, watched: every call is kept, and each one goes on. */
  let hashing: jest.SpyInstance;

  beforeEach(() => {
    // The digest is counted where every member calls it, the run and the
    // judge alike, and where this file calls it too.
    hashing = jest.spyOn(canonical, "keccak256Hex");
  });

  afterEach(() => {
    hashing.mockRestore();
  });

  /** The checkpoint hashes since this was last called, in order. */
  function checkpointHashes(): readonly string[] {
    const hashes = hashing.mock.calls
      .map(([value]) =>
        isCheckpoint(value) ? canonicalJson(value) : undefined,
      )
      .filter((hashed): hashed is string => hashed !== undefined);
    hashing.mockClear();
    return hashes;
  }

  test("the checkpoint of the first batch is the digest of c* and of the batch, and each next one the digest of the checkpoint before it and of its batch", async () => {
    const { config, outcome } = await committedOver(4);
    const { evidence } = outcome;
    // What the run fed the hash function, read before the test digests
    // anything itself: the spy is at the hash function, which the test shares.
    const runHashes = checkpointHashes();
    const batches = buildMigrationPlan(outcome.consolidatedView, config).map(
      (layer) => layer.layerDigest,
    );
    expect(evidence.checkpoints.map((checkpoint) => checkpoint.index)).toEqual([
      0, 1, 2, 3,
    ]);

    // The expected chain is computed here by the digest itself.
    const chain = chainOf(outcome.cStarDigest, batches);
    expect(
      evidence.checkpoints.map(
        (checkpoint) => checkpoint.processedPrefixDigest,
      ),
    ).toEqual(chain);
    // The first link takes c* alone, and each next one the link before it.
    expect(chain[0]).toBe(
      keccak256Hex({ previous: outcome.cStarDigest, batch: batches[0] }),
    );
    for (const index of [1, 2, 3]) {
      expect(chain[index]).toBe(
        keccak256Hex({
          previous: chain[index - 1],
          batch: batches[index],
        }),
      );
    }
    // The commit record carries the last link.
    expect(evidence.commitRecord?.finalCheckpoint).toBe(chain[3]);

    // What the hash function took, link by link: the canonical JSON of the
    // two fields, and nothing of the batches before them.
    const links = batches.map((batch, index) => {
      const previous = index === 0 ? outcome.cStarDigest : chain[index - 1];
      return `{"batch":"${batch}","previous":"${previous}"}`;
    });
    expect(runHashes).toEqual(links);
    // A link is not a digest that went into it: every link is new.
    expect(new Set([...chain, outcome.cStarDigest]).size).toBe(5);
  });

  test("a batch that is reordered, dropped or replaced changes every checkpoint from it on, and none before; another c* changes them all", async () => {
    const { config, outcome } = await committedOver(4);
    const batches = buildMigrationPlan(outcome.consolidatedView, config).map(
      (layer) => layer.layerDigest,
    );
    const honest = outcome.evidence.checkpoints.map(
      (checkpoint) => checkpoint.processedPrefixDigest,
    );
    expect(honest).toEqual(chainOf(outcome.cStarDigest, batches));
    /** The first checkpoint at which a chain leaves the honest one; -1 when it never does. */
    const leavesAt = (chain: readonly string[]): number =>
      chain.findIndex((checkpoint, index) => checkpoint !== honest[index]);
    // The second and the third batch swapped.
    expect(
      leavesAt(
        chainOf(outcome.cStarDigest, [
          batches[0],
          batches[2],
          batches[1],
          batches[3],
        ]),
      ),
    ).toBe(1);
    // The second batch dropped.
    expect(
      leavesAt(
        chainOf(outcome.cStarDigest, [batches[0], batches[2], batches[3]]),
      ),
    ).toBe(1);
    // The second batch replaced by another digest.
    expect(
      leavesAt(
        chainOf(outcome.cStarDigest, [
          batches[0],
          "ff".repeat(32),
          batches[2],
          batches[3],
        ]),
      ),
    ).toBe(1);
    // The chain under another c*.
    expect(leavesAt(chainOf("ab".repeat(32), batches))).toBe(0);
  });

  test("a checkpoint costs one hash in the run and one in the judge: a plan of N batches takes N of each, and the commit takes none", async () => {
    // Changed on 2026-12-06: before, every checkpoint hashed the digests of
    // all the batches confirmed so far, B(B + 1) / 2 digest strings in a run
    // of B batches, and as many again in each pass of the judge.
    for (const batches of [4, 40]) {
      // The run: one hash a batch. The signature of a checkpoint is over its
      // other fields, and is not a hash of the chain.
      const { fixture, outcome } = await committedOver(batches);
      const runHashes = checkpointHashes();
      expect(runHashes).toHaveLength(batches);
      // One hash is one call, over the same number of bytes whatever the
      // place of the batch: the cost is linear in the batches.
      expect(new Set(runHashes.map((hashed) => hashed.length)).size).toBe(1);
      // The judge: the chain of the plan is computed once, a hash a batch,
      // and the verdict over the run is clean.
      const report = judgeReport(outcome.evidence, fixture.pubKeyring);
      expect(report.blame).toEqual([]);
      expect(checkpointHashes()).toHaveLength(batches);
    }
  });
});
