/*
 * Asynchronous seams at the edges only: the three ledger ports (ILedgerReader,
 * ISourceLedgerAnchor, ITargetLedger) and the run's execute() answer with
 * promises, while the protocol core's pure functions stay synchronous and
 * take plain values - an EscrowSnapshot in place of the live ledger.
 */

import {
  PreparedPair,
  AresConfig,
  AresInvariantViolationError,
  AresMigrationRun,
  AresRunError,
  CommitRecord,
  EscrowCommitRecord,
  EscrowEntry,
  EscrowSnapshot,
  ILedgerReader,
  ISourceLedgerAnchor,
  ITargetLedger,
  InMemoryTargetLedger,
  SignedView,
  SourceDecommission,
  StagedPlanBatch,
  acceptSignedView,
  buildMerkleTree,
  buildPlanTree,
  checkInvariants,
  digestConfig,
  evaluateEndorsements,
  judgeBlame,
  judgeReport,
  judgeVerifiesBundle,
  keccak256Hashing,
  keccak256Hex,
  mergeViews,
  readEscrowSnapshot,
  singleEntryBatchOf,
  sourceCommitmentView,
} from "../../../main/typescript/index";

import {
  C_STAR,
  CommitteeFixture,
  FINAL_CHECKPOINT,
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

/** Answers one turn later, the way a ledger answered over a network would. */
function deferred<T>(answer: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    setTimeout(() => {
      answer().then(resolve, reject);
    }, 0);
  });
}

/** A reader whose extraction settles one turn later. */
class DeferredReader implements ILedgerReader {
  constructor(private readonly base: ILedgerReader) {}

  public get readerId(): string {
    return this.base.readerId;
  }

  public get sourceLedgerId(): string {
    return this.base.sourceLedgerId;
  }

  public extractView(cfg: AresConfig): Promise<SignedView> {
    return deferred(() => this.base.extractView(cfg));
  }
}

/** An anchor whose reads and decommissioning settle one turn later. */
class DeferredAnchor implements ISourceLedgerAnchor {
  constructor(private readonly base: ISourceLedgerAnchor) {}

  public get ledgerId(): string {
    return this.base.ledgerId;
  }

  public committedStateRootsAt(height: number): Promise<readonly string[]> {
    return deferred(() => this.base.committedStateRootsAt(height));
  }

  public decommission(): Promise<SourceDecommission> {
    const decommission = this.base.decommission;
    if (decommission === undefined) {
      throw new Error("DeferredAnchor: the wrapped anchor cannot decommission");
    }
    return deferred(() => decommission.call(this.base));
  }
}

/** A target whose every escrow call settles one turn later. */
class DeferredTarget extends InMemoryTargetLedger {
  public prepare(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    return deferred(() =>
      super.prepare(memberId, cStar, dStar, leafCount, depth),
    );
  }

  public storeBatch(
    cStar: string,
    dStar: string,
    batch: StagedPlanBatch,
    callerId?: string,
  ): Promise<void> {
    return deferred(() => super.storeBatch(cStar, dStar, batch, callerId));
  }

  public approve(
    memberId: string,
    cStar: string,
    dStar: string,
  ): Promise<void> {
    return deferred(() => super.approve(memberId, cStar, dStar));
  }

  public commit(record: CommitRecord): Promise<void> {
    return deferred(() => super.commit(record));
  }

  public preparedPair(): Promise<PreparedPair> {
    return deferred(() => super.preparedPair());
  }

  public preparers(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    return deferred(() => super.preparers(cStar, dStar, leafCount, depth));
  }

  public leafCount(): Promise<number> {
    return deferred(() => super.leafCount());
  }

  public depth(): Promise<number> {
    return deferred(() => super.depth());
  }

  public stagedCount(): Promise<number> {
    return deferred(() => super.stagedCount());
  }

  public isStaged(leafIndex: number): Promise<boolean> {
    return deferred(() => super.isStaged(leafIndex));
  }

  public fullyStaged(): Promise<boolean> {
    return deferred(() => super.fullyStaged());
  }

  public approvals(): Promise<readonly string[]> {
    return deferred(() => super.approvals());
  }

  public commitRecord(): Promise<EscrowCommitRecord | null> {
    return deferred(() => super.commitRecord());
  }

  public finalState(): Promise<ReadonlyMap<string, string> | null> {
    return deferred(() => super.finalState());
  }

  public stagedEntries(): Promise<readonly EscrowEntry[]> {
    return deferred(() => super.stagedEntries());
  }

  public isPrepared(): Promise<boolean> {
    return deferred(() => super.isPrepared());
  }

  public isCommitted(): Promise<boolean> {
    return deferred(() => super.isCommitted());
  }

  public activationCount(): Promise<number> {
    return deferred(() => super.activationCount());
  }
}

/** A 3-member committee over a seeded source (Q_e = 3). */
function seededCommittee(): {
  readonly config: AresConfig;
  readonly fixture: CommitteeFixture;
} {
  const config = makeConfig({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 3,
  });
  const fixture = makeCommittee({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 3,
  });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  return { config, fixture };
}

describe("The ledger ports are asynchronous", () => {
  test("every method of ILedgerReader, ISourceLedgerAnchor and ITargetLedger returns a promise", async () => {
    const { config, fixture } = seededCommittee();
    const reader: ILedgerReader = fixture.members[0].reader;
    const anchor: ISourceLedgerAnchor = fixture.ledger;
    const target: ITargetLedger = new InMemoryTargetLedger({
      ledgerId: "mock-target",
      committee: ["M1", "M2"],
      quorum: 2,
    });
    const plan = buildPlanTree(keccak256Hashing, [
      { layer: 0, key: "k1", value: "v1" },
    ]);

    // `.resolves` only accepts a promise: a synchronous return value fails.
    const extraction = reader.extractView(config);
    await expect(extraction).resolves.toHaveProperty("header.readerId", "M1");
    await expect(
      anchor.committedStateRootsAt(config.cutoffHeight),
    ).resolves.toEqual(expect.any(Array));
    const decommission = anchor.decommission;
    if (decommission === undefined) {
      throw new Error("the in-memory ledger must be able to decommission");
    }
    await expect(decommission.call(anchor)).resolves.toHaveProperty(
      "complete",
      true,
    );

    await expect(
      target.prepare("M1", C_STAR, plan.root, plan.leafCount, plan.depth),
    ).resolves.toBeUndefined();
    await expect(
      target.prepare("M2", C_STAR, plan.root, plan.leafCount, plan.depth),
    ).resolves.toBeUndefined();
    await expect(
      target.preparers(C_STAR, plan.root, plan.leafCount, plan.depth),
    ).resolves.toEqual(["M1", "M2"]);
    await expect(
      target.storeBatch(
        C_STAR,
        plan.root,
        singleEntryBatchOf(plan.transactions[0]),
      ),
    ).resolves.toBeUndefined();
    await expect(target.isStaged(0)).resolves.toBe(true);
    await expect(
      target.approve("M1", C_STAR, plan.root),
    ).resolves.toBeUndefined();
    await expect(
      target.approve("M2", C_STAR, plan.root),
    ).resolves.toBeUndefined();
    await expect(
      target.commit({
        cStar: C_STAR,
        cStarEndorsements: [],
        dStar: plan.root,
        dStarEndorsements: [],
        finalCheckpoint: FINAL_CHECKPOINT,
      }),
    ).resolves.toBeUndefined();
    await expect(target.preparedPair()).resolves.toEqual({
      cStar: C_STAR,
      dStar: plan.root,
    });
    await expect(target.leafCount()).resolves.toBe(plan.leafCount);
    await expect(target.depth()).resolves.toBe(plan.depth);
    await expect(target.stagedCount()).resolves.toBe(1);
    await expect(target.fullyStaged()).resolves.toBe(false); // committed
    await expect(target.approvals()).resolves.toEqual(["M1", "M2"]);
    await expect(target.commitRecord()).resolves.toEqual({
      cStar: C_STAR,
      dStar: plan.root,
      approvers: ["M1", "M2"],
      transactionCount: 1,
    });
    await expect(target.finalState()).resolves.toBeInstanceOf(Map);
    await expect(target.stagedEntries()).resolves.toEqual([
      { layer: 0, key: "k1", value: "v1" },
    ]);
    await expect(target.isPrepared()).resolves.toBe(false); // prepared only before the commit
    await expect(target.isCommitted()).resolves.toBe(true);
    await expect(target.activationCount()).resolves.toBe(1);

    // The helpers that read the ports are asynchronous too.
    await expect(
      sourceCommitmentView(fixture.ledger, config.cutoffHeight),
    ).resolves.toHaveProperty("committedStateRoots", expect.any(Array));
    await expect(readEscrowSnapshot(target)).resolves.toHaveProperty(
      "activationCount",
      1,
    );

    // What crosses the port is the real signed view.
    const view = await extraction;
    expect(view.header.readerId).toBe("M1");
    expect(view.entries.map((entry) => entry.key)).toEqual(["k1", "k2"]);
  });

  test("AresMigrationRun.execute() returns a promise, also for a misconfigured run", async () => {
    const { config, fixture } = seededCommittee();
    const misconfigured = new AresMigrationRun({
      config,
      members: [fixture.members[0]],
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
    });
    const rejected = misconfigured.execute();
    expect(rejected).toBeInstanceOf(Promise);
    await expect(rejected).rejects.toThrow(AresRunError);

    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
    });
    const committed = run.execute();
    expect(committed).toBeInstanceOf(Promise);
    await expect(committed).resolves.toHaveProperty("status", "committed");
  });
});

describe("The run awaits the ports and nothing else becomes asynchronous", () => {
  test("a run over ports that settle one turn later commits the same state", async () => {
    const { config, fixture } = seededCommittee();
    const target = new DeferredTarget({
      ledgerId: "mock-target",
      committee: ["M1", "M2", "M3"],
      quorum: 3,
      controllerKeys: Object.fromEntries(
        (config.targetKeyBindings ?? []).map((b) => [b.memberId, b.targetKey]),
      ),
    });
    const run = new AresMigrationRun({
      config,
      members: fixture.members.map((member) => ({
        ...member,
        reader: new DeferredReader(member.reader),
      })),
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: new DeferredAnchor(fixture.ledger),
      targetLedger: target,
      invariantObserver: (state) => checkInvariants(state),
    });
    const outcome = await run.execute();
    if (outcome.status !== "committed") {
      throw new Error(
        `expected committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
      );
    }
    const finalState = await target.finalState();
    if (finalState === null) {
      throw new Error("target state unexpectedly null after commit");
    }
    expect(Object.fromEntries(finalState.entries())).toEqual({
      k1: "value-1",
      k2: "value-2",
    });
    // The deferred decommissioning was awaited as well.
    expect(fixture.ledger.isFrozen).toBe(true);
    expect(outcome.sourceDecommission?.complete).toBe(true);
    const controllers = await outcome.targetLedger.readControllerActions?.();
    expect(controllers?.commit?.approvers).toEqual(
      config.targetKeyBindings?.map((binding) => binding.targetKey),
    );
    expect(
      (await outcome.targetLedger.readControllerCommit?.())?.commit,
    ).toEqual(controllers?.commit);
  });

  test("the pure functions of the core stay synchronous", async () => {
    const { config, fixture } = seededCommittee();
    const view = await fixture.members[0].reader.extractView(config);
    const commitment = await sourceCommitmentView(
      fixture.ledger,
      config.cutoffHeight,
    );
    // A synchronous result is never a promise.
    const expectSynchronous = (value: unknown): void => {
      expect(value).not.toBeInstanceOf(Promise);
    };
    expectSynchronous(
      acceptSignedView(view, config, commitment, fixture.pubKeyring),
    );
    expectSynchronous(
      mergeViews({ acceptedViews: [view], cfg: config, decisions: [] }),
    );
    expectSynchronous(
      evaluateEndorsements(
        digestConfig(config),
        digestConfig(config),
        [],
        fixture.pubKeyring,
        config.endorsementQuorumSize,
      ),
    );
    expectSynchronous(keccak256Hex({ kind: "canonical" }));
    expectSynchronous(buildMerkleTree([{ key: "k1", value: "value-1" }]).root);

    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
    });
    const outcome = await run.execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected committed run, got ${outcome.status}`);
    }
    expectSynchronous(judgeReport(outcome.evidence, fixture.pubKeyring));
    expectSynchronous(
      judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring),
    );
    expectSynchronous(judgeBlame(outcome.evidence, fixture.pubKeyring));
    const escrow = await readEscrowSnapshot(fixture.target);
    expectSynchronous(
      checkInvariants({
        config,
        evidence: outcome.evidence,
        pubKeyring: fixture.pubKeyring,
        escrow,
        stateMachines: outcome.stateMachines,
      }),
    );
  });
});

/** The violations a failing invariant check reports (typed, in order). */
function violationsOf(check: () => void): readonly string[] {
  try {
    check();
  } catch (error) {
    if (error instanceof AresInvariantViolationError) {
      return error.violations;
    }
    throw error;
  }
  throw new Error("expected the invariant check to fail");
}

describe("checkInvariants takes a plain escrow snapshot", () => {
  test("readEscrowSnapshot returns the fifteen escrow readings as a plain value", async () => {
    const target = new InMemoryTargetLedger({
      ledgerId: "mock-target",
      committee: ["M1", "M2"],
      quorum: 2,
    });
    const plan = buildPlanTree(keccak256Hashing, [
      { layer: 0, key: "k1", value: "v1" },
    ]);
    await target.prepare("M1", C_STAR, plan.root, plan.leafCount, plan.depth);
    await target.prepare("M2", C_STAR, plan.root, plan.leafCount, plan.depth);
    await target.storeBatch(
      C_STAR,
      plan.root,
      singleEntryBatchOf(plan.transactions[0]),
    );

    const staged = await readEscrowSnapshot(target);
    expect(Object.keys(staged).sort()).toEqual([
      "activationCount",
      "approvals",
      "cStar",
      "commitRecord",
      "dStar",
      "depth",
      "finalState",
      "fullyStaged",
      "isCommitted",
      "isPrepared",
      "leafCount",
      "migrationGranularity",
      "preparers",
      "stagedCount",
      "stagedEntries",
    ]);
    expect(staged).toEqual({
      activationCount: 0,
      isPrepared: true,
      isCommitted: false,
      cStar: C_STAR,
      dStar: plan.root,
      leafCount: plan.leafCount,
      depth: plan.depth,
      // The level of a deployment that names none.
      migrationGranularity: "packed",
      preparers: ["M1", "M2"],
      stagedCount: 1,
      fullyStaged: true,
      approvals: [],
      commitRecord: null,
      finalState: null,
      stagedEntries: [{ layer: 0, key: "k1", value: "v1" }],
    });
    expect(staged).not.toBe(target);

    await target.approve("M1", C_STAR, plan.root);
    await target.approve("M2", C_STAR, plan.root);
    await target.commit({
      cStar: C_STAR,
      cStarEndorsements: [],
      dStar: plan.root,
      dStarEndorsements: [],
      finalCheckpoint: FINAL_CHECKPOINT,
    });
    const committed = await readEscrowSnapshot(target);
    expect(committed).toMatchObject({
      activationCount: 1,
      isPrepared: false, // the escrow stays bound to the plan, but is no longer prepared
      isCommitted: true,
      leafCount: 1,
      stagedCount: 1,
      fullyStaged: false, // committed: no longer prepared
      approvals: ["M1", "M2"],
    });
    expect(committed.commitRecord).toEqual({
      cStar: C_STAR,
      dStar: plan.root,
      approvers: ["M1", "M2"],
      transactionCount: 1,
    });
    // The prepares of the tuple the escrow is prepared with stay readable.
    expect(committed.preparers).toEqual(["M1", "M2"]);
    if (committed.finalState === null) {
      throw new Error("final state unexpectedly null after commit");
    }
    expect(Object.fromEntries(committed.finalState)).toEqual({ k1: "v1" });
    // A snapshot is a value frozen in time: the staged one did not move.
    expect(staged.isCommitted).toBe(false);
    expect(staged.approvals).toEqual([]);
    expect(staged.finalState).toBeNull();
  });

  test("a snapshot of an escrow that disagrees with the evidence is flagged", async () => {
    const { config, fixture } = seededCommittee();
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
    });
    const outcome = await run.execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected committed run, got ${outcome.status}`);
    }
    const state = {
      config,
      evidence: outcome.evidence,
      pubKeyring: fixture.pubKeyring,
      stateMachines: outcome.stateMachines,
    };
    const honest = await readEscrowSnapshot(fixture.target);
    expect(() => checkInvariants({ ...state, escrow: honest })).not.toThrow();

    // An escrow snapshot that never committed cannot back a commit record.
    const unprepared = await readEscrowSnapshot(
      new InMemoryTargetLedger({
        ledgerId: "liar",
        committee: ["M1", "M2", "M3"],
        quorum: 3,
      }),
    );
    expect(() => checkInvariants({ ...state, escrow: unprepared })).toThrow(
      AresInvariantViolationError,
    );
    expect(
      violationsOf(() => checkInvariants({ ...state, escrow: unprepared })),
    ).toEqual([
      "ESCROW: committed flag (false) disagrees with the evidence commit record (true)",
    ]);

    // A snapshot is a plain value, so a forged one can be fed in directly:
    // a commit that never activated, and an escrow that was never prepared for
    // a plan, are each caught by the checks that condition on the snapshot's
    // own readings.
    expect(
      violationsOf(() =>
        checkInvariants({
          ...state,
          escrow: { ...honest, activationCount: 0 },
        }),
      ),
    ).toEqual([
      "ESCROW: committed escrow must have activated exactly once (got 0)",
    ]);
    expect(
      violationsOf(() =>
        checkInvariants({
          ...state,
          escrow: { ...honest, leafCount: 0 },
        }),
      ),
    ).toEqual([
      "ESCROW: committed escrow was never prepared",
      "ESCROW: the commit record the escrow holds counts 2 transactions, the plan has 0",
    ]);
  });

  test("the invariant observer receives the escrow as a plain snapshot at every transition", async () => {
    const { config, fixture } = seededCommittee();
    const snapshots: EscrowSnapshot[] = [];
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => {
        if (state.escrow === undefined) {
          throw new Error("the observer must receive an escrow snapshot");
        }
        snapshots.push(state.escrow);
        checkInvariants(state);
      },
    });
    const outcome = await run.execute();
    expect(outcome.status).toBe("committed");

    // One snapshot per transition: agreement, extraction, consolidation,
    // c* endorsements, d* endorsements, commit - and never the live ledger
    // itself. The escrow is prepared only after the last endorsement round.
    expect(snapshots).toHaveLength(6);
    for (const snapshot of snapshots) {
      expect(snapshot).not.toBeInstanceOf(InMemoryTargetLedger);
      expect(typeof snapshot.isCommitted).toBe("boolean");
    }
    expect(snapshots[0]).toMatchObject({
      isPrepared: false,
      isCommitted: false,
      activationCount: 0,
    });
    expect(snapshots[4]).toMatchObject({
      isPrepared: false,
      isCommitted: false,
      leafCount: 0,
    });
    // The quorum is the whole committee.
    expect(snapshots[5]).toMatchObject({
      isPrepared: false,
      isCommitted: true,
      activationCount: 1,
      leafCount: 2,
      approvals: ["M1", "M2", "M3"],
    });
  });
});
