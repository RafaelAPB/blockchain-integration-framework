/*
 * The judge on the escrow's evidence: d* recomputed from view* and the
 * configuration against the digest E_d endorses, every approval on the
 * escrow traced to a member that endorsed both digests, and the commit
 * record the writers submitted against the one the escrow holds. Each
 * check has its own blame label; a commit the escrow executed although its
 * own rules refuse it is a finding against the escrow, never a blame.
 *
 * The evidence of a committed run is taken apart one field at a time, the
 * way a fabricating writer, an escrow or a member would.
 */

import {
  AresInvariantViolationError,
  AresMigrationRun,
  Endorsement,
  EscrowSnapshot,
  EvidenceBundle,
  endorsementDigest,
  MemberPhase,
  MemberStateMachine,
  SignedView,
  buildMerkleTree,
  checkInvariants,
  escrowLabelOf,
  judgeBlame,
  judgeReport,
  judgeVerifiesBundle,
  readEscrowSnapshot,
  signDigestHex,
  viewHeaderDigest,
  viewOpeningDigest,
} from "../../../main/typescript/index";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

/** The state a committed run leaves, to take apart. */
interface CommittedState {
  readonly fixture: CommitteeFixture;
  readonly config: ReturnType<typeof makeConfig>;
  readonly evidence: EvidenceBundle;
  readonly escrow: EscrowSnapshot;
  readonly stateMachines: readonly MemberStateMachine[];
}

/** The committee of every run of this suite (Q_e = 3). */
const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3"];

/** A bytes32 label no honest record of this suite carries. */
const FOREIGN_LABEL = `0x${"99".repeat(32)}`;

/** The commit record the writers submit, and the one the escrow holds. */
type Submitted = NonNullable<EvidenceBundle["commitRecord"]>;
type Held = NonNullable<EvidenceBundle["escrowCommitRecord"]>;

function config(): ReturnType<typeof makeConfig> {
  return makeConfig({
    memberIds: [...MEMBER_IDS],
    quorumSize: 3,
  });
}

/** A committed 3-member run over a source of two public keys. */
async function committedState(): Promise<CommittedState> {
  const fixture = makeCommittee({ memberIds: MEMBER_IDS, quorumSize: 3 });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  const cfg = config();
  const outcome = await new AresMigrationRun({
    config: cfg,
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    invariantObserver: (state) => checkInvariants(state),
  }).execute();
  if (outcome.status !== "committed") {
    throw new Error(`fixture failed: ${outcome.reason} (${outcome.detail})`);
  }
  return {
    fixture,
    config: cfg,
    evidence: outcome.evidence,
    escrow: await readEscrowSnapshot(fixture.target),
    stateMachines: outcome.stateMachines,
  };
}

/** Sig_i(digest) of a committee member. */
function signedBy(
  state: CommittedState,
  memberId: string,
  digest: string,
): Endorsement {
  const keyPair = state.fixture.keyPairs[memberId];
  if (keyPair === undefined) {
    throw new Error(`fixture error: no key for ${memberId}`);
  }
  // The endorsement is bound to the run: it signs the digest under cfgDigest.
  return {
    memberId,
    signature: signDigestHex(
      endorsementDigest(state.evidence.cfgDigest, digest),
      keyPair.privateKey,
    ),
  };
}

/**
 * A second view of a member that is valid on its own: the view of k1 alone
 * (the honest one holds k1 and k2), signed by the member's own key.
 */
function secondHeaderViewOf(
  state: CommittedState,
  memberId: string,
): { readonly honest: SignedView; readonly second: SignedView } {
  const honest = state.evidence.acceptedViews.find(
    (view) => view.header.readerId === memberId,
  );
  const keyPair = state.fixture.keyPairs[memberId];
  if (honest === undefined || keyPair === undefined) {
    throw new Error(`fixture error: no view or key for ${memberId}`);
  }
  const k1 = honest.entries[0];
  if (k1 === undefined) {
    throw new Error("fixture error: the view holds no entry");
  }
  const header = {
    ...honest.header,
    viewRoot: buildMerkleTree([{ key: k1.key, value: k1.value }]).root,
    openingDigest: viewOpeningDigest([k1]),
  };
  return {
    honest,
    second: {
      header,
      signature: signDigestHex(viewHeaderDigest(header), keyPair.privateKey),
      entries: [k1],
    },
  };
}

/** A signature of a member over a header (what makes a header the member's own). */
function signatureOver(
  state: CommittedState,
  memberId: string,
  header: SignedView["header"],
): Uint8Array {
  const keyPair = state.fixture.keyPairs[memberId];
  if (keyPair === undefined) {
    throw new Error(`fixture error: no key for ${memberId}`);
  }
  return signDigestHex(viewHeaderDigest(header), keyPair.privateKey);
}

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

/** The commit record the writers submitted, and the one the escrow holds. */
function recordsOf(state: CommittedState): {
  readonly submitted: Submitted;
  readonly held: Held;
} {
  const { commitRecord, escrowCommitRecord } = state.evidence;
  if (commitRecord === null || escrowCommitRecord === null) {
    throw new Error("fixture error: a committed run carries both records");
  }
  return { submitted: commitRecord, held: escrowCommitRecord };
}

describe("The judge recomputes d* and checks the plan's endorsement", () => {
  test("the honest evidence verifies: d* recomputed, E_d valid, nobody blamed", async () => {
    const state = await committedState();
    const report = judgeReport(state.evidence, state.fixture.pubKeyring);
    expect(report.recompute.expectedDStar).toBe(state.evidence.dStarDigest);
    expect(report.recompute.expectedPlanSize).toBe(2);
    expect(report.recompute.expectedFinalCheckpoint).toBe(
      recordsOf(state).submitted.finalCheckpoint,
    );
    expect(report.blame).toEqual([]);
    expect(report.escrowFindings).toEqual([]);
    expect(judgeVerifiesBundle(state.evidence, state.fixture.pubKeyring)).toBe(
      true,
    );
  });

  test("plan-digest-mismatch: a quorum signing a digest that is not the plan's", async () => {
    const state = await committedState();
    // The whole committee validly signs another digest in place of d*, and
    // the records name it: everything is consistent but the plan.
    const foreign = "ab".repeat(32);
    const foreignEndorsements = MEMBER_IDS.map((memberId) =>
      signedBy(state, memberId, foreign),
    );
    const { submitted, held } = recordsOf(state);
    const tampered: EvidenceBundle = {
      ...state.evidence,
      dStarDigest: foreign,
      dStarEndorsements: foreignEndorsements,
      commitRecord: {
        ...submitted,
        dStar: escrowLabelOf(foreign),
        dStarEndorsements: foreignEndorsements,
      },
      escrowCommitRecord: { ...held, dStar: escrowLabelOf(foreign) },
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    // d* recomputes from view* and the configuration, and is not that digest.
    expect(report.recompute.expectedDStar).toBe(state.evidence.dStarDigest);
    // The leader's checkpoints count the batches of the plan that was
    // staged, not the digest the records name: they say so under its name.
    expect(report.artifactFindings).toEqual([
      {
        memberId: "M1",
        violations: ["plan-digest-mismatch", "checkpoint-plan-mismatch"],
      },
      { memberId: "M2", violations: ["plan-digest-mismatch"] },
      { memberId: "M3", violations: ["plan-digest-mismatch"] },
    ]);
    expect(report.predicates.checkpointIntegrity).toBe(false);
    expect(report.predicates.agreement).toBe(false);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifiesBundle(tampered, state.fixture.pubKeyring)).toBe(false);
  });

  test("plan-endorsement-invalid: an endorsement of d* that does not verify is a finding against nobody, in E_d as in the record", async () => {
    const state = await committedState();
    const { submitted } = recordsOf(state);
    const forged: Endorsement = {
      memberId: "Outsider",
      signature: new Uint8Array(64),
    };
    const inEd = judgeReport(
      {
        ...state.evidence,
        dStarEndorsements: [...state.evidence.dStarEndorsements, forged],
      },
      state.fixture.pubKeyring,
    );
    // The signature verifies under no key: anyone could have produced it in
    // any name, so it is a finding against nobody.
    expect(inEd.artifactFindings).toEqual([
      {
        memberId: "<unattributable>",
        violations: ["plan-endorsement-invalid"],
      },
    ]);
    // A valid quorum still stands: the run itself is not at fault.
    expect(inEd.predicates.endorsementDiscipline).toBe(true);

    // The record carries an endorsement of d* that does not verify.
    const carried = judgeReport(
      {
        ...state.evidence,
        commitRecord: {
          ...submitted,
          dStarEndorsements: [...submitted.dStarEndorsements, forged],
        },
      },
      state.fixture.pubKeyring,
    );
    expect(carried.artifactFindings).toEqual([
      {
        memberId: "<unattributable>",
        violations: ["plan-endorsement-invalid"],
      },
    ]);
    expect(carried.predicates.agreement).toBe(false);
    expect(carried.predicates.endorsementDiscipline).toBe(false);
    expect(
      judgeVerifiesBundle(
        {
          ...state.evidence,
          commitRecord: { ...submitted, dStarEndorsements: [forged] },
        },
        state.fixture.pubKeyring,
      ),
    ).toBe(false);
  });

  test("evidence endorsing a plan with no quorum on d* cannot verify", async () => {
    const state = await committedState();
    const { submitted } = recordsOf(state);
    // One endorsement of d* where the quorum is three.
    const short: EvidenceBundle = {
      ...state.evidence,
      dStarEndorsements: state.evidence.dStarEndorsements.slice(2),
      commitRecord: {
        ...submitted,
        dStarEndorsements: submitted.dStarEndorsements.slice(2),
      },
    };
    const report = judgeReport(short, state.fixture.pubKeyring);
    expect(report.predicates.agreement).toBe(false);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifiesBundle(short, state.fixture.pubKeyring)).toBe(false);
  });
});

describe("The judge checks every approval on the escrow", () => {
  test("approval-without-endorsement: an approver without a valid endorsement of both digests", async () => {
    const state = await committedState();
    const { submitted } = recordsOf(state);
    // Changed on 2026-12-05: before, the third member approved too, and it was
    // the approver whose endorsement of a digest was taken away; now the
    // approval round ends once the quorum is in, the third member is not an
    // approver, and the second member is the one whose endorsement is taken
    // away: it approved the pair, but its endorsement of d* is not in the
    // evidence.
    const withoutDStar: EvidenceBundle = {
      ...state.evidence,
      dStarEndorsements: state.evidence.dStarEndorsements.filter(
        (offer) => offer.memberId !== "M2",
      ),
      commitRecord: {
        ...submitted,
        dStarEndorsements: submitted.dStarEndorsements.filter(
          (offer) => offer.memberId !== "M2",
        ),
      },
    };
    const report = judgeReport(withoutDStar, state.fixture.pubKeyring);
    expect(report.blame).toEqual([]);
    expect(report.artifactFindings).toEqual([
      { memberId: "M2", violations: ["approval-without-endorsement"] },
    ]);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifiesBundle(withoutDStar, state.fixture.pubKeyring)).toBe(
      false,
    );

    // The same for c*.
    const withoutCStar: EvidenceBundle = {
      ...state.evidence,
      cStarEndorsements: state.evidence.cStarEndorsements.filter(
        (offer) => offer.memberId !== "M2",
      ),
      commitRecord: {
        ...submitted,
        cStarEndorsements: submitted.cStarEndorsements.filter(
          (offer) => offer.memberId !== "M2",
        ),
      },
    };
    expect(
      judgeReport(withoutCStar, state.fixture.pubKeyring).artifactFindings,
    ).toEqual([
      { memberId: "M2", violations: ["approval-without-endorsement"] },
    ]);
  });
});

describe("The judge holds the commit record against the escrow's", () => {
  test.each<
    readonly [
      string,
      (
        submitted: Submitted,
        held: Held,
      ) => Pick<EvidenceBundle, "commitRecord" | "escrowCommitRecord">,
    ]
  >([
    [
      "the submitted record carries another final checkpoint",
      (submitted, held) => ({
        commitRecord: { ...submitted, finalCheckpoint: `0x${"ee".repeat(32)}` },
        escrowCommitRecord: held,
      }),
    ],
    [
      "the escrow holds a record of another transaction count",
      (submitted, held) => ({
        commitRecord: submitted,
        escrowCommitRecord: { ...held, transactionCount: 5 },
      }),
    ],
    [
      "the escrow holds a record of another pair",
      (submitted, held) => ({
        commitRecord: submitted,
        escrowCommitRecord: { ...held, dStar: FOREIGN_LABEL },
      }),
    ],
    [
      "the escrow holds no record at all",
      (submitted) => ({ commitRecord: submitted, escrowCommitRecord: null }),
    ],
    [
      "the submitted record names another c*",
      (submitted, held) => ({
        commitRecord: { ...submitted, cStar: FOREIGN_LABEL },
        escrowCommitRecord: held,
      }),
    ],
  ] as const)("commit-record-mismatch: %s", async (_label, tamper) => {
    const state = await committedState();
    const { submitted, held } = recordsOf(state);
    const tampered: EvidenceBundle = {
      ...state.evidence,
      ...tamper(submitted, held),
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    // The record is the writers' submission and the escrow's holding; no
    // member signs either, so the mismatch is a finding against nobody.
    expect(report.artifactFindings).toEqual([
      { memberId: "<unattributable>", violations: ["commit-record-mismatch"] },
    ]);
    expect(report.predicates.agreement).toBe(false);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifiesBundle(tampered, state.fixture.pubKeyring)).toBe(false);
  });
});

describe("A commit the escrow had to refuse is a finding against the escrow", () => {
  test.each([
    [
      "commit-without-quorum",
      ["M1"],
      // Changed on 2026-12-05: before, the detail counted the approvals "a
      // member's key signed"; now the quorum is counted over the members of
      // the agreement record, and the detail says so.
      "the escrow executed the commit on 1 approvals of members of the agreement record that their keys signed, quorum 3",
    ],
    [
      "not-a-member",
      ["M1", "Outsider", "M2", "M3"],
      "Outsider approved the pair without being a member of the committee",
    ],
    [
      "already-approved",
      ["M1", "M1", "M2", "M3"],
      "M1 is recorded twice among the approvals",
    ],
  ] as const)(
    "%s: named as a finding, and blamed on nobody",
    async (violation, approvers, detail) => {
      const state = await committedState();
      const { held } = recordsOf(state);
      const tampered: EvidenceBundle = {
        ...state.evidence,
        escrowCommitRecord: { ...held, approvers: [...approvers] },
      };
      const report = judgeReport(tampered, state.fixture.pubKeyring);
      expect(report.escrowFindings).toEqual([{ violation, detail }]);
      // Agreement is broken by the escrow's commit; no member signed it.
      expect(report.predicates.agreement).toBe(false);
      expect(report.blame).toEqual([]);
      expect(judgeBlame(tampered, state.fixture.pubKeyring).size).toBe(0);
      expect(judgeVerifiesBundle(tampered, state.fixture.pubKeyring)).toBe(
        false,
      );
    },
  );

  test("the invariant self-check reports the finding over the escrow's own snapshot", async () => {
    const state = await committedState();
    const { held } = recordsOf(state);
    const forged = { ...held, approvers: ["M1"] };
    expect(
      violationsOf(() =>
        checkInvariants({
          config: state.config,
          evidence: { ...state.evidence, escrowCommitRecord: forged },
          pubKeyring: state.fixture.pubKeyring,
          escrow: { ...state.escrow, approvals: ["M1"], commitRecord: forged },
          stateMachines: state.stateMachines,
        }),
      ),
    ).toEqual([
      "ESCROW: the escrow committed on 1 approvals, quorum Q_e = 3",
      "JUDGE: the verdict over the committed run is not clean (agreement, completeness failed)",
      "ESCROW: the judge found a commit the escrow executed against its rules (commit-without-quorum)",
    ]);
  });
});

/** The evidence with one more rejected view: a second header a member published. */
function withRejectedView(
  state: CommittedState,
  view: SignedView,
): EvidenceBundle {
  return {
    ...state.evidence,
    rejectedViews: [
      ...state.evidence.rejectedViews,
      { view, reason: "duplicate-reader-view", detail: "second header" },
    ],
  };
}

describe("A member publishing two headers equivocates", () => {
  test("member-equivocation: two different headers, both under the member's own signature", async () => {
    const state = await committedState();
    const { honest, second } = secondHeaderViewOf(state, "M1");
    expect(viewHeaderDigest(second.header)).not.toBe(
      viewHeaderDigest(honest.header),
    );
    const tampered = withRejectedView(state, second);
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    // The second view is valid on its own: the member's fault is the
    // equivocation, and it is the only one.
    expect(report.blame).toEqual([{ memberId: "M1", violations: ["B2"] }]);
    expect(judgeVerifiesBundle(tampered, state.fixture.pubKeyring)).toBe(true);
  });

  test("a second header that is also a bad view is blamed for both", async () => {
    const state = await committedState();
    const { second } = secondHeaderViewOf(state, "M1");
    // The member signs a header whose view root its entries do not recompute.
    const header = { ...second.header, viewRoot: "ab".repeat(32) };
    const inconsistent: SignedView = {
      header,
      signature: signatureOver(state, "M1", header),
      entries: second.entries,
    };
    const report = judgeReport(
      withRejectedView(state, inconsistent),
      state.fixture.pubKeyring,
    );
    expect(report.artifactFindings).toEqual([
      {
        memberId: "M1",
        violations: [
          "submitted-invalid-view:view-root-mismatch",
          "member-equivocation",
        ],
      },
    ]);
  });

  test("a second header forged in a member's name is not that member's equivocation", async () => {
    const state = await committedState();
    const { second } = secondHeaderViewOf(state, "M1");
    // M2 signs a second header naming M1: M1 published one header only.
    const forged: SignedView = {
      ...second,
      signature: signatureOver(state, "M2", second.header),
    };
    const report = judgeReport(
      withRejectedView(state, forged),
      state.fixture.pubKeyring,
    );
    // The view is M2's: its key signs the header, whoever the header names.
    // It does not verify as M1's view, and M2's key now signs two different
    // headers: the forgery is also M2's equivocation.
    expect(report.artifactFindings).toEqual([
      {
        memberId: "M2",
        violations: [
          "submitted-invalid-view:invalid-signature",
          "member-equivocation",
        ],
      },
    ]);
    // M1 is blamed by nothing: it published one header under its own name.
    expect(JSON.stringify(report.blame)).not.toContain('"M1"');
  });

  test("the same header published again is a republication, not an equivocation", async () => {
    const state = await committedState();
    const { honest } = secondHeaderViewOf(state, "M1");
    const report = judgeReport(
      withRejectedView(state, { ...honest }),
      state.fixture.pubKeyring,
    );
    expect(report.blame).toEqual([]);
    expect(
      judgeVerifiesBundle(
        withRejectedView(state, { ...honest }),
        state.fixture.pubKeyring,
      ),
    ).toBe(true);
  });
});

/** The violations of the self-check over the state, under a forged escrow snapshot. */
function violationsUnder(
  state: CommittedState,
  escrow: Partial<typeof state.escrow>,
  evidence: EvidenceBundle = state.evidence,
): readonly string[] {
  return violationsOf(() =>
    checkInvariants({
      config: state.config,
      evidence,
      pubKeyring: state.fixture.pubKeyring,
      escrow: { ...state.escrow, ...escrow },
      stateMachines: state.stateMachines,
    }),
  );
}

describe("The invariant self-check reads the escrow's own snapshot", () => {
  test("the honest snapshot of a committed run holds every invariant", async () => {
    const state = await committedState();
    expect(() =>
      checkInvariants({
        config: state.config,
        evidence: state.evidence,
        pubKeyring: state.fixture.pubKeyring,
        escrow: state.escrow,
        stateMachines: state.stateMachines,
      }),
    ).not.toThrow();
  });

  test("approvals: below the quorum, recorded twice, or from outside the committee", async () => {
    const state = await committedState();
    expect(violationsUnder(state, { approvals: ["M1"] })).toContain(
      "ESCROW: the escrow committed on 1 approvals, quorum Q_e = 3",
    );
    expect(
      violationsUnder(state, { approvals: ["M1", "M1", "M2", "M3"] }),
    ).toContain("ESCROW: an approval is recorded twice on the escrow");
    expect(
      violationsUnder(state, { approvals: ["M1", "Outsider", "M2", "M3"] }),
    ).toContain(
      "I4: the escrow records an approval of Outsider, who is not in cfg.committee",
    );
  });

  test("the prepared pair is the endorsed (c*, d*)", async () => {
    const state = await committedState();
    expect(violationsUnder(state, { dStar: FOREIGN_LABEL })).toContain(
      "ESCROW: the escrow is prepared with a pair that is not the endorsed (c*, d*)",
    );
    expect(violationsUnder(state, { cStar: FOREIGN_LABEL })).toContain(
      "ESCROW: the escrow is prepared with a pair that is not the endorsed (c*, d*)",
    );
  });

  test("the record the escrow holds: its pair, its transaction count, the staged count", async () => {
    const state = await committedState();
    const { held } = recordsOf(state);
    expect(
      violationsUnder(state, {
        commitRecord: { ...held, dStar: FOREIGN_LABEL },
      }),
    ).toContain(
      "ESCROW: the commit record the escrow holds names a pair other than the one it is prepared with",
    );
    expect(
      violationsUnder(state, {
        commitRecord: { ...held, transactionCount: 5 },
      }),
    ).toContain(
      "ESCROW: the commit record the escrow holds counts 5 transactions, the plan has 2",
    );
    expect(violationsUnder(state, { commitRecord: null })).toContain(
      "ESCROW: committed escrow holds no commit record",
    );
    expect(violationsUnder(state, { stagedCount: 5 })).toContain(
      "ESCROW: staged count (5) disagrees with the staged transactions (2)",
    );
  });

  test("I4: no member is migrating without the quorum on both digests", async () => {
    const state = await committedState();
    const machine = state.stateMachines[0];
    if (machine === undefined) {
      throw new Error("fixture error: no state machine");
    }
    const migrating = {
      memberId: machine.memberId,
      phase: MemberPhase.Migrating,
      isActive: machine.isActive.bind(machine),
      transitions: machine.transitions,
    } as typeof machine;
    const stateMachines = [migrating, ...state.stateMachines.slice(1)];
    const check = (evidence: EvidenceBundle): readonly string[] =>
      violationsOf(() =>
        checkInvariants({
          config: state.config,
          evidence,
          pubKeyring: state.fixture.pubKeyring,
          escrow: state.escrow,
          stateMachines,
        }),
      );
    // Both lists hold the quorum: the migrating member breaks nothing.
    expect(check(state.evidence)).not.toContain(
      "I4: a member is migrating without a Q_e quorum of valid d* endorsements",
    );
    // E_d falls short: it does.
    expect(check({ ...state.evidence, dStarEndorsements: [] })).toContain(
      "I4: a member is migrating without a Q_e quorum of valid d* endorsements",
    );
    // E* falls short: it does.
    expect(check({ ...state.evidence, cStarEndorsements: [] })).toContain(
      "I4: a member is migrating without a Q_e quorum of valid c* endorsements",
    );
  });
});
