/*
 * The judge on signed artifacts: blame follows signatures, and only what a
 * member's key signed can be held against it. Every test asserts the exact
 * set of members blamed.
 *
 *  - a double endorsement of a conflict is proved against the members whose
 *    signatures verify over EVERY distinct record (the intersection), never
 *    against a member that signed one of them;
 *  - an approval on the escrow is attributed to a member by its signature
 *    over the approval of the run: without it a name is a finding against
 *    nobody (approval-unattributed), with it and without the endorsements
 *    it is the member's (approval-without-endorsement);
 *  - a decision record resolves a conflict only with a quorum that
 *    re-verifies over its own digest;
 *  - a checkpoint is one per layer index: a duplicate is its signer's, and
 *    a gap fails integrity;
 *  - an unreproducible c* is the endorsers' doing only when a conflict
 *    stayed unresolved; truncated evidence binds nobody;
 *  - missing evidence (no delivered state, no escrow record) is not sound;
 *  - the self-check of a committed run reads the delivered state against
 *    the consolidated view under the identity map, and needs a clean verdict.
 */

import {
  AresInvariantViolationError,
  AresMigrationRun,
  Endorsement,
  EscrowSnapshot,
  EvidenceBundle,
  MemberStateMachine,
  approvalDigest,
  buildPlanWithDigest,
  checkpointRecordDigest,
  checkInvariants,
  decisionRecordDigest,
  endorsementDigest,
  judgeReport,
  judgeVerifies,
  readEscrowSnapshot,
  signDigestHex,
  targetKeyOf,
  verifyDigestHex,
} from "../../../main/typescript/index";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

/** The committee of every run of this suite (crash-only, f = 1, Q_e = 2). */
const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3"];

/** The state a committed run leaves, to take apart. */
interface CommittedState {
  readonly fixture: CommitteeFixture;
  readonly config: ReturnType<typeof makeConfig>;
  readonly evidence: EvidenceBundle;
  readonly escrow: EscrowSnapshot;
  readonly stateMachines: readonly MemberStateMachine[];
}

/** The configuration of a run of this suite. */
function configOf(overrides: Partial<ReturnType<typeof makeConfig>> = {}) {
  return {
    ...makeConfig({
      memberIds: [...MEMBER_IDS],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
    }),
    ...overrides,
  };
}

/** A 3-member committee over a source of two public keys. */
function publicFixture(): CommitteeFixture {
  const fixture = makeCommittee({ memberIds: MEMBER_IDS, quorumSize: 2 });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  return fixture;
}

/**
 * A 3-member committee over a source whose public state and a private
 * collection disagree on k1: M2 reads the collection, the decision record
 * resolves the conflict.
 */
function conflictedFixture(): CommitteeFixture {
  const fixture = makeCommittee({
    memberIds: MEMBER_IDS,
    quorumSize: 2,
    visibility: { M2: { kind: "collection", name: "priv" } },
  });
  seedWithPrivateCollection(
    fixture.ledger,
    { k1: "public-v1", k2: "shared-v2" },
    "priv",
    { k1: "private-v1", k2: "shared-v2" },
  );
  return fixture;
}

/** Executes a guarded run over the fixture and returns what it left. */
async function committedStateOver(
  fixture: CommitteeFixture,
  config: ReturnType<typeof makeConfig> = configOf(),
): Promise<CommittedState> {
  const outcome = await new AresMigrationRun({
    config,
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
    config,
    evidence: outcome.evidence,
    escrow: await readEscrowSnapshot(fixture.target),
    stateMachines: outcome.stateMachines,
  };
}

/** The state of a committed run over the public source. */
function committedState(): Promise<CommittedState> {
  return committedStateOver(publicFixture());
}

/** The state of a committed run over the conflicted source. */
function conflictedState(): Promise<CommittedState> {
  return committedStateOver(conflictedFixture());
}

/** The endorsement of `digest` that the key of `memberId` signs, in the run of the state. */
function signedBy(
  state: CommittedState,
  memberId: string,
  digest: string,
): Endorsement {
  const keyPair = state.fixture.keyPairs[memberId];
  if (keyPair === undefined) {
    throw new Error(`fixture error: no key for ${memberId}`);
  }
  return {
    memberId,
    signature: signDigestHex(
      endorsementDigest(state.evidence.cfgDigest, digest),
      keyPair.privateKey,
    ),
  };
}

/** An endorsement that verifies under no key. */
function garbage(memberId: string): Endorsement {
  return { memberId, signature: new Uint8Array(64) };
}

/** The members the judge blames, and their labels, as `member: labels`. */
function blameOf(state: CommittedState, evidence: EvidenceBundle): string[] {
  return judgeReport(evidence, state.fixture.pubKeyring)
    .blame.map((entry) => `${entry.memberId}: ${entry.violations.join(", ")}`)
    .sort();
}

/** The members the judge blames (nobody included when it blames nobody). */
function blamedOf(
  state: CommittedState,
  evidence: EvidenceBundle,
): readonly string[] {
  return judgeReport(evidence, state.fixture.pubKeyring).blame.map(
    (entry) => entry.memberId,
  );
}

/** The labels the judge names, whoever it names them against. */
function labelsOf(
  state: CommittedState,
  evidence: EvidenceBundle,
): readonly string[] {
  return judgeReport(evidence, state.fixture.pubKeyring).blame.flatMap(
    (entry) => entry.violations,
  );
}

/** The findings the judge records against nobody. */
function findingsOf(
  state: CommittedState,
  evidence: EvidenceBundle,
): readonly string[] {
  return judgeReport(
    evidence,
    state.fixture.pubKeyring,
  ).unattributedFindings.map((finding) => finding.violation);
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

/** Runs the self-check over the state, under a replaced evidence or escrow snapshot. */
function check(
  state: CommittedState,
  replaced: Partial<{ evidence: EvidenceBundle; escrow: EscrowSnapshot }> = {},
): void {
  checkInvariants({
    config: state.config,
    evidence: replaced.evidence ?? state.evidence,
    pubKeyring: state.fixture.pubKeyring,
    escrow: replaced.escrow ?? state.escrow,
    stateMachines: state.stateMachines,
  });
}

describe("V1: a double endorsement is the intersection of the signers", () => {
  test("only the members whose signatures verify over every distinct record are blamed, exactly them", async () => {
    const state = await conflictedState();
    const original = state.evidence.decisions[0];
    if (original === undefined) {
      throw new Error("fixture error: one endorsed decision expected");
    }
    // The rival record is the other candidate of the conflict.
    const rival = {
      ...original,
      record: {
        ...original.record,
        chosenReaderId: "M2",
        chosenValue: "private-v1",
      },
    };
    const rivalDigest = decisionRecordDigest(rival.record);
    expect(rivalDigest).not.toBe(decisionRecordDigest(original.record));
    // M1 and M2 sign both records; M3 signs the original only.
    const tampered: EvidenceBundle = {
      ...state.evidence,
      decisions: [
        original,
        {
          ...rival,
          endorsements: [
            signedBy(state, "M1", rivalDigest),
            signedBy(state, "M2", rivalDigest),
          ],
        },
      ],
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    const double = report.blame
      .filter((entry) =>
        entry.violations.includes("double-endorsed-conflict-decision"),
      )
      .map((entry) => entry.memberId);
    expect(double).toEqual(["M1", "M2"]);
    // Two endorsed decisions for one conflict leave the merge without a
    // view, so the checkpoints have nothing to be checked against: that is
    // their recorder's. M3 is blamed for nothing at all: it endorsed one
    // decision, which is its right.
    expect(blameOf(state, tampered)).toEqual([
      "M1: double-endorsed-conflict-decision, checkpoint-without-consolidated-view",
      "M2: double-endorsed-conflict-decision",
    ]);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
  });

  test("a member that signed one record and a forged endorsement on the other is not a double endorser", async () => {
    const state = await conflictedState();
    const original = state.evidence.decisions[0];
    if (original === undefined) {
      throw new Error("fixture error: one endorsed decision expected");
    }
    const rival = {
      ...original,
      record: { ...original.record, chosenValue: "private-v1" },
    };
    const rivalDigest = decisionRecordDigest(rival.record);
    const tampered: EvidenceBundle = {
      ...state.evidence,
      decisions: [
        original,
        // M3 appears on both lists, but its "signature" on the rival verifies under no key.
        {
          ...rival,
          endorsements: [signedBy(state, "M1", rivalDigest), garbage("M3")],
        },
      ],
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(
      report.blame
        .filter((entry) =>
          entry.violations.includes("double-endorsed-conflict-decision"),
        )
        .map((entry) => entry.memberId),
    ).toEqual(["M1"]);
    expect(blamedOf(state, tampered)).not.toContain("M3");
  });

  test("a rival record carrying the original's endorsements proves nothing against anyone", async () => {
    const state = await conflictedState();
    const original = state.evidence.decisions[0];
    if (original === undefined) {
      throw new Error("fixture error: one endorsed decision expected");
    }
    const tampered: EvidenceBundle = {
      ...state.evidence,
      decisions: [
        original,
        {
          ...original,
          record: { ...original.record, chosenValue: "private-v1" },
        },
      ],
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(
      report.blame.filter((entry) =>
        entry.violations.includes("double-endorsed-conflict-decision"),
      ),
    ).toEqual([]);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
  });
});

/** The approval of the pair by `memberId`, signed for the run `cfgDigest`. */
function approvalOf(
  state: CommittedState,
  memberId: string,
  cfgDigest: string = state.evidence.cfgDigest,
): Endorsement {
  const keyPair = state.fixture.keyPairs[memberId];
  const { cStarDigest, dStarDigest } = state.evidence;
  if (keyPair === undefined || cStarDigest === null || dStarDigest === null) {
    throw new Error(`fixture error: no key or no digests for ${memberId}`);
  }
  return {
    memberId,
    signature: signDigestHex(
      approvalDigest(cfgDigest, cStarDigest, dStarDigest),
      keyPair.privateKey,
    ),
  };
}

/** The evidence with the approvals of `members` replaced by `approvals`. */
function withApprovals(
  state: CommittedState,
  approvals: readonly Endorsement[],
): EvidenceBundle {
  return { ...state.evidence, approvals };
}

describe("V2: an approval is attributed by its signature", () => {
  test("every approval of the honest run verifies over the approval digest of its run, and over nothing else", async () => {
    const state = await committedState();
    const { evidence } = state;
    expect(evidence.approvals.map((approval) => approval.memberId)).toEqual([
      "M1",
      "M2",
      "M3",
    ]);
    const { cfgDigest, cStarDigest, dStarDigest } = evidence;
    if (cStarDigest === null || dStarDigest === null) {
      throw new Error("fixture error: a committed run carries both digests");
    }
    for (const approval of evidence.approvals) {
      const publicKey = state.fixture.pubKeyring[approval.memberId];
      if (publicKey === undefined) {
        throw new Error("fixture error: no key");
      }
      const message = approvalDigest(cfgDigest, cStarDigest, dStarDigest);
      expect(verifyDigestHex(message, approval.signature, publicKey)).toBe(
        true,
      );
      // Not over a bare digest, not over another run.
      expect(verifyDigestHex(dStarDigest, approval.signature, publicKey)).toBe(
        false,
      );
      expect(
        verifyDigestHex(
          approvalDigest("99".repeat(32), cStarDigest, dStarDigest),
          approval.signature,
          publicKey,
        ),
      ).toBe(false);
      // The approval is not an endorsement of either digest: other domains.
      expect(message).not.toBe(endorsementDigest(cfgDigest, cStarDigest));
      expect(message).not.toBe(endorsementDigest(cfgDigest, dStarDigest));
    }
    expect(judgeVerifies(evidence, state.fixture.pubKeyring)).toBe(true);
    expect(findingsOf(state, evidence)).toEqual([]);
  });

  test("a name in the approver list without an approval signature is a finding against nobody", async () => {
    const state = await committedState();
    const tampered = withApprovals(
      state,
      state.evidence.approvals.filter((approval) => approval.memberId !== "M3"),
    );
    expect(findingsOf(state, tampered)).toEqual(["approval-unattributed"]);
    expect(
      judgeReport(tampered, state.fixture.pubKeyring).unattributedFindings[0]
        ?.detail,
    ).toContain("M3");
    // Nobody is blamed, and the two signed approvals still reach the quorum.
    expect(blamedOf(state, tampered)).toEqual([]);
    expect(
      judgeReport(tampered, state.fixture.pubKeyring).escrowFindings,
    ).toEqual([]);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(true);
  });

  test("without any approval signature the quorum is not proven: the commit is a finding against the escrow", async () => {
    const state = await committedState();
    const tampered = withApprovals(state, []);
    expect(findingsOf(state, tampered)).toEqual([
      "approval-unattributed",
      "approval-unattributed",
      "approval-unattributed",
    ]);
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.escrowFindings.map((finding) => finding.violation)).toEqual([
      "commit-without-quorum",
    ]);
    expect(report.predicates.agreement).toBe(false);
    expect(blamedOf(state, tampered)).toEqual([]);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
  });

  test("approval-without-endorsement needs the signature: a name without one blames nobody, even without the endorsement", async () => {
    const state = await committedState();
    const withoutM3Endorsement = {
      ...state.evidence,
      cStarEndorsements: state.evidence.cStarEndorsements.filter(
        (offer) => offer.memberId !== "M3",
      ),
    };
    // M3's approval signature is gone too: nothing attributes anything to M3.
    const tampered = withApprovals(
      state,
      state.evidence.approvals.filter((approval) => approval.memberId !== "M3"),
    );
    const report = judgeReport(
      {
        ...tampered,
        cStarEndorsements: withoutM3Endorsement.cStarEndorsements,
      },
      state.fixture.pubKeyring,
    );
    expect(
      blamedOf(state, {
        ...tampered,
        cStarEndorsements: withoutM3Endorsement.cStarEndorsements,
      }),
    ).toEqual([]);
    expect(
      report.unattributedFindings.map((finding) => finding.violation),
    ).toContain("approval-unattributed");
  });

  test("with the signature and without the endorsement, the approver and only it is blamed", async () => {
    const state = await committedState();
    const tampered: EvidenceBundle = {
      ...state.evidence,
      cStarEndorsements: state.evidence.cStarEndorsements.filter(
        (offer) => offer.memberId !== "M3",
      ),
    };
    expect(blameOf(state, tampered)).toEqual([
      "M3: approval-without-endorsement",
    ]);
    expect(
      judgeReport(tampered, state.fixture.pubKeyring).predicates
        .endorsementDiscipline,
    ).toBe(false);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
  });

  test("an approval signed for another run, or over the bare digests, attributes nothing", async () => {
    const state = await committedState();
    const otherRun = withApprovals(state, [
      ...state.evidence.approvals.filter(
        (approval) => approval.memberId !== "M3",
      ),
      approvalOf(state, "M3", "99".repeat(32)),
    ]);
    expect(findingsOf(state, otherRun)).toEqual(["approval-unattributed"]);
    expect(blamedOf(state, otherRun)).toEqual([]);
    const { cStarDigest, dStarDigest } = state.evidence;
    const keyPair = state.fixture.keyPairs.M3;
    if (cStarDigest === null || dStarDigest === null || keyPair === undefined) {
      throw new Error("fixture error");
    }
    const bare = withApprovals(state, [
      ...state.evidence.approvals.filter(
        (approval) => approval.memberId !== "M3",
      ),
      {
        memberId: "M3",
        signature: signDigestHex(dStarDigest, keyPair.privateKey),
      },
    ]);
    expect(findingsOf(state, bare)).toEqual(["approval-unattributed"]);
  });
});

describe("V3: missing evidence is not sound", () => {
  test("a committed run whose evidence carries no delivered state is neither sound, complete nor fair", async () => {
    const state = await committedState();
    const tampered: EvidenceBundle = {
      ...state.evidence,
      finalTargetState: null,
    };
    const predicates = judgeReport(
      tampered,
      state.fixture.pubKeyring,
    ).predicates;
    expect(predicates).toMatchObject({
      soundness: false,
      completeness: false,
      fairness: false,
    });
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
    expect(violationsOf(() => check(state, { evidence: tampered }))).toContain(
      "STATE: a committed run carries no delivered state",
    );
  });

  test("a committed run whose evidence carries no escrow record is neither sound, complete nor fair, and did not agree", async () => {
    const state = await committedState();
    const tampered: EvidenceBundle = {
      ...state.evidence,
      escrowCommitRecord: null,
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.predicates).toMatchObject({
      agreement: false,
      soundness: false,
      completeness: false,
      fairness: false,
    });
    expect(blameOf(state, tampered)).toEqual([
      "<unattributable>: commit-record-mismatch",
    ]);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
  });
});

describe("V4: a record resolves a conflict only with a quorum that re-verifies over its own digest", () => {
  test("the honest record does: the merge reproduces c*", async () => {
    const state = await conflictedState();
    const report = judgeReport(state.evidence, state.fixture.pubKeyring);
    expect(report.recompute.mergeAborted).toBe(false);
    expect(report.recompute.expectedCDigest).toBe(state.evidence.cStarDigest);
    expect(report.predicates.endorsementDiscipline).toBe(true);
  });

  test("a record in D that nobody endorsed resolves nothing: the merge aborts and the discipline fails", async () => {
    const state = await conflictedState();
    const original = state.evidence.decisions[0];
    if (original === undefined) {
      throw new Error("fixture error: one endorsed decision expected");
    }
    const tampered: EvidenceBundle = {
      ...state.evidence,
      decisions: [{ ...original, endorsements: [] }],
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.recompute.mergeAborted).toBe(true);
    expect(report.recompute.mergeAbortKind).toBe("unresolved-conflict");
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
    // No member signed a second decision: nobody is a double endorser.
    expect(labelsOf(state, tampered)).not.toContain(
      "double-endorsed-conflict-decision",
    );
  });

  test("a record in D that claims no quorum of its own fails the discipline", async () => {
    const state = await conflictedState();
    const original = state.evidence.decisions[0];
    if (original === undefined) {
      throw new Error("fixture error: one endorsed decision expected");
    }
    const tampered: EvidenceBundle = {
      ...state.evidence,
      decisions: [{ ...original, quorumMet: false }],
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(report.recompute.mergeAbortKind).toBe("unresolved-conflict");
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
  });

  test("signatures that do not verify over the record are no quorum, whoever they name", async () => {
    const state = await conflictedState();
    const original = state.evidence.decisions[0];
    if (original === undefined) {
      throw new Error("fixture error: one endorsed decision expected");
    }
    // The endorsements were made for the record with another chosen value.
    const otherDigest = decisionRecordDigest({
      ...original.record,
      chosenValue: "another",
    });
    const tampered: EvidenceBundle = {
      ...state.evidence,
      decisions: [
        {
          ...original,
          endorsements: ["M1", "M2", "M3"].map((id) =>
            signedBy(state, id, otherDigest),
          ),
        },
      ],
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    // The signatures bind nobody, so the claimed quorum has no signer to
    // answer for it: the endorsements are recorded as nobody's.
    expect(blameOf(state, tampered)).toContain(
      "<unattributable>: invalid-decision-endorsement",
    );
    expect(labelsOf(state, tampered)).not.toContain(
      "claimed-quorum-does-not-recompute",
    );
    expect(report.recompute.mergeAborted).toBe(true);
  });
});

/** The checkpoint `fields` as `memberId` records and signs it. */
function signedCheckpoint(
  state: CommittedState,
  fields: {
    readonly index: number;
    readonly layerDigest: string;
    readonly processedPrefixDigest: string;
  },
  memberId: string,
) {
  const keyPair = state.fixture.keyPairs[memberId];
  if (keyPair === undefined) {
    throw new Error(`fixture error: no key for ${memberId}`);
  }
  return {
    ...fields,
    recordedBy: memberId,
    signature: signDigestHex(
      checkpointRecordDigest(fields),
      keyPair.privateKey,
    ),
  };
}

describe("V5: one checkpoint per layer index, contiguous from the first layer", () => {
  test("the honest run records one checkpoint per layer, indexes 0 and 1", async () => {
    const state = await committedState();
    expect(
      state.evidence.checkpoints.map((checkpoint) => checkpoint.index),
    ).toEqual([0, 1]);
    expect(
      judgeReport(state.evidence, state.fixture.pubKeyring).predicates
        .checkpointIntegrity,
    ).toBe(true);
  });

  test("a second checkpoint for a layer index fails integrity and is its signer's", async () => {
    const state = await committedState();
    const second = state.evidence.checkpoints[1];
    if (second === undefined) {
      throw new Error("fixture error: two checkpoints expected");
    }
    const duplicate = signedCheckpoint(
      state,
      {
        index: second.index,
        layerDigest: second.layerDigest,
        processedPrefixDigest: "cd".repeat(32),
      },
      "M2",
    );
    const tampered: EvidenceBundle = {
      ...state.evidence,
      checkpoints: [...state.evidence.checkpoints, duplicate],
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.predicates.checkpointIntegrity).toBe(false);
    expect(blameOf(state, tampered)).toEqual(["M2: duplicate-checkpoint"]);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
    expect(violationsOf(() => check(state, { evidence: tampered }))).toContain(
      "JUDGE: the verdict over the committed run is not clean (checkpointIntegrity failed)",
    );
  });

  test("a gap fails integrity: with the checkpoint of the first layer missing", async () => {
    const state = await committedState();
    const tampered: EvidenceBundle = {
      ...state.evidence,
      checkpoints: state.evidence.checkpoints.slice(1),
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.predicates.checkpointIntegrity).toBe(false);
    // A missing checkpoint is nobody's: nothing signed is false.
    expect(blamedOf(state, tampered)).toEqual([]);
  });

  test("an index that does not start at the first layer fails integrity, even where no plan can be recomputed", async () => {
    const state = await committedState();
    const only = state.evidence.checkpoints[1];
    if (only === undefined) {
      throw new Error("fixture error: two checkpoints expected");
    }
    const tampered: EvidenceBundle = {
      ...state.evidence,
      acceptedViews: [],
      checkpoints: [only],
    };
    expect(
      judgeReport(tampered, state.fixture.pubKeyring).predicates
        .checkpointIntegrity,
    ).toBe(false);
  });
});

describe("V6: an unreproducible c* is the endorsers' doing only when a conflict stayed unresolved", () => {
  test("an unresolved conflict: every member that validly endorsed c* is blamed for it", async () => {
    const state = await conflictedState();
    const original = state.evidence.decisions[0];
    if (original === undefined) {
      throw new Error("fixture error: one endorsed decision expected");
    }
    // The decision is downgraded to a failed one: the conflict stays open.
    const tampered: EvidenceBundle = {
      ...state.evidence,
      decisions: [],
      failedDecisions: [{ ...original, quorumMet: false }],
    };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.recompute.mergeAbortKind).toBe("unresolved-conflict");
    // Exactly the three endorsers of c*, each for that; and the recorder of
    // the checkpoints, which have no view to be checked against. No member
    // is blamed for its approval: each endorsed the c* the evidence states.
    expect(blameOf(state, tampered)).toEqual([
      "M1: endorsed-unreproducible-cstar, checkpoint-without-consolidated-view",
      "M2: endorsed-unreproducible-cstar",
      "M3: endorsed-unreproducible-cstar",
    ]);
    expect(findingsOf(state, tampered)).not.toContain(
      "endorsed-unreproducible-cstar",
    );
  });

  test("truncated evidence: the merge aborts for lack of views, nobody is blamed, and the finding is recorded", async () => {
    const state = await committedState();
    const tampered: EvidenceBundle = { ...state.evidence, acceptedViews: [] };
    const report = judgeReport(tampered, state.fixture.pubKeyring);
    expect(report.recompute.mergeAbortKind).toBe("incomplete-coverage");
    // The endorsers of c* and the approvers bind nobody: their signatures
    // verify over the digests the evidence states. The recorder of the
    // checkpoints signed progress on a view the evidence no longer holds.
    expect(blameOf(state, tampered)).toEqual([
      "M1: checkpoint-without-consolidated-view",
    ]);
    expect(findingsOf(state, tampered)).toEqual([
      "endorsed-unreproducible-cstar",
    ]);
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
  });
});

describe("The identity map: the plan writes each value under the key the map names", () => {
  test("a mapped key lands on the target under its image, and the judge reads it there", async () => {
    const state = await committedStateOver(
      publicFixture(),
      configOf({ identityMap: { k1: "k1-target" } }),
    );
    const { evidence } = state;
    // The consolidated view keeps the source keys; the delivered state does not.
    expect(
      evidence.consolidatedView?.entries.map((entry) => entry.key),
    ).toEqual(["k1", "k2"]);
    expect(Object.keys(evidence.finalTargetState ?? {}).sort()).toEqual([
      "k1-target",
      "k2",
    ]);
    expect(evidence.finalTargetState?.["k1-target"]).toBe("value-1");
    expect(state.escrow.finalState?.get("k1-target")).toBe("value-1");
    expect(state.escrow.finalState?.has("k1")).toBe(false);
    expect(judgeVerifies(evidence, state.fixture.pubKeyring)).toBe(true);
    check(state);
  });

  test("d* commits to the mapped keys: the plan of the unmapped view is another plan", async () => {
    const state = await committedStateOver(
      publicFixture(),
      configOf({ identityMap: { k1: "k1-target" } }),
    );
    const view = state.evidence.consolidatedView;
    if (view === null) {
      throw new Error("fixture error: a committed run carries its view");
    }
    expect(state.evidence.dStarDigest).toBe(
      buildPlanWithDigest(view, state.config).tree.root.slice(2),
    );
    expect(state.evidence.dStarDigest).not.toBe(
      buildPlanWithDigest(view, {
        ...state.config,
        identityMap: {},
      }).tree.root.slice(2),
    );
  });

  test("a delivered state keyed by the source keys is not sound under the map", async () => {
    const state = await committedStateOver(
      publicFixture(),
      configOf({ identityMap: { k1: "k1-target" } }),
    );
    const tampered: EvidenceBundle = {
      ...state.evidence,
      finalTargetState: { k1: "value-1", k2: "value-2" },
    };
    const predicates = judgeReport(
      tampered,
      state.fixture.pubKeyring,
    ).predicates;
    expect(predicates).toMatchObject({ soundness: false, fairness: false });
    expect(judgeVerifies(tampered, state.fixture.pubKeyring)).toBe(false);
  });

  test("a key is mapped only when the map holds it as its own entry", () => {
    const config = configOf({ identityMap: {} });
    expect(targetKeyOf(config, "constructor")).toBe("constructor");
    expect(targetKeyOf(config, "__proto__")).toBe("__proto__");
    expect(targetKeyOf(config, "k1")).toBe("k1");
    expect(
      targetKeyOf(
        configOf({ identityMap: { constructor: "built" } }),
        "constructor",
      ),
    ).toBe("built");
  });
});

describe("V7: the self-check reads the delivered state against the consolidated view", () => {
  test("a tampered value, a dropped key and an extra key are each named, from the evidence and from the escrow", async () => {
    const state = await committedState();
    expect(() => check(state)).not.toThrow();
    const delivered = state.evidence.finalTargetState;
    if (delivered === null || state.escrow.finalState === null) {
      throw new Error("fixture error: a committed run delivers its state");
    }
    // The evidence's state: another value for k1.
    expect(
      violationsOf(() =>
        check(state, {
          evidence: {
            ...state.evidence,
            finalTargetState: { ...delivered, k1: "tampered" },
          },
        }),
      ),
    ).toEqual([
      "STATE: the delivered state the evidence carries holds another value than the consolidated view for k1",
      "JUDGE: the verdict over the committed run is not clean (soundness failed)",
    ]);
    // The evidence's state: k2 dropped.
    expect(
      violationsOf(() =>
        check(state, {
          evidence: { ...state.evidence, finalTargetState: { k1: "value-1" } },
        }),
      ),
    ).toEqual([
      "STATE: the delivered state the evidence carries lacks the entry of k2",
      "JUDGE: the verdict over the committed run is not clean (soundness, fairness failed)",
    ]);
    // The escrow's own state: a key the view does not hold.
    const extra = new Map(state.escrow.finalState);
    extra.set("extra", "entry");
    expect(
      violationsOf(() =>
        check(state, { escrow: { ...state.escrow, finalState: extra } }),
      ),
    ).toEqual([
      "STATE: the escrow's final state holds extra, which the consolidated view does not",
    ]);
    // The escrow's own state: another value.
    const tampered = new Map(state.escrow.finalState);
    tampered.set("k2", "tampered");
    expect(
      violationsOf(() =>
        check(state, { escrow: { ...state.escrow, finalState: tampered } }),
      ),
    ).toEqual([
      "STATE: the escrow's final state holds another value than the consolidated view for k2",
    ]);
  });

  test("the verdict over a committed run must be clean", async () => {
    const state = await committedState();
    // M3's endorsement of c* is gone from the evidence while its approval stays.
    const tampered: EvidenceBundle = {
      ...state.evidence,
      cStarEndorsements: state.evidence.cStarEndorsements.filter(
        (offer) => offer.memberId !== "M3",
      ),
    };
    expect(violationsOf(() => check(state, { evidence: tampered }))).toEqual([
      "INV4: M3 armed the escrow with (c*, d*) without a valid endorsement of both digests",
      "INV4: M3 approved (c*, d*) on the escrow without a valid endorsement of both digests",
      "JUDGE: the verdict over the committed run is not clean (agreement, endorsementDiscipline failed)",
    ]);
  });
});
