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
  AresConfigError,
  AresConfig,
  AresRunEvent,
  DEFAULT_RUN_BUDGETS,
  ILedgerReader,
  ISourceLedgerAnchor,
  MAX_PROOF_PATH_LENGTH,
  SignedView,
  acceptSignedView,
  checkInvariants,
  inMemoryOperationLog,
  judgeBlame,
  judgeReport,
  judgeVerifiesBundle,
  readEscrowSnapshot,
  migrationInvitation,
  sourceCommitmentView,
  signDigestHex,
  viewHeaderDigest,
  viewOpeningDigest,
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
    quorumSize: 3,
  });

  function baseFixture(memberIds = ["M1", "M2", "M3"]): CommitteeFixture {
    const fixture = makeCommittee({
      memberIds,
      quorumSize: 3,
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
      expect(await fixture.target.isPrepared()).toBe(false);
    }
  });

  test("a legacy runtime key must match the endorsed notary before Agreement starts", async () => {
    const fixture = baseFixture();
    const observer = jest.fn();
    const run = new AresMigrationRun({
      config: makeConfig({
        memberIds: baseConfig.committee,
        quorumSize: 3,
        proofFormat: "notarization",
        notary: fixture.keyPairs.M1,
      }),
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      notaryPublicKey: fixture.pubKeyring.M2,
      observer,
    });
    await expect(run.execute()).rejects.toThrow(AresConfigError);
    expect(observer).not.toHaveBeenCalled();
  });

  test("members left out of Agreement are listed as absent: the run proceeds with the agreement record", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3", "M4"],
      quorumSize: 3,
    });
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3", "M4"],
      quorumSize: 3,
    });
    seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      rounds: { configEndorsers: ["M1", "M2", "M3"] },
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    // Only the three members in the agreement record participate.
    expect(outcome.status).toBe("committed");
    if (outcome.status !== "committed") {
      throw new Error("expected the run to commit");
    }
    expect(
      outcome.evidence.configEndorsements.map((offer) => offer.memberId),
    ).toEqual(["M1", "M2", "M3"]);
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2", "M3"]);
    expect(
      outcome.stateMachines.map((machine) => [machine.memberId, machine.phase]),
    ).toEqual([
      ["M1", MemberPhase.Committed],
      ["M2", MemberPhase.Committed],
      ["M3", MemberPhase.Committed],
      ["M4", MemberPhase.Idle],
    ]);
    expect(await fixture.target.activationCount()).toBe(1);
    expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
      true,
    );
  });

  test("a reader exception during extraction aborts the run", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
    });
    const fixture = baseFixture();
    const failed = {
      ...fixture.members[2],
      reader: new ByzantineReader(fixture.members[2].reader, () => {
        throw new Error("withheld");
      }),
    };
    const run = new AresMigrationRun({
      config,
      members: [fixture.members[0], fixture.members[1], failed],
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expectAborted(outcome);
    expect(outcome.reason).toBe("extraction-failed");
    expect(outcome.members).toEqual(["M3"]);
    expect(await fixture.target.activationCount()).toBe(0);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });

  test("a view of a member outside the agreement record is refused, kept as evidence, and never merged", async () => {
    const memberIds = ["M1", "M2", "M3", "M4"];
    const fixture = baseFixture(memberIds);
    const config = makeConfig({
      memberIds,
      quorumSize: 3,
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
      rounds: { configEndorsers: ["M1", "M2", "M4"] },
      injectedViews: [injected],
      invariantObserver: invariantGuard(),
    });
    const outcome = committedOutcome(await run.execute());
    // The log refused it: the merge used the views of the agreement only.
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2", "M4"]);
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
    expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
      true,
    );
  });

  test("a member whose endorsement of the configuration does not verify is outside the agreement: the run proceeds without it", async () => {
    const memberIds = ["M1", "M2", "M3", "M4"];
    const fixture = baseFixture(memberIds);
    const run = new AresMigrationRun({
      config: makeConfig({ memberIds, quorumSize: 3 }),
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      // All four answer the agreement round; M3 signs another digest.
      configEndorsementDigests: { M3: "ab".repeat(32) },
      invariantObserver: invariantGuard(),
    });
    const outcome = committedOutcome(await run.execute());
    // The agreement record holds the four endorsements, one of which
    // verifies under no configuration of this run.
    expect(
      outcome.evidence.configEndorsements.map((offer) => offer.memberId),
    ).toEqual(memberIds);
    // Changed on 2026-12-05. Before, M3 stayed in the run until the
    // extraction: its reader was called, and the view it signed was refused
    // by the log (`reader-outside-agreement`), kept as a rejected view. A
    // member excluded at the agreement round is idle for the whole run now:
    // it is never called, so there is no view of it, refused or not.
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2", "M4"]);
    expect(outcome.evidence.rejectedViews).toEqual([]);
    expect(
      outcome.stateMachines.map((machine) => [machine.memberId, machine.phase]),
    ).toEqual([
      ["M1", MemberPhase.Committed],
      ["M2", MemberPhase.Committed],
      ["M3", MemberPhase.Idle],
      ["M4", MemberPhase.Committed],
    ]);
    // Nobody is blamed: the evidence shows M3 agreed to nothing it signed for.
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
    expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
      true,
    );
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
        quorumSize: 3,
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
      // The malformed submission never enters the closure. The other
      // readers cover the scope, so their views suffice for a commit.
      const outcome = committedOutcome(await run.execute());
      expect(
        outcome.evidence.acceptedViews.map((v) => v.header.readerId),
      ).toEqual(["M1", "M2"]);
      // These bytes were changed under M3's *unchanged* signed header.
      // Its signature authenticates the original proof, not this malformed
      // transport payload.
      expect(outcome.evidence.rejectedViews).toHaveLength(1);
      expect(outcome.evidence.rejectedViews[0]?.reason).toBe("malformed-view");
      const rejected = outcome.evidence.rejectedViews[0].view;
      expect(viewOpeningDigest(rejected.entries)).not.toBe(
        rejected.header.openingDigest,
      );
      expect([...judgeBlame(outcome.evidence, fixture.pubKeyring)]).toEqual([]);
    },
  );

  test("an inclusion proof path longer than 64 levels is refused before a single hash of it is computed", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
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
    const entries = honest.entries.map((entry, index) =>
      index === 0
        ? {
            ...entry,
            proof: {
              ...entry.proof,
              path: Array.from({ length: MAX_PROOF_PATH_LENGTH }, () => node),
            },
          }
        : entry,
    );
    const header = {
      ...honest.header,
      openingDigest: viewOpeningDigest(entries),
    };
    const atCap: SignedView = {
      entries,
      header,
      signature: signDigestHex(
        viewHeaderDigest(header),
        fixture.keyPairs.M1.privateKey,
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
    const inputs = {
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      confirmationBufferDepth: 2,
      budgets: { portCallMs: 40 },
    };
    const config = makeConfig(inputs);
    const fixture = makeCommittee(inputs);
    seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
    // The source is one block past nothing: its height is the cut-off height.
    expect(fixture.ledger.currentHeight).toBe(config.cutoffHeight);
    await expect(fixture.members[0].reader.extractView(config)).rejects.toThrow(
      AresExtractionError,
    );
    await expect(fixture.members[0].reader.extractView(config)).rejects.toThrow(
      /confirmation buffer of 2/,
    );
    // Each expired reader is absent. Without coverage, the run cannot prepare.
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
    expect(outcome.reason).toBe("merge-abort:incomplete-coverage");
    expect(await fixture.target.isPrepared()).toBe(false);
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
    expect(await fixture.target.isPrepared()).toBe(false);
    expect(
      outcome.stateMachines.every(
        (machine) => machine.phase === MemberPhase.Idle,
      ),
    ).toBe(true);
    expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
      true,
    );
  });

  test("a reader that never answers costs its budget and no more: the member is absent, and the run commits without its view", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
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
    const { operations, log } = inMemoryOperationLog("silent-reader");
    const run = new AresMigrationRun({
      config: { ...config, budgets: { portCallMs: 50, roundMs: 10_000 } },
      members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
      operationLog: log,
      observer: (event) => {
        events.push(event);
      },
    });
    const started = Date.now();
    const outcome = committedOutcome(await run.execute());
    // The run did not wait for the default ten minutes.
    expect(Date.now() - started).toBeLessThan(5_000);
    // Changed on 2026-12-05. Before, the silent reader ended the run with
    // the abort `budget-exhausted`, naming M3 and the phase. A call that
    // stays silent costs its budget now and no more: the member is recorded
    // as absent, the round goes on, and the merge decides with the views the
    // log holds. The views of M1 and M2 cover the scope.
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2"]);
    expect(outcome.evidence.rejectedViews).toEqual([]);
    expect(outcome.evidence.configEndorsements).toHaveLength(3);
    // The round says who was absent, and so does the log: by the line of the
    // call, and by the event.
    expect(events.filter((event) => event.type === "member-absent")).toEqual([
      {
        type: "member-absent",
        round: "extraction",
        memberId: "M3",
        budgetMs: 50,
      },
    ]);
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "reader-call",
          method: "extractView",
          member: "M3",
          outcome: "expired",
        }),
      ]),
    );
    // The member remains in the run and participates in the escrow rounds.
    expect(outcome.evidence.attendance).toEqual([
      { round: "extraction", ended: "members", absent: ["M3"], pending: [] },
      { round: "prepare", ended: "members", absent: [], pending: [] },
      { round: "approval", ended: "members", absent: [], pending: [] },
    ]);
    expect(outcome.stateMachines.map((machine) => machine.phase)).toEqual([
      MemberPhase.Committed,
      MemberPhase.Committed,
      MemberPhase.Committed,
    ]);
    expect(await fixture.target.activationCount()).toBe(1);
    // Nobody is blamed: the silent reader signed nothing. The verifier
    // reports the extraction absence; M3 answered in both escrow rounds.
    const report = judgeReport(outcome.evidence, fixture.pubKeyring);
    expect(report.blame).toEqual([]);
    expect(report.unattributedFindings).toEqual([
      {
        violation: "member-absent",
        detail:
          "M3 was absent when the extraction round ended: its call stayed silent",
      },
    ]);
    expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
      true,
    );
  });

  test("a reader that answers within its budget is waited for, and the run commits", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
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
      config: { ...config, budgets: { portCallMs: 50, roundMs: 500 } },
      members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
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
      quorumSize: 3,
    });
    // Every staging call of the escrow answers after 30 ms: within a call's
    // budget of 50 ms, and the second one lands after the staging's 50 ms.
    const target = fixture.target;
    const stage = target.stage.bind(target);
    jest.spyOn(target, "stage").mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      return stage(...args);
    });
    const run = new AresMigrationRun({
      config: {
        ...config,
        budgets: { portCallMs: 50, roundMs: 50, stagingMs: 50 },
      },
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: target,
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort");
    }
    expect(outcome.reason).toBe("budget-exhausted");
    expect(outcome.phase).toBe("migration");
    // The leader writes: it answers for the escrow.
    expect(outcome.members).toEqual(["M1"]);
    // Changed on 2026-12-05, twice over. The round is the staging now, not
    // the extraction: the extraction no longer ends the run on its budget,
    // it does without the views it could not reach. And the reading is
    // independent of the load of the machine: the staging's budget ran out
    // under the second call, which either got what was left of it - at most
    // 29 ms, and at least 1 - or got nothing, when the first call answered
    // so late under load that nothing was left: then the call is not made.
    // No abort ever carries a negative duration.
    expect(outcome.detail).toMatch(
      /^(the escrow mock-target did not answer stage within ([1-9]|[1-2][0-9]) ms \(what was left of the staging budget stagingMs = 50 ms\)|the escrow mock-target was not called for stage: the staging budget stagingMs = 50 ms was spent before the call)$/,
    );
    expect(outcome.detail).not.toMatch(/-\d/);
    // Nothing was committed.
    expect(await target.activationCount()).toBe(0);
    expect(fixture.ledger.isFrozen).toBe(false);
  });

  test("an escrow that never answers a stage ends the run within the staging budget, naming the writer", async () => {
    const fixture = baseFixture();
    const target = fixture.target;
    jest
      .spyOn(target, "stage")
      .mockImplementation(() => new Promise<void>(() => undefined));
    const run = new AresMigrationRun({
      config: {
        ...baseConfig,
        budgets: { portCallMs: 50, roundMs: 500, stagingMs: 50 },
      },
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: target,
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
    // The escrow answered the prepares and nothing was committed.
    expect(await target.isPrepared()).toBe(true);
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
      config: { ...baseConfig, budgets: { portCallMs: 50 } },
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: silentAnchor,
      targetLedger: fixture.target,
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
            config: { ...baseConfig, budgets },
            members: fixture.members,
            pubKeyring: fixture.pubKeyring,
            sourceAnchor: fixture.ledger,
            targetLedger: fixture.target,
          }),
      ).toThrow(AresConfigError);
    }
    // The defaults: ten minutes each.
    expect(DEFAULT_RUN_BUDGETS).toEqual({
      portCallMs: 600_000,
      roundMs: 600_000,
      stagingMs: 600_000,
    });
  });

  test("an unsupported migration granularity aborts with evidence (typed plan failure)", async () => {
    const fixture = baseFixture();
    const config = makeConfig({
      memberIds: baseConfig.committee,
      quorumSize: 3,
      migrationGranularity: "full",
    });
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
      invariantObserver: invariantGuard(),
    });
    const outcome = await run.execute();
    expectAborted(outcome);
    // No plan means no d* to endorse: the run stops before Migration, so the
    // escrow is never prepared, staged, or committed.
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("plan-failed");
    expect(outcome.evidence.dStarDigest).toBeNull();
    expect(await fixture.target.isPrepared()).toBe(false);
    expect(await fixture.target.isCommitted()).toBe(false);
    expect(await fixture.target.activationCount()).toBe(0);
    expect(await fixture.target.stagedEntries()).toEqual([]);
  });

  test("a refusal of the escrow during migration aborts with evidence, not a crash", async () => {
    const fixture = baseFixture();
    const faultyTarget = new DoubleCommitTarget({
      ledgerId: "mock-target",
      committee: ["M1", "M2", "M3"],
      quorum: 3,
      controllerKeys: Object.fromEntries(
        baseConfig.targetKeyBindings!.map((b) => [b.memberId, b.targetKey]),
      ),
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
      quorumSize: 3,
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
    expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
      true,
    );
  });

  test("checkInvariants detects tampered states (each invariant class)", async () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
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

    // I1: a tampered cfgDigest.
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
        quorum: 3,
      }),
    );
    expect(() => checkInvariants({ ...state, escrow: lyingEscrow })).toThrow(
      AresInvariantViolationError,
    );

    // I4: a consolidated view digest that Merge cannot reproduce.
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
    const inputs = {
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      cutoffHeight: 999,
      budgets: { roundMs: 50 },
    };
    const fixture = makeCommittee(inputs);
    const run = new AresMigrationRun({
      config: makeConfig(inputs),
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

/**
 * The monotonic clock of the run's deadlines. The test moves it where the machine
 * would be slow - between two calls - without a sleep, so the reading is
 * the same on a machine under load.
 */
describe("A round whose budget is spent before a call", () => {
  const BUSY_FOR_MS = 60;
  const ROUND_MS = 50;
  let clock: { now: number };

  beforeEach(() => {
    clock = { now: 1_000_000 };
    jest.spyOn(performance, "now").mockImplementation(() => clock.now);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** A reader that, right after its first call, lets the machine be busy for a while. */
  function readerBusyAfter(
    base: ILedgerReader,
    calls: string[],
  ): ILedgerReader {
    return {
      readerId: base.readerId,
      sourceLedgerId: base.sourceLedgerId,
      extractView: async (cfg) => {
        calls.push(base.readerId);
        const view = await base.extractView(cfg);
        if (calls.length === 1) {
          clock.now += BUSY_FOR_MS;
        }
        return view;
      },
    };
  }

  /**
   * An escrow that, right after its first call to `busyAfter`, lets the
   * machine be busy for a while. `calls` receives the member each call to
   * prepare or to approve was in the name of, and `stage` for each staging
   * call.
   */
  function escrowBusyAfter(
    busyAfter: "prepare" | "approve" | "isStaged",
    calls: string[],
  ): ITargetLedger {
    const base = makeTarget(["M1", "M2", "M3"], 3);
    let busyCalls = 0;
    const watched = new Set<string>([
      "prepare",
      "approve",
      "stage",
      "isStaged",
    ]);
    return new Proxy(base, {
      get(escrow, property, receiver) {
        if (typeof property !== "string" || !watched.has(property)) {
          return Reflect.get(escrow, property, receiver);
        }
        return async (...args: unknown[]) => {
          if (property === "prepare" || property === "approve") {
            calls.push(String(args[0]));
          } else if (property === "stage") {
            calls.push("stage");
          }
          const result = await Reflect.apply(
            Reflect.get(escrow, property, escrow),
            escrow,
            args,
          );
          if (property === busyAfter) {
            busyCalls += 1;
            if (busyCalls === 1) {
              clock.now += BUSY_FOR_MS;
            }
          }
          return result;
        };
      },
    });
  }

  /**
   * Nothing of what a run reports carries a negative duration: no field of
   * an event and none of a line of the log that names a number of
   * milliseconds is below zero. The detail of an abort is read by the test
   * itself, word for word.
   */
  function expectNoNegativeDuration(
    events: readonly AresRunEvent[],
    operations: readonly unknown[],
  ): void {
    const durationsOf = (value: unknown, field = ""): number[] =>
      typeof value === "number"
        ? field.endsWith("Ms")
          ? [value]
          : []
        : value !== null && typeof value === "object"
          ? Object.entries(value).flatMap(([name, inner]) =>
              durationsOf(inner, name),
            )
          : [];
    for (const duration of [...events, ...operations].flatMap((item) =>
      durationsOf(item),
    )) {
      expect(duration).toBeGreaterThanOrEqual(0);
    }
  }

  function configOf(): AresConfig {
    return makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
    });
  }

  /** The committee of three, its source seeded with the two keys of the scope. */
  function fixtureOf(): CommitteeFixture {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
    });
    seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
    return fixture;
  }

  test.each([
    [
      "prepare",
      "the preparing round ended on its budget (roundMs = 50 ms) with 1 of its quorum 3 prepared; not called: M2, M3",
    ],
    [
      "approve",
      "the approval round ended on its budget (roundMs = 50 ms) with 1 of its quorum 3 approved; not called: M2, M3",
    ],
  ] as const)(
    "the %s round: the call after the one the machine was slow after is not made, and the run aborts with budget-exhausted",
    async (method, detail) => {
      const fixture = fixtureOf();
      const calls: string[] = [];
      const events: AresRunEvent[] = [];
      const { log, operations } = inMemoryOperationLog(`spent-${method}`);
      const run = new AresMigrationRun({
        config: {
          ...configOf(),
          budgets: { portCallMs: ROUND_MS, roundMs: ROUND_MS },
        },
        members: fixture.members,
        pubKeyring: fixture.pubKeyring,
        sourceAnchor: fixture.ledger,
        targetLedger: escrowBusyAfter(method, calls),
        invariantObserver: invariantGuard(),
        operationLog: log,
        observer: (event) => {
          events.push(event);
        },
      });
      const outcome = await run.execute();
      expect(outcome.status).toBe("aborted");
      if (outcome.status !== "aborted") {
        throw new Error("expected the run to abort");
      }
      // Only the first member of the round was called: the round had nothing
      // left for the second, and did not call it. What comes before the
      // approval round is the preparing of its quorum and the staging.
      expect(calls).toEqual(
        method === "prepare"
          ? ["M1"]
          : ["M1", "M2", "M3", "stage", "stage", "M1"],
      );
      expect(outcome.phase).toBe("migration");
      expect(outcome.reason).toBe("budget-exhausted");
      // No member stayed silent: none is named.
      expect(outcome.members).toEqual([]);
      // The abort names the round and its budget, and no duration at all: there was no call to time.
      expect(outcome.detail).toBe(detail);
      expectNoNegativeDuration(events, operations);
      // No line of the log reports a call that was not made.
      expect(
        operations.filter(
          (operation) =>
            operation.kind === "escrow-call" && operation.method === method,
        ),
      ).toHaveLength(1);
      expect(await fixture.target.activationCount()).toBe(0);
    },
  );

  test("the staging: the call after the one the machine was slow after is not made, and the run aborts with budget-exhausted", async () => {
    const fixture = fixtureOf();
    const calls: string[] = [];
    const events: AresRunEvent[] = [];
    const { log, operations } = inMemoryOperationLog("spent-stage");
    const target = escrowBusyAfter("isStaged", calls);
    const run = new AresMigrationRun({
      config: {
        ...configOf(),
        budgets: { portCallMs: ROUND_MS, roundMs: 10_000, stagingMs: ROUND_MS },
      },
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: target,
      invariantObserver: invariantGuard(),
      operationLog: log,
      observer: (event) => {
        events.push(event);
      },
    });
    const outcome = await run.execute();
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort");
    }
    // The quorum prepared, one transaction was sent and one read answered,
    // and then the machine was busy past the staging's budget: the staging
    // call for the next layer was not made.
    expect(calls).toEqual(["M1", "M2", "M3", "stage"]);
    expect(outcome.phase).toBe("migration");
    expect(outcome.reason).toBe("budget-exhausted");
    // The leader writes: it answers for the escrow.
    expect(outcome.members).toEqual(["M1"]);
    expect(outcome.detail).toBe(
      "the escrow mock-target was not called for stage: the staging budget stagingMs = 50 ms was spent before the call",
    );
    expectNoNegativeDuration(events, operations);
    expect(
      operations.filter(
        (operation) =>
          operation.kind === "escrow-call" && operation.method === "stage",
      ),
    ).toHaveLength(1);
    expect(await target.activationCount()).toBe(0);
    expect(fixture.ledger.isFrozen).toBe(false);
  });

  test("the extraction: the member after the one the machine was slow after is not called, is recorded as pending, and the run does without its view", async () => {
    const fixture = fixtureOf();
    const calls: string[] = [];
    const events: AresRunEvent[] = [];
    const { log, operations } = inMemoryOperationLog("spent-extraction");
    const run = new AresMigrationRun({
      config: {
        ...configOf(),
        budgets: { portCallMs: ROUND_MS, roundMs: ROUND_MS },
      },
      members: fixture.members.map((member) => ({
        ...member,
        reader: readerBusyAfter(member.reader, calls),
      })),
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: invariantGuard(),
      operationLog: log,
      observer: (event) => {
        events.push(event);
      },
    });
    const outcome = await run.execute();
    expectAborted(outcome);
    // The first reader signed, but no time remained to deliver its opening.
    // The other readers are pending; a header alone cannot cover the scope.
    expect(outcome.reason).toBe("view-unavailable");
    expect(calls).toEqual(["M1"]);
    expect(outcome.evidence.attendance).toEqual([
      {
        round: "extraction",
        ended: "budget",
        absent: [],
        pending: ["M2", "M3"],
      },
    ]);
    expect(outcome.evidence.acceptedViews).toEqual([]);
    expect(events.filter((event) => event.type === "member-absent")).toEqual(
      [],
    );
    expectNoNegativeDuration(events, operations);
  });
});
