/*
 * Hardening: run orchestration fail-closed behavior plus the checkInvariants
 * live self-check.
 *
 * Misconfiguration and hostile ports must produce typed errors or
 * evidence-producing aborts - never mid-run crashes - and every state
 * transition of every scenario run is passed through checkInvariants via
 * the invariantObserver seam (the invariant guardrail).
 */

import {
  AresInvariantViolationError,
  AresMigrationRun,
  AresRunError,
  ITargetLedger,
  InMemoryTargetLedger,
  MemberPhase,
  AresExtractionError,
  AresConfig,
  AresRunEvent,
  DEFAULT_RUN_BUDGETS,
  ILedgerReader,
  ISourceLedgerAnchor,
  MAX_PROOF_PATH_LENGTH,
  SignedView,
  acceptSignedView,
  checkInvariants,
  judgeBlame,
  judgeReport,
  judgeVerifies,
  readEscrowSnapshot,
  sourceCommitmentView,
} from "../../../main/typescript/index";

import {
  ByzantineReader,
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

/** The invariant guardrail as a run observer: every transition is checked. */
function invariantGuard(): (
  state: Parameters<typeof checkInvariants>[0],
) => void {
  return (state) => {
    try {
      checkInvariants(state);
    } catch (error) {
      throw new AresInvariantViolationError(
        error instanceof AresInvariantViolationError
          ? error.violations
          : [String(error)],
      );
    }
  };
}

function expectCommitted(
  outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>,
): asserts outcome is Extract<typeof outcome, { status: "committed" }> {
  if (outcome.status !== "committed") {
    throw new Error(
      `expected committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
}

function expectAborted(
  outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>,
): asserts outcome is Extract<typeof outcome, { status: "aborted" }> {
  if (outcome.status !== "aborted") {
    throw new Error(`expected aborted run, got ${outcome.status}`);
  }
}

/** Requires a committed outcome and narrows it accordingly. */
function committedOutcome(
  outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>,
): Extract<typeof outcome, { status: "committed" }> {
  if (outcome.status !== "committed") {
    throw new Error(
      `expected committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
  return outcome;
}

/**
 * A reader that answers what `answer` says once it has the honest view:
 * late, or never.
 */
class TimedReader implements ILedgerReader {
  constructor(
    private readonly base: ILedgerReader,
    private readonly answer: (honest: SignedView) => Promise<SignedView>,
  ) {}

  public get readerId(): string {
    return this.base.readerId;
  }

  public get sourceLedgerId(): string {
    return this.base.sourceLedgerId;
  }

  public extractView(cfg: AresConfig): Promise<SignedView> {
    return this.base.extractView(cfg).then((honest) => this.answer(honest));
  }
}

/** A target whose commit() activates twice (escrow discipline violation). */
class DoubleCommitTarget extends InMemoryTargetLedger {
  public async commit(
    record: Parameters<ITargetLedger["commit"]>[0],
  ): Promise<void> {
    await super.commit(record);
    await super.commit(record); // second activation throws EscrowDisciplineError
  }
}

describe("Run orchestration (fail closed, guardrailed)", () => {
  const baseConfig = makeConfig({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 1,
  });

  function baseFixture(): CommitteeFixture {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
    });
    seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
    return fixture;
  }

  test("misconfigured runtimes are rejected before any protocol state (typed)", async () => {
    const fixture = baseFixture();
    const cases: { options: Record<string, unknown>; label: string }[] = [
      {
        label: "runtime outside the committee",
        options: {
          members: [
            ...fixture.members,
            {
              memberId: "Ghost",
              keyPair: fixture.keyPairs.M1,
              reader: fixture.members[0].reader,
            },
          ],
        },
      },
      {
        label: "committee member without a runtime",
        options: { members: [fixture.members[0]] },
      },
      {
        label: "duplicate runtime",
        options: {
          members: [fixture.members[0], fixture.members[0]],
        },
      },
      {
        label: "missing keyring entry",
        options: { pubKeyring: { M1: fixture.pubKeyring.M1 } },
      },
      {
        label: "quorum policy referencing a non-committee member",
        options: { rounds: { configEndorsers: ["M1", "M2", "Spy"] } },
      },
    ];
    for (const testCase of cases) {
      const run = new AresMigrationRun({
        config: baseConfig,
        members: fixture.members,
        pubKeyring: fixture.pubKeyring,
        sourceAnchor: fixture.ledger,
        targetLedger: fixture.target,
        invariantObserver: invariantGuard(),
        ...testCase.options,
      });
      await expect(run.execute()).rejects.toThrow(AresRunError);
      // Fail closed BEFORE any target state was created.
      expect(await fixture.target.activationCount()).toBe(0);
      expect(await fixture.target.isArmed()).toBe(false);
    }
  });

  test("members left out of Agreement are listed as absent: the run proceeds with the agreement record", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 1,
      adversaryModel: "crash",
      maxFaults: 0,
    });
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 1,
    });
    seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      rounds: { configEndorsers: ["M1"] },
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    // M1 agreed alone (Q_e = 1): the agreement record holds M1 alone, and
    // the merge uses its view. M2 and M3 never joined, stay Idle, and take
    // no further part in the run (Protocol 1 lists them as absent).
    expect(outcome.status).toBe("committed");
    if (outcome.status !== "committed") {
      throw new Error("expected the run to commit");
    }
    expect(
      outcome.evidence.configEndorsements.map((offer) => offer.memberId),
    ).toEqual(["M1"]);
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1"]);
    expect(
      outcome.stateMachines.map((machine) => [machine.memberId, machine.phase]),
    ).toEqual([
      ["M1", MemberPhase.Committed],
      ["M2", MemberPhase.Idle],
      ["M3", MemberPhase.Idle],
    ]);
    expect(await fixture.target.activationCount()).toBe(1);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
  });

  test("a member that endorsed the configuration but published no view aborts the run", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
    });
    const fixture = baseFixture();
    const silent = {
      ...fixture.members[2],
      reader: new ByzantineReader(fixture.members[2].reader, () => {
        throw new Error("withheld");
      }),
    };
    const run = new AresMigrationRun({
      config,
      members: [fixture.members[0], fixture.members[1], silent],
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expectAborted(outcome);
    // A member of the agreement record that publishes nothing is a crash:
    // the run aborts and names it, before anything reaches the escrow.
    expect(outcome.reason).toBe("extraction-failed");
    expect(outcome.members).toEqual(["M3"]);
    expect(await fixture.target.activationCount()).toBe(0);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });

  test("a view of a member outside the agreement record is refused, kept as evidence, and never merged", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
    });
    // M3 did not take part in the agreement. Its view, signed by its own
    // key, is submitted to the run's log in its name.
    const m3 = fixture.members[2];
    if (m3 === undefined) {
      throw new Error("fixture error: no third member");
    }
    const injected = await m3.reader.extractView(config);
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      rounds: { configEndorsers: ["M1", "M2"] },
      injectedViews: [injected],
      invariantObserver: invariantGuard(),
    });
    const outcome = committedOutcome(await run.execute());
    // The log refused it: the merge used the views of the agreement only.
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2"]);
    expect(outcome.evidence.rejectedViews).toHaveLength(1);
    expect(outcome.evidence.rejectedViews[0]?.reason).toBe(
      "reader-outside-agreement",
    );
    expect(outcome.evidence.rejectedViews[0]?.view).toBe(injected);
    expect(outcome.evidence.rejectedViews[0]?.detail).toContain(
      "not in the agreement record",
    );
    // It is evidence, and nobody's fault to sign it under another run.
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
    expect(
      judgeReport(
        outcome.evidence,
        fixture.pubKeyring,
      ).unattributedFindings.map((finding) => finding.violation),
    ).toContain("reader-outside-agreement");
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
  });

  test("a member whose endorsement of the configuration does not verify is outside the agreement: the run proceeds without it", async () => {
    const fixture = baseFixture();
    const run = new AresMigrationRun({
      config: baseConfig,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      // All three answer the agreement round; M3 signs another digest.
      configEndorsementDigests: { M3: "ab".repeat(32) },
      invariantObserver: invariantGuard(),
    });
    const outcome = committedOutcome(await run.execute());
    // The agreement record holds the three endorsements, one of which
    // verifies under no configuration of this run.
    expect(
      outcome.evidence.configEndorsements.map((offer) => offer.memberId),
    ).toEqual(["M1", "M2", "M3"]);
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2"]);
    expect(
      outcome.evidence.rejectedViews.map((record) => [
        record.view.header.readerId,
        record.reason,
      ]),
    ).toEqual([["M3", "reader-outside-agreement"]]);
    // Nobody is blamed: the evidence shows M3 agreed to nothing it signed for.
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
  });

  test.each([
    ["a node without a prototype and without fields", Object.create(null)],
    ["an empty object", {}],
    [
      "a node whose sibling hash is not 32 bytes",
      { siblingHash: "zz", siblingOnLeft: true },
    ],
    [
      "a node that does not say on which side its sibling lies",
      { siblingHash: "ab".repeat(32) },
    ],
    [
      "a node whose side is not a boolean",
      { siblingHash: "ab".repeat(32), siblingOnLeft: "yes" },
    ],
    ["a string", "ab".repeat(32)],
    ["null", null],
  ] as const)(
    "an inclusion proof node that is %s is a typed rejection of the view, never a crash",
    async (_label, node) => {
      const fixture = baseFixture();
      const config = makeConfig({
        memberIds: ["M1", "M2", "M3"],
        quorumSize: 2,
        adversaryModel: "crash",
        maxFaults: 1,
      });
      const evil = new ByzantineReader(fixture.members[2].reader, (honest) => ({
        ...honest,
        entries: honest.entries.map((entry) => ({
          ...entry,
          proof: { ...entry.proof, path: [node as never, ...entry.proof.path] },
        })),
      }));
      const members = [
        fixture.members[0],
        fixture.members[1],
        { ...fixture.members[2], reader: evil },
      ];
      const run = new AresMigrationRun({
        config,
        members,
        pubKeyring: fixture.pubKeyring,
        sourceAnchor: fixture.ledger,
        targetLedger: fixture.target,
        invariantObserver: invariantGuard(),
      });
      // No crash: the run ends in a typed abort. A view that cannot be
      // read puts no header in the log, so its reader is absent from the
      // agreement, and the merge waits for it or aborts naming it.
      const outcome = await run.execute();
      expectAborted(outcome);
      expect(outcome.phase).toBe("consolidation");
      expect(outcome.reason).toBe("absent-members");
      expect(outcome.members).toEqual(["M3"]);
      // The faulty view is kept as evidence, and is its signer's.
      expect(outcome.evidence.rejectedViews).toHaveLength(1);
      expect(outcome.evidence.rejectedViews[0]?.reason).toBe("malformed-view");
      expect([...judgeBlame(outcome.evidence, fixture.pubKeyring)]).toEqual([
        "M3",
      ]);
      expect(
        judgeReport(outcome.evidence, fixture.pubKeyring).blame[0]?.violations,
      ).toEqual(["submitted-invalid-view:malformed-view"]);
      expect(await fixture.target.isArmed()).toBe(false);
    },
  );

  test("an inclusion proof path longer than 64 levels is refused before a single hash of it is computed", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
    });
    const honest = await fixture.members[0].reader.extractView(config);
    const node = { siblingHash: "ab".repeat(32), siblingOnLeft: false };
    const long: SignedView = {
      ...honest,
      entries: honest.entries.map((entry, index) =>
        index === 0
          ? {
              ...entry,
              proof: {
                ...entry.proof,
                path: Array.from({ length: 1_000_000 }, () => node),
              },
            }
          : entry,
      ),
    };
    const commitment = await sourceCommitmentView(
      fixture.ledger,
      config.cutoffHeight,
    );
    const started = process.hrtime.bigint();
    const acceptance = acceptSignedView(
      long,
      config,
      commitment,
      fixture.pubKeyring,
    );
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    expect(acceptance).toEqual({
      accepted: false,
      reason: "malformed-view",
      detail: expect.stringContaining("names 1000000 levels, at most 64"),
    });
    // A million-hop path cost nine seconds of hashing before the cap.
    expect(elapsedMs).toBeLessThan(500);
    // A path of exactly the cap is read, and then fails on its merits.
    const atCap: SignedView = {
      ...honest,
      entries: honest.entries.map((entry, index) =>
        index === 0
          ? {
              ...entry,
              proof: {
                ...entry.proof,
                path: Array.from({ length: MAX_PROOF_PATH_LENGTH }, () => node),
              },
            }
          : entry,
      ),
    };
    expect(
      acceptSignedView(atCap, config, commitment, fixture.pubKeyring),
    ).toMatchObject({
      accepted: false,
      reason: "merkle-proof-failure",
    });
  });

  test("no reader signs a view before the cut-off height lies deep enough: the confirmation buffer", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
      confirmationBufferDepth: 2,
    });
    // The source is one block past nothing: its height is the cut-off height.
    expect(fixture.ledger.currentHeight).toBe(config.cutoffHeight);
    await expect(fixture.members[0].reader.extractView(config)).rejects.toThrow(
      AresExtractionError,
    );
    await expect(fixture.members[0].reader.extractView(config)).rejects.toThrow(
      /asks for a confirmation buffer of 2/,
    );
    // A run aborts, typed, naming the reader that could not extract.
    const early = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
    });
    const outcome = await early.execute();
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort");
    }
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("extraction-failed");
    expect(outcome.members).toEqual(["M1"]);
    expect(await fixture.target.isArmed()).toBe(false);
    // Two more blocks: the buffer is full, and the view is the cut-off's.
    fixture.ledger.appendBlock({ later: "write" });
    fixture.ledger.appendBlock({ later: "again" });
    const view = await fixture.members[0].reader.extractView(config);
    expect(view.header.height).toBe(config.cutoffHeight);
    expect(view.entries.map((entry) => entry.key)).toEqual(["k1", "k2"]);
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
    });
    const committedRun = committedOutcome(await run.execute());
    expect(Object.keys(committedRun.evidence.finalTargetState ?? {})).toEqual([
      "k1",
      "k2",
    ]);
  });

  test("a crashing reader aborts the run with evidence instead of crashing", async () => {
    const fixture = baseFixture();
    const exploding = new ByzantineReader(fixture.members[2].reader, () => {
      throw new Error("reader storage failure (injected)");
    });
    const members = [
      fixture.members[0],
      fixture.members[1],
      { ...fixture.members[2], reader: exploding },
    ];
    const run = new AresMigrationRun({
      config: baseConfig,
      members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expectAborted(outcome);
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("extraction-failed");
    expect(await fixture.target.activationCount()).toBe(0);
    expect(await fixture.target.isArmed()).toBe(false);
    expect(
      outcome.stateMachines.every(
        (machine) => machine.phase === MemberPhase.Idle,
      ),
    ).toBe(true);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
  });

  test("a reader that never answers ends the run within its budget: a typed abort naming the phase and the reader", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
    });
    // M3's reader never answers: the promise never settles.
    const silent = new TimedReader(
      fixture.members[2].reader,
      () => new Promise<SignedView>(() => undefined),
    );
    const members = [
      fixture.members[0],
      fixture.members[1],
      { ...fixture.members[2], reader: silent },
    ];
    const events: AresRunEvent[] = [];
    const run = new AresMigrationRun({
      config,
      members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      // One call may take 50 ms; the round, much longer.
      budgets: { portCallMs: 50, roundMs: 10_000 },
      invariantObserver: invariantGuard(),
      observer: (event) => {
        events.push(event);
      },
    });
    const started = Date.now();
    const outcome = await run.execute();
    // The run did not wait for the default ten minutes.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort");
    }
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("budget-exhausted");
    expect(outcome.members).toEqual(["M3"]);
    expect(outcome.detail).toBe(
      "the reader M3 of mock-source did not answer extractView within 50 ms (budget portCallMs)",
    );
    // The abort is the last event, and everything stays coherent.
    expect(events[events.length - 1]).toMatchObject({
      type: "aborted",
      phase: "consolidation",
      reason: "budget-exhausted",
      members: ["M3"],
    });
    expect(await fixture.target.isArmed()).toBe(false);
    expect(await fixture.target.activationCount()).toBe(0);
    expect(fixture.ledger.isFrozen).toBe(false);
    expect(
      outcome.stateMachines.every(
        (machine) => machine.phase === MemberPhase.Idle,
      ),
    ).toBe(true);
    // The views of M1 and M2 reached the run's log; the round ended before
    // they were verified, so the evidence holds none as accepted or
    // rejected. The silent reader signed nothing, and nobody is blamed.
    expect(outcome.evidence.acceptedViews).toEqual([]);
    expect(outcome.evidence.rejectedViews).toEqual([]);
    expect(outcome.evidence.configEndorsements).toHaveLength(3);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });

  test("a reader that answers within its budget is waited for, and the run commits", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
    });
    // M3 answers after 20 ms: within a call's budget of 50 ms.
    const slow = new TimedReader(
      fixture.members[2].reader,
      (honest) =>
        new Promise<SignedView>((resolve) =>
          setTimeout(() => resolve(honest), 20),
        ),
    );
    const members = [
      fixture.members[0],
      fixture.members[1],
      { ...fixture.members[2], reader: slow },
    ];
    const run = new AresMigrationRun({
      config,
      members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      budgets: { portCallMs: 50, roundMs: 500 },
      invariantObserver: invariantGuard(),
    });
    const outcome = committedOutcome(await run.execute());
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2", "M3"]);
  });

  test("a round ends with its budget too: calls that each answer in time, together, do not", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
    });
    // Every reader answers after 30 ms: within a call's budget of 50 ms, and
    // the second one lands after the round's 50 ms.
    const slow = (reader: ILedgerReader): ILedgerReader =>
      new TimedReader(
        reader,
        (honest) =>
          new Promise<SignedView>((resolve) =>
            setTimeout(() => resolve(honest), 30),
          ),
      );
    const run = new AresMigrationRun({
      config,
      members: fixture.members.map((member) => ({
        ...member,
        reader: slow(member.reader),
      })),
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      budgets: { portCallMs: 50, roundMs: 50 },
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort");
    }
    expect(outcome.reason).toBe("budget-exhausted");
    // The round's budget ran out under the second reader: some 20 ms were
    // left of it, under a call's 50 ms.
    expect(outcome.members).toEqual(["M2"]);
    expect(outcome.detail).toMatch(
      /^the reader M2 of mock-source did not answer extractView within ([1-9]|[1-2][0-9]) ms \(what was left of the extraction round's budget roundMs = 50 ms\)$/,
    );
  });

  test("an escrow that never answers a stage ends the run within the staging budget, naming the writer", async () => {
    const fixture = baseFixture();
    class SilentStageTarget extends InMemoryTargetLedger {
      public stage(): Promise<void> {
        return new Promise<void>(() => undefined);
      }
    }
    const target = new SilentStageTarget({
      ledgerId: "mock-target",
      committee: ["M1", "M2", "M3"],
      quorum: 2,
    });
    const run = new AresMigrationRun({
      config: baseConfig,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: target,
      budgets: { portCallMs: 50, roundMs: 500, stagingMs: 50 },
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort");
    }
    expect(outcome.phase).toBe("migration");
    expect(outcome.reason).toBe("budget-exhausted");
    // The leader writes: it answers for the escrow.
    expect(outcome.members).toEqual(["M1"]);
    expect(outcome.detail).toBe(
      "the escrow mock-target did not answer stage within 50 ms (what was left of the staging budget stagingMs = 50 ms)",
    );
    // The escrow answered the arms and nothing was committed.
    expect(await target.isArmed()).toBe(true);
    expect(await target.activationCount()).toBe(0);
    expect(fixture.ledger.isFrozen).toBe(false);
    expect(outcome.evidence.checkpoints).toEqual([]);
  });

  test("a source anchor that never answers ends the run within one call's budget, naming no member", async () => {
    const fixture = baseFixture();
    const silentAnchor: ISourceLedgerAnchor = {
      ledgerId: fixture.ledger.ledgerId,
      committedStateRootsAt: () =>
        new Promise<readonly string[]>(() => undefined),
    };
    const run = new AresMigrationRun({
      config: baseConfig,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: silentAnchor,
      targetLedger: fixture.target,
      budgets: { portCallMs: 50 },
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort");
    }
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("budget-exhausted");
    expect(outcome.members).toEqual([]);
    expect(outcome.detail).toBe(
      "the source anchor mock-source did not answer committedStateRootsAt within 50 ms (budget portCallMs)",
    );
  });

  test("a budget that is no positive number is a typed error before any protocol state", () => {
    const fixture = baseFixture();
    for (const budgets of [
      { portCallMs: 0 },
      { roundMs: -1 },
      { stagingMs: Number.NaN },
    ]) {
      expect(
        () =>
          new AresMigrationRun({
            config: baseConfig,
            members: fixture.members,
            pubKeyring: fixture.pubKeyring,
            sourceAnchor: fixture.ledger,
            targetLedger: fixture.target,
            budgets,
          }),
      ).toThrow(AresRunError);
    }
    // The defaults: ten minutes each.
    expect(DEFAULT_RUN_BUDGETS).toEqual({
      portCallMs: 600_000,
      roundMs: 600_000,
      stagingMs: 600_000,
    });
  });

  test("an unsupported fidelity level aborts with evidence (typed plan failure)", async () => {
    const fixture = baseFixture();
    const run = new AresMigrationRun({
      config: { ...baseConfig, fidelityLevel: "hist" },
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expectAborted(outcome);
    // No plan means no d* to endorse: the run stops before Migration, so the
    // escrow is never armed, staged, or committed.
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("plan-failed");
    expect(outcome.evidence.dStarDigest).toBeNull();
    expect(await fixture.target.isArmed()).toBe(false);
    expect(await fixture.target.isCommitted()).toBe(false);
    expect(await fixture.target.activationCount()).toBe(0);
    expect(await fixture.target.stagedEntries()).toEqual([]);
  });

  test("a refusal of the escrow during migration aborts with evidence, not a crash", async () => {
    const fixture = baseFixture();
    const faultyTarget = new DoubleCommitTarget({
      ledgerId: "mock-target",
      committee: ["M1", "M2", "M3"],
      quorum: 2,
    });
    const run = new AresMigrationRun({
      config: baseConfig,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: faultyTarget,
      // NOTE: no invariantObserver here - the double activation means the
      // target DID commit while the run records an abort, which is exactly
      // the catastrophe checkInvariants exists to flag; this test asserts
      // the typed, fail-closed abort of the orchestration instead.
    });
    let outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>;
    try {
      outcome = await run.execute();
    } catch (error) {
      throw new Error(`run crashed instead of aborting: ${String(error)}`);
    }
    expectAborted(outcome);
    expect(outcome.phase).toBe("migration");
    // The abort carries the name of the escrow's refusal.
    expect(outcome.reason).toBe("commit-refused:already-committed");
    expect(outcome.detail).toContain("already-committed");
    // The leader submits the commit, so the abort names it.
    expect(outcome.members).toEqual(["M1"]);
    expect(outcome.evidence.commitRecord).toBeNull();
    expect(outcome.evidence.checkpoints).toHaveLength(2);
    // The source was not decommissioned: the run did not get there.
    expect(fixture.ledger.isFrozen).toBe(false);
    // ... and the catastrophic state (a committed escrow behind an abort)
    // is what the invariant self-check flags.
    expect(await faultyTarget.isCommitted()).toBe(true);
    const catastrophic = await readEscrowSnapshot(faultyTarget);
    expect(() =>
      checkInvariants({
        config: baseConfig,
        evidence: outcome.evidence,
        pubKeyring: fixture.pubKeyring,
        escrow: catastrophic,
        stateMachines: outcome.stateMachines,
      }),
    ).toThrow(
      /committed flag \(true\) disagrees with the evidence commit record \(false\)/,
    );
  });

  test("happy path guardrailed: checkInvariants after every transition and at the outcome", async () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      visibility: { M2: { kind: "collection", name: "priv" } },
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "public-v1", k2: "shared-v2" },
      "priv",
      { k1: "private-v1", k2: "shared-v2" },
    );
    let transitions = 0;
    const run = new AresMigrationRun({
      config: baseConfig,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => {
        transitions += 1;
        checkInvariants(state); // throws on any violated paper invariant
      },
    });
    const outcome = await run.execute();
    expectCommitted(outcome);
    // One per transition: agreement, extraction, consolidation, the two
    // endorsement rounds, and the commit.
    expect(transitions).toBe(6);
    checkInvariants({
      config: baseConfig,
      evidence: outcome.evidence,
      pubKeyring: fixture.pubKeyring,
      escrow: await readEscrowSnapshot(fixture.target),
      stateMachines: outcome.stateMachines,
    });
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
  });

  test("checkInvariants detects tampered states (each invariant class)", async () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
    });
    seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
    const run = new AresMigrationRun({
      config: baseConfig,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
    });
    const outcome = await run.execute();
    expectCommitted(outcome);
    const state = {
      config: baseConfig,
      evidence: outcome.evidence,
      pubKeyring: fixture.pubKeyring,
      escrow: await readEscrowSnapshot(fixture.target),
      stateMachines: outcome.stateMachines,
    };

    // INV1: a tampered cfgDigest.
    expect(() =>
      checkInvariants({
        ...state,
        evidence: { ...outcome.evidence, cfgDigest: "f".repeat(64) },
      }),
    ).toThrow(AresInvariantViolationError);

    // ESCROW: an escrow whose committed flag disagrees with the evidence.
    const lyingEscrow = await readEscrowSnapshot(
      new InMemoryTargetLedger({
        ledgerId: "liar",
        committee: ["M1", "M2", "M3"],
        quorum: 2,
      }),
    );
    expect(() => checkInvariants({ ...state, escrow: lyingEscrow })).toThrow(
      AresInvariantViolationError,
    );

    // INV3: a consolidated view digest that Merge cannot reproduce.
    expect(() =>
      checkInvariants({
        ...state,
        evidence: {
          ...outcome.evidence,
          cStarDigest: "a".repeat(64),
          consolidatedView: outcome.consolidatedView,
        },
      }),
    ).toThrow(AresInvariantViolationError);

    // SM: a member left mid-phase on a committed run.
    const machine = outcome.stateMachines[0];
    expect(() =>
      checkInvariants({
        ...state,
        stateMachines: outcome.stateMachines.map((candidate) =>
          candidate === machine
            ? ({
                memberId: machine.memberId,
                phase: MemberPhase.Migrating,
                isActive: machine.isActive.bind(machine),
                transitions: machine.transitions,
              } as typeof machine)
            : candidate,
        ),
      }),
    ).toThrow(AresInvariantViolationError);
  });

  test("hostile cfg cutoff beyond the ledger height fails closed (coverage abort, no crash)", async () => {
    const fixture = baseFixture();
    const run = new AresMigrationRun({
      config: { ...baseConfig, cutoffHeight: 999 },
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expectAborted(outcome);
    expect(["extraction-failed", "merge-abort:incomplete-coverage"]).toContain(
      outcome.reason,
    );
    expect(await fixture.target.activationCount()).toBe(0);
  });
});
