/*
 * Typed run events (AresRunEvent): the driver reports its progress through
 * the optional `observer` option at the exact boundaries where it does the
 * work. Every event stream below is checked against the evidence bundle of
 * the same run, so the stream and the evidence cannot drift apart unnoticed.
 */

import {
  AresConfig,
  AresMigrationRun,
  AresRunError,
  AresRunEvent,
  AresRunPhase,
  SignedView,
  buildPlanWithDigest,
  checkInvariants,
  digestOfEscrowLabel,
  migrationInvitation,
  signDigestHex,
  stagingUnitsOf,
  viewHeaderDigest,
  viewOpeningDigest,
  escrowLabelOf,
} from "../../../main/typescript/index";

import {
  ByzantineReader,
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  makeTarget,
  seedPublicState,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

/** A run outcome, awaited. */
type RunOutcome = Awaited<ReturnType<AresMigrationRun["execute"]>>;

/** Collects the events a run emits. */
function collector(): {
  readonly events: AresRunEvent[];
  readonly observer: (event: AresRunEvent) => void;
} {
  const events: AresRunEvent[] = [];
  return {
    events,
    observer: (event) => {
      events.push(event);
    },
  };
}

function isPhaseEvent(event: AresRunEvent): boolean {
  return event.type === "phase-started" || event.type === "phase-finished";
}

/** Index of the first event of the given kind (and phase, when given). */
function firstIndexOf(
  events: readonly AresRunEvent[],
  type: AresRunEvent["type"],
  phase?: AresRunPhase,
): number {
  return events.findIndex(
    (event) =>
      event.type === type &&
      (phase === undefined || ("phase" in event && event.phase === phase)),
  );
}

/** Asserts that an event was emitted strictly inside the given phase. */
function expectInsidePhase(
  events: readonly AresRunEvent[],
  event: AresRunEvent,
  phase: AresRunPhase,
): void {
  const start = firstIndexOf(events, "phase-started", phase);
  const end = firstIndexOf(events, "phase-finished", phase);
  const index = events.indexOf(event);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  expect(index).toBeGreaterThan(start);
  expect(index).toBeLessThan(end);
}

/** A 3-member committee over a seeded source (Q_e = 3). */
function seededConfig(): AresConfig {
  return makeConfig({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 3,
  });
}

function seededCommittee(): CommitteeFixture {
  const fixture = makeCommittee({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 3,
  });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  return fixture;
}

/** Executes a guarded, observed run and requires it to commit. */
async function commitObserved(
  build: (observer: (event: AresRunEvent) => void) => AresMigrationRun,
): Promise<{
  readonly outcome: Extract<RunOutcome, { status: "committed" }>;
  readonly events: readonly AresRunEvent[];
}> {
  const collected = collector();
  const outcome = await build(collected.observer).execute();
  if (outcome.status !== "committed") {
    throw new Error(
      `expected committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
  return { outcome, events: collected.events };
}

/** The twelve phase events of a run that completes every phase, in order. */
const FULL_PHASE_SEQUENCE: readonly AresRunEvent[] = [
  { type: "phase-started", phase: "agreement" },
  { type: "phase-finished", phase: "agreement" },
  { type: "phase-started", phase: "extraction" },
  { type: "phase-finished", phase: "extraction" },
  { type: "phase-started", phase: "consolidation" },
  { type: "phase-finished", phase: "consolidation" },
  { type: "phase-started", phase: "c-star-endorsement" },
  { type: "phase-finished", phase: "c-star-endorsement" },
  { type: "phase-started", phase: "plan-endorsement" },
  { type: "phase-finished", phase: "plan-endorsement" },
  { type: "phase-started", phase: "migration" },
  { type: "phase-finished", phase: "migration" },
];

describe("Typed run events: phases", () => {
  test("a committed run reports its six phases in order, each started then finished", async () => {
    const fixture = seededCommittee();
    const { events } = await commitObserved(
      (observer) =>
        new AresMigrationRun({
          config: seededConfig(),
          members: fixture.members,
          pubKeyring: fixture.pubKeyring,
          sourceAnchor: fixture.ledger,
          targetLedger: fixture.target,
          observer,
          invariantObserver: (state) => checkInvariants(state),
        }),
    );

    expect(events.filter(isPhaseEvent)).toEqual(FULL_PHASE_SEQUENCE);
    const subphases = events.filter(
      (event) =>
        event.type === "subphase-started" || event.type === "subphase-finished",
    );
    const pair = (phase: string, memberId?: string) =>
      ["subphase-started", "subphase-finished"].map((type) => ({
        type,
        phase,
        ...(memberId === undefined ? {} : { memberId }),
      }));
    expect(subphases).toEqual([
      ...pair("closure"),
      ...fixture.members.flatMap(() => pair("view-check")),
      ...pair("prepare"),
      ...fixture.members.flatMap(({ memberId }) =>
        pair("verification", memberId),
      ),
      ...pair("decommission"),
    ]);
    // Agreement opens the run and Migration closes it.
    expect(events[0]).toEqual(FULL_PHASE_SEQUENCE[0]);
    expect(events[events.length - 1]).toEqual(
      FULL_PHASE_SEQUENCE[FULL_PHASE_SEQUENCE.length - 1],
    );
  });

  test("without an observer the run is identical: events only observe", async () => {
    // Both runs share one committee (hence one set of keys) and one source;
    // the source mock reads at the cut-off height whether or not a later
    // migration already decommissioned it.
    const fixture = seededCommittee();
    const config = seededConfig();
    const observed = await commitObserved(
      (observer) =>
        new AresMigrationRun({
          config,
          members: fixture.members,
          pubKeyring: fixture.pubKeyring,
          sourceAnchor: fixture.ledger,
          targetLedger: fixture.target,
          observer,
          invariantObserver: (state) => checkInvariants(state),
        }),
    );
    const plain = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: makeTarget(config.committee, config.endorsementQuorumSize),
    });
    const plainOutcome = await plain.execute();
    if (plainOutcome.status !== "committed") {
      throw new Error(`expected committed run, got ${plainOutcome.status}`);
    }

    // Same commitments, same target state, same trace.
    expect(plainOutcome.cStarDigest).toBe(observed.outcome.cStarDigest);
    expect(plainOutcome.dStarDigest).toBe(observed.outcome.dStarDigest);
    expect(plainOutcome.evidence.escrowCommitRecord).toEqual(
      observed.outcome.evidence.escrowCommitRecord,
    );
    expect(plainOutcome.evidence.finalTargetState).toEqual(
      observed.outcome.evidence.finalTargetState,
    );
    expect(plainOutcome.evidence.checkpoints).toEqual(
      observed.outcome.evidence.checkpoints,
    );
    expect(plainOutcome.evidence.commitRecord).toEqual(
      observed.outcome.evidence.commitRecord,
    );
    expect(plainOutcome.evidence.trace).toEqual(
      observed.outcome.evidence.trace,
    );
    expect(plainOutcome.evidence.cStarEndorsements).toEqual(
      observed.outcome.evidence.cStarEndorsements,
    );
    expect(plainOutcome.evidence.dStarEndorsements).toEqual(
      observed.outcome.evidence.dStarEndorsements,
    );
    expect(observed.events.filter(isPhaseEvent)).toEqual(FULL_PHASE_SEQUENCE);
  });
});

describe("Typed run events: the work inside the phases", () => {
  test("view events mirror the accepted and rejected views of the evidence", async () => {
    const fixture = seededCommittee();
    // M3's reader swaps k1's inclusion proof for k2's: an honest header and
    // signature, but an entry that fails its proof (a rejected view).
    const byzantineM3 = new ByzantineReader(
      fixture.members[2].reader,
      (honest: SignedView): SignedView => {
        const k2Proof = honest.entries.find(
          (entry) => entry.key === "k2",
        )?.proof;
        if (k2Proof === undefined) {
          throw new Error("fixture error: no k2 entry to misuse");
        }
        const entries = honest.entries.map((entry) =>
          entry.key === "k1" ? { ...entry, proof: k2Proof } : entry,
        );
        const header = {
          ...honest.header,
          openingDigest: viewOpeningDigest(entries),
        };
        return {
          header,
          entries,
          signature: signDigestHex(
            viewHeaderDigest(header),
            fixture.keyPairs.M3.privateKey,
          ),
        };
      },
    );
    const { outcome, events } = await commitObserved(
      (observer) =>
        new AresMigrationRun({
          config: seededConfig(),
          members: [
            fixture.members[0],
            fixture.members[1],
            { ...fixture.members[2], reader: byzantineM3 },
          ],
          pubKeyring: fixture.pubKeyring,
          sourceAnchor: fixture.ledger,
          targetLedger: fixture.target,
          observer,
        }),
    );

    const [acceptedM1, acceptedM2] = outcome.evidence.acceptedViews;
    if (acceptedM1 === undefined || acceptedM2 === undefined) {
      throw new Error("expected the views of M1 and M2 to be accepted");
    }
    expect([acceptedM1.header.readerId, acceptedM2.header.readerId]).toEqual([
      "M1",
      "M2",
    ]);
    const viewEvents = events.filter(
      (event) =>
        event.type === "view-accepted" || event.type === "view-rejected",
    );
    expect(viewEvents).toEqual([
      {
        type: "view-accepted",
        readerId: "M1",
        viewRoot: acceptedM1.header.viewRoot,
        entryCount: 2,
      },
      {
        type: "view-accepted",
        readerId: "M2",
        viewRoot: acceptedM2.header.viewRoot,
        entryCount: 2,
      },
      {
        type: "view-rejected",
        readerId: "M3",
        reason: "merkle-proof-failure",
        detail: expect.stringContaining("k1"),
      },
    ]);
    // The evidence records exactly the same views.
    expect(outcome.evidence.acceptedViews).toHaveLength(2);
    expect(outcome.evidence.rejectedViews).toHaveLength(1);
    expect(outcome.evidence.rejectedViews[0].reason).toBe(
      "merkle-proof-failure",
    );
    // The views of the log are verified when the log is consolidated: the
    // acceptance events sit inside the consolidation phase.
    for (const event of viewEvents) {
      expectInsidePhase(events, event, "consolidation");
    }
  });

  test("a conflict resolved by an endorsed decision is reported with that decision", async () => {
    const config = seededConfig();
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      // M2 reads a private collection: its k1 candidate differs.
      visibility: { M2: { kind: "collection", name: "priv" } },
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "public-v1", k2: "shared-v2" },
      "priv",
      { k1: "private-v1", k2: "shared-v2" },
    );
    const { outcome, events } = await commitObserved(
      (observer) =>
        new AresMigrationRun({
          config,
          members: fixture.members,
          pubKeyring: fixture.pubKeyring,
          sourceAnchor: fixture.ledger,
          targetLedger: fixture.target,
          observer,
        }),
    );

    const [decision] = outcome.evidence.decisions;
    if (decision === undefined) {
      throw new Error("expected one endorsed decision");
    }
    const resolved = events.filter(
      (event) => event.type === "conflict-resolved",
    );
    expect(resolved).toEqual([
      {
        type: "conflict-resolved",
        decision: decision.record,
        endorsementCount: decision.endorsements.length,
      },
    ]);
    // Every committee member endorsed the decision, inside the phase.
    expect(decision.endorsements).toHaveLength(3);
    if (resolved[0] === undefined) {
      throw new Error("expected one conflict-resolved event");
    }
    expectInsidePhase(events, resolved[0], "consolidation");
  });

  test("the plan endorsement event carries the endorsed d* and the size of the plan", async () => {
    const fixture = seededCommittee();
    const config = seededConfig();
    const { outcome, events } = await commitObserved(
      (observer) =>
        new AresMigrationRun({
          config,
          members: fixture.members,
          pubKeyring: fixture.pubKeyring,
          sourceAnchor: fixture.ledger,
          targetLedger: fixture.target,
          observer,
        }),
    );
    const plan = buildPlanWithDigest(outcome.consolidatedView, config);
    const endorsed = events.filter((event) => event.type === "plan-endorsed");
    expect(endorsed).toEqual([
      {
        type: "plan-endorsed",
        dStarDigest: outcome.dStarDigest,
        leafCount: plan.tree.leafCount,
        depth: plan.tree.depth,
        endorsementCount: 3,
      },
    ]);
    expect(outcome.dStarDigest).toBe(digestOfEscrowLabel(plan.tree.root));
    expect(
      outcome.evidence.dStarEndorsements.map((offer) => offer.memberId),
    ).toEqual(["M1", "M2", "M3"]);
    if (endorsed[0] === undefined) {
      throw new Error("expected one plan-endorsed event");
    }
    expectInsidePhase(events, endorsed[0], "plan-endorsement");
  });

  test("preparing, staging, checkpoint, approval and commit events mirror the plan and the escrow", async () => {
    const fixture = seededCommittee();
    const config = seededConfig();
    const { outcome, events } = await commitObserved(
      (observer) =>
        new AresMigrationRun({
          config,
          members: fixture.members,
          pubKeyring: fixture.pubKeyring,
          sourceAnchor: fixture.ledger,
          targetLedger: fixture.target,
          observer,
        }),
    );

    const plan = buildPlanWithDigest(outcome.consolidatedView, config);
    const { commitRecord, checkpoints } = outcome.evidence;
    if (commitRecord === null) {
      throw new Error("expected a commit record");
    }
    const migration = events.filter(
      (event) =>
        event.type === "member-prepared" ||
        event.type === "escrow-prepared" ||
        event.type === "layer-staged" ||
        event.type === "batch-staged" ||
        event.type === "checkpoint-recorded" ||
        event.type === "member-approved" ||
        event.type === "commit-recorded",
    );
    const units = stagingUnitsOf(plan, config);
    // The third prepare completes the quorum of three.
    expect(migration).toEqual([
      { type: "member-prepared", memberId: "M1", prepareCount: 1 },
      { type: "member-prepared", memberId: "M2", prepareCount: 2 },
      { type: "member-prepared", memberId: "M3", prepareCount: 3 },
      {
        type: "escrow-prepared",
        cStarDigest: outcome.cStarDigest,
        dStarDigest: outcome.dStarDigest,
        leafCount: plan.tree.leafCount,
        depth: plan.tree.depth,
      },
      ...units.flatMap((unit, index) => [
        unit.kind === "block"
          ? { type: "batch-staged", batch: unit.batch }
          : { type: "layer-staged", layer: unit.layer },
        { type: "checkpoint-recorded", checkpoint: checkpoints[index] },
      ]),
      { type: "member-approved", memberId: "M1", approvalCount: 1 },
      { type: "member-approved", memberId: "M2", approvalCount: 2 },
      { type: "member-approved", memberId: "M3", approvalCount: 3 },
      { type: "commit-recorded", commitRecord },
    ]);
    // Every event of Migration sits inside the migration phase, the commit
    // last: nothing is approved before the whole plan is staged.
    for (const event of migration) {
      expectInsidePhase(events, event, "migration");
    }
    expect(migration[migration.length - 1]).toEqual({
      type: "commit-recorded",
      commitRecord,
    });
    // The approvals the events count are the ones the escrow holds: the quorum.
    expect(await fixture.target.approvals()).toEqual(["M1", "M2", "M3"]);
  });
});

describe("Typed run events: aborts", () => {
  test("an abort in consolidation leaves that phase started and never finished", async () => {
    const config = seededConfig();
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      visibility: { M2: { kind: "collection", name: "priv" } },
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "public-v1", k2: "shared-v2" },
      "priv",
      { k1: "private-v1", k2: "shared-v2" },
    );
    const collected = collector();
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      observer: collected.observer,
      // Only M1 endorses the decision: no quorum forms.
      rounds: { decisionEndorsers: { k1: ["M1"] } },
    });
    const outcome = await run.execute();
    if (outcome.status !== "aborted") {
      throw new Error(`expected aborted run, got ${outcome.status}`);
    }

    // Everything before the failing phase completed; it itself never does.
    expect(collected.events.filter(isPhaseEvent)).toEqual(
      FULL_PHASE_SEQUENCE.slice(0, 5),
    );
    // The abort is the last event and carries the outcome's own report.
    expect(collected.events[collected.events.length - 1]).toEqual({
      type: "aborted",
      phase: outcome.phase,
      reason: outcome.reason,
      detail: outcome.detail,
      keys: outcome.keys,
      members: outcome.members,
    });
    expect(outcome.reason).toBe("no-quorum-for-conflict");
    // A conflict without quorum is nobody's fault: no member is named.
    expect(outcome.members).toEqual([]);
  });

  test("an abort in agreement emits only the start of the phase and the abort", async () => {
    const fixture = seededCommittee();
    const config = seededConfig();
    const collected = collector();
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      observer: collected.observer,
      // M2 and M3 endorse a different configuration.
      configEndorsementDigests: {
        M2: "ab".repeat(32),
        M3: "cd".repeat(32),
      },
    });
    const outcome = await run.execute();
    if (outcome.status !== "aborted") {
      throw new Error(`expected aborted run, got ${outcome.status}`);
    }
    expect(outcome.phase).toBe("agreement");
    expect(collected.events).toEqual([
      { type: "phase-started", phase: "agreement" },
      {
        type: "aborted",
        phase: "agreement",
        reason: "insufficient valid config endorsements",
        detail: expect.stringContaining("1 valid distinct endorsements"),
        keys: [],
        // The members whose endorsement of digest(cfg) is not valid.
        members: ["M2", "M3"],
      },
    ]);
  });

  test("a plan that cannot be built aborts in consolidation: Migration never starts", async () => {
    const fixture = seededCommittee();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      migrationGranularity: "full",
    });
    const collected = collector();
    const run = new AresMigrationRun({
      config,
      members: fixture.members.map((member) => ({
        ...member,
        expectedInstance: migrationInvitation({
          ...config,
          migratorAddress: "mock-target/escrow",
        }),
      })),
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      observer: collected.observer,
    });
    const outcome = await run.execute();
    if (outcome.status !== "aborted") {
      throw new Error(`expected aborted run, got ${outcome.status}`);
    }

    // c* was endorsed, but no plan means no d* to endorse. The failure is
    // reported in the consolidation phase, like every failure inside
    // Initialization; the round on d* opened and never finished.
    expect(collected.events.filter(isPhaseEvent)).toEqual(
      FULL_PHASE_SEQUENCE.slice(0, 9),
    );
    expect(
      collected.events.some(
        (event) =>
          event.type === "plan-endorsed" ||
          event.type === "escrow-prepared" ||
          event.type === "layer-staged" ||
          event.type === "batch-staged" ||
          event.type === "checkpoint-recorded" ||
          event.type === "commit-recorded",
      ),
    ).toBe(false);
    expect(collected.events[collected.events.length - 1]).toEqual({
      type: "aborted",
      phase: "consolidation",
      reason: "plan-failed",
      detail: expect.stringContaining("full"),
      keys: [],
      members: [],
    });
    expect(outcome.evidence.dStarDigest).toBeNull();
    expect(await fixture.target.isPrepared()).toBe(false);
  });

  test("a refused preparing aborts in migration: nothing is staged and the phase never finishes", async () => {
    const fixture = seededCommittee();
    const collected = collector();
    const run = new AresMigrationRun({
      config: seededConfig(),
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      observer: collected.observer,
      // M1 prepares a tuple that is no plan's: no transactions, no depth. The
      // escrow refuses the prepare.
      rounds: {
        preparingTuples: {
          M1: {
            cStar: escrowLabelOf("11".repeat(32)),
            dStar: escrowLabelOf("22".repeat(32)),
            leafCount: 0,
            depth: 0,
          },
        },
      },
    });
    const outcome = await run.execute();
    if (outcome.status !== "aborted") {
      throw new Error(`expected aborted run, got ${outcome.status}`);
    }

    // All of Initialization completed; Migration started and aborted.
    expect(collected.events.filter(isPhaseEvent)).toEqual(
      FULL_PHASE_SEQUENCE.slice(0, 11),
    );
    expect(
      collected.events.some(
        (event) =>
          event.type === "escrow-prepared" ||
          event.type === "layer-staged" ||
          event.type === "batch-staged" ||
          event.type === "checkpoint-recorded" ||
          event.type === "member-approved" ||
          event.type === "commit-recorded",
      ),
    ).toBe(false);
    // No prepare was recorded: the refused one counts for nothing.
    expect(
      collected.events.some((event) => event.type === "member-prepared"),
    ).toBe(false);
    expect(collected.events[collected.events.length - 1]).toEqual({
      type: "aborted",
      phase: "migration",
      reason: "prepare-refused:invalid-prepare",
      detail: expect.stringContaining("invalid-prepare"),
      keys: [],
      // The member whose prepare was refused.
      members: ["M1"],
    });
    expect(fixture.ledger.isFrozen).toBe(false);
  });

  test("a misconfigured run is rejected before it emits any event", async () => {
    const fixture = seededCommittee();
    const collected = collector();
    const run = new AresMigrationRun({
      config: seededConfig(),
      members: [fixture.members[0]],
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      observer: collected.observer,
    });
    await expect(run.execute()).rejects.toThrow(AresRunError);
    expect(collected.events).toEqual([]);
  });
});
