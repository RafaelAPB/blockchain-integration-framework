/*
 * The committee of a run is its agreement record.
 *
 * A member whose endorsement of the configuration does not verify agreed to
 * no configuration of the run. It is not invited: it stays Idle from the
 * agreement round to the end, every gate that asks who takes part in the run
 * keeps it out, and it holds no artifact in the evidence. The record lists
 * the members whose endorsement verifies, and every quorum after the
 * agreement is counted over them, in the run and in the verifier. The escrow
 * is deployed with the members of the record as its approvers, and refuses a
 * member outside it.
 *
 * The quorum is fixed by the size of the original committee. Excluding a
 * member from the agreement record does not lower it.
 *
 * Every run below is held to the invariant self-check at each of its
 * transitions: two members excluded among seven, with and without members
 * that withhold what the run asks of them; one excluded among four; and
 * the evidence as it stood before an excluded member was left out.
 */

import {
  AresConfig,
  AresInvariantViolationError,
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  EvidenceBundle,
  ILedgerReader,
  ITargetLedger,
  MemberKeyPair,
  MemberPhase,
  MemberRuntime,
  PublicKeyring,
  agreementRecordDigest,
  approvalDigest,
  checkInvariants,
  judgeBlame,
  judgeReport,
  judgeVerifiesBundle,
  signDigestHex,
} from "../../../main/typescript/index";
import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  makeTarget,
  seedPublicState,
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

/** Another configuration digest: of the length of one, and of no configuration. */
const FOREIGN_DIGEST = "ab".repeat(32);

const SEVEN = ["M1", "M2", "M3", "M4", "M5", "M6", "M7"];

/** The record of seven members with the last two excluded: the five that endorsed the configuration. */
const FIVE = SEVEN.slice(0, 5);

/** A committee and its source, with the readers and the escrow watched. */
interface Scene {
  readonly config: AresConfig;
  readonly members: readonly MemberRuntime[];
  readonly pubKeyring: PublicKeyring;
  readonly keyPairs: Readonly<Record<string, MemberKeyPair>>;
  readonly source: CommitteeFixture["ledger"];
  readonly target: ITargetLedger;
  /** The members whose reader was asked for its view, in order. */
  readonly readerCalls: string[];
  /** The members in whose name the escrow was asked to prepare or to approve, in order. */
  readonly escrowCalls: string[];
}

/** The escrow binds the invited keys before the configuration endorsements. */
function sceneOf(memberIds: readonly string[], quorumSize: number): Scene {
  const fixture = makeCommittee({ memberIds, quorumSize });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  const config = makeConfig({
    memberIds,
    quorumSize,
  });
  const readerCalls: string[] = [];
  const escrowCalls: string[] = [];
  const target = fixture.target;
  return {
    config,
    pubKeyring: fixture.pubKeyring,
    keyPairs: fixture.keyPairs,
    source: fixture.ledger,
    target: new Proxy(target, {
      get(escrow, property, receiver) {
        if (property !== "prepare" && property !== "approve") {
          return Reflect.get(escrow, property, receiver);
        }
        return (memberId: string, ...rest: unknown[]) => {
          escrowCalls.push(memberId);
          return Reflect.apply(Reflect.get(escrow, property, escrow), escrow, [
            memberId,
            ...rest,
          ]);
        };
      },
    }),
    members: fixture.members.map((member) => {
      const reader: ILedgerReader = {
        readerId: member.reader.readerId,
        sourceLedgerId: member.reader.sourceLedgerId,
        extractView: (cfg: AresConfig) => {
          readerCalls.push(member.memberId);
          return member.reader.extractView(cfg);
        },
      };
      return { ...member, reader };
    }),
    readerCalls,
    escrowCalls,
  };
}

/** What a run showed: its scene, its outcome and its events. */
interface Played {
  readonly scene: Scene;
  readonly outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>;
  readonly events: readonly AresRunEvent[];
}

/** Runs the protocol over a scene, with the invariant self-check at every transition. */
async function play(
  scene: Scene,
  options: Partial<AresRunOptions> = {},
): Promise<Played> {
  const events: AresRunEvent[] = [];
  const outcome = await new AresMigrationRun({
    config: scene.config,
    members: scene.members,
    pubKeyring: scene.pubKeyring,
    sourceAnchor: scene.source,
    targetLedger: scene.target,
    invariantObserver: invariantGuard(),
    observer: (event) => {
      events.push(event);
    },
    ...options,
  }).execute();
  return { scene, outcome, events };
}

/** The key pair of a member of the scene; a test that names a member the scene lacks fails. */
function keyOf(scene: Scene, memberId: string): MemberKeyPair {
  const keyPair = scene.keyPairs[memberId];
  if (keyPair === undefined) {
    throw new Error(`the scene holds no key pair of ${memberId}`);
  }
  return keyPair;
}

/** The members the verifier blames: the entries of its blame that name a member, and not nobody. */
function blamedOf(report: ReturnType<typeof judgeReport>): readonly string[] {
  return report.blame
    .map((entry) => entry.memberId)
    .filter((memberId) => memberId !== "<unattributable>");
}

/** A run that must have committed; a test that reads its evidence fails when it did not. */
function committedOutcome(
  outcome: Played["outcome"],
): Extract<Played["outcome"], { status: "committed" }> {
  if (outcome.status !== "committed") {
    throw new Error(`expected a committed run, got ${outcome.reason}`);
  }
  return outcome;
}

/** The last two members of the seven, excluded by a foreign digest: the seam that makes it so. */
const TWO_EXCLUDED = { M6: FOREIGN_DIGEST, M7: FOREIGN_DIGEST };

describe("A member excluded at the agreement round stays idle", () => {
  test("seven members, quorum five, two excluded by a foreign digest: the run commits with the two idle and holding no artifact, the verifier is clean, and the approvers of the escrow are the five of the record", async () => {
    const scene = sceneOf(SEVEN, 5);
    const { outcome, events } = await play(scene, {
      configEndorsementDigests: TWO_EXCLUDED,
    });
    const { evidence } = committedOutcome(outcome);
    // The agreement record carries every endorsement, the two that verify
    // under no configuration of this run included.
    expect(evidence.configEndorsements.map((offer) => offer.memberId)).toEqual(
      SEVEN,
    );
    // M6 and M7 hold no artifact: no view, no endorsement of c* or of d*,
    // no approval, and no act of the trace.
    for (const artifact of [
      evidence.acceptedViews.map((view) => view.header.readerId),
      evidence.cStarEndorsements.map((offer) => offer.memberId),
      evidence.dStarEndorsements.map((offer) => offer.memberId),
      evidence.approvals.map((approval) => approval.memberId),
    ]) {
      expect(artifact).toEqual(FIVE);
    }
    expect(evidence.rejectedViews).toEqual([]);
    expect(
      evidence.trace.filter((act) => ["M6", "M7"].includes(act.proc)),
    ).toEqual([]);
    // They are idle from the agreement round to the commit, and nothing was
    // ever asked of them: no view, no prepare, no approval.
    expect(
      outcome.stateMachines.map((machine) => [machine.memberId, machine.phase]),
    ).toEqual([
      ...FIVE.map((memberId) => [memberId, MemberPhase.Committed]),
      ["M6", MemberPhase.Idle],
      ["M7", MemberPhase.Idle],
    ]);
    expect(scene.readerCalls).toEqual(FIVE);
    expect(scene.escrowCalls).toEqual([...FIVE, ...FIVE]);
    expect(events.filter((event) => event.type === "view-rejected")).toEqual(
      [],
    );
    // The escrow was deployed for the record: its approvers are the five.
    expect(await scene.target.approvals()).toEqual(FIVE);
    expect((await scene.target.commitRecord())?.approvers).toEqual(FIVE);
    // The verifier counts the quorum over the record, and is clean.
    const report = judgeReport(evidence, scene.pubKeyring);
    expect(blamedOf(report)).toEqual([]);
    expect(report.escrowFindings).toEqual([]);
    expect(report.unattributedFindings).toEqual([]);
    expect(judgeVerifiesBundle(evidence, scene.pubKeyring)).toBe(true);
    expect(judgeBlame(evidence, scene.pubKeyring).size).toBe(0);
  });

  test("a record smaller than the quorum ends the run at the agreement, before the record is signed and before anything is asked of anyone", async () => {
    // Three excluded among seven leave four in the record, under a quorum of
    // five: no round after the agreement could reach it over the record. An
    // escrow takes no committee smaller than its quorum, so a record of four
    // could be deployed by none: the run has its own gate before it, the
    // agreement round, which counts the valid endorsements itself.
    const scene = sceneOf(SEVEN, 5);
    const { outcome, events } = await play(scene, {
      configEndorsementDigests: {
        M5: FOREIGN_DIGEST,
        M6: FOREIGN_DIGEST,
        M7: FOREIGN_DIGEST,
      },
    });
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected an aborted run");
    }
    // The agreement round counts its quorum itself: the three whose
    // endorsement verifies under no configuration are named.
    expect(outcome.phase).toBe("agreement");
    expect(outcome.reason).toBe("insufficient valid config endorsements");
    expect(outcome.members).toEqual(["M5", "M6", "M7"]);
    // The record was never signed, no phase followed the agreement, and
    // nothing was asked of anyone: no view was read and the escrow was never
    // touched.
    expect(outcome.evidence.agreement).toBeNull();
    expect(outcome.evidence.acceptedViews).toEqual([]);
    expect(scene.readerCalls).toEqual([]);
    expect(scene.escrowCalls).toEqual([]);
    expect(events.map((event) => event.type)).toEqual([
      "phase-started",
      "aborted",
    ]);
    expect(outcome.stateMachines.map((machine) => machine.phase)).toEqual(
      SEVEN.map(() => MemberPhase.Idle),
    );
    expect(judgeBlame(outcome.evidence, scene.pubKeyring).size).toBe(0);
  });

  test("seven members, two excluded and two withholding their approval: the quorum is out of reach at three of five, and the abort names the two that withheld", async () => {
    const scene = sceneOf(SEVEN, 5);
    const { outcome } = await play(scene, {
      configEndorsementDigests: TWO_EXCLUDED,
      rounds: { approvers: ["M1", "M2", "M3"] },
    });
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected an aborted run");
    }
    expect(outcome.phase).toBe("migration");
    expect(outcome.reason).toBe("insufficient-approvals");
    // Three of five: the quorum is out of reach.
    expect(outcome.detail).toBe(
      "3 distinct approvals are recorded on the escrow, quorum Q_e = 5",
    );
    // The abort names the two that withheld, and not the two that were
    // excluded: those never took part in the run.
    expect(outcome.members).toEqual(["M4", "M5"]);
    expect(scene.readerCalls).toEqual(FIVE);
    expect(scene.escrowCalls).toEqual([...FIVE, "M1", "M2", "M3"]);
    // The excluded members stayed idle to the end.
    expect(
      outcome.stateMachines
        .filter((machine) => ["M6", "M7"].includes(machine.memberId))
        .map((machine) => machine.phase),
    ).toEqual([MemberPhase.Idle, MemberPhase.Idle]);
    expect(await scene.target.isCommitted()).toBe(false);
    expect(await scene.target.activationCount()).toBe(0);
    // Nobody is blamed, and no commit is there to find fault with.
    const report = judgeReport(outcome.evidence, scene.pubKeyring);
    expect(blamedOf(report)).toEqual([]);
    expect(report.escrowFindings).toEqual([]);
    expect(report.unattributedFindings).toEqual([]);
  });

  test("seven members, two excluded and two withholding their endorsement of c* and of d*: the run aborts on c*, naming the two", async () => {
    const scene = sceneOf(SEVEN, 5);
    const { outcome } = await play(scene, {
      configEndorsementDigests: TWO_EXCLUDED,
      rounds: {
        cStarEndorsers: ["M1", "M2", "M3"],
        dStarEndorsers: ["M1", "M2", "M3"],
      },
    });
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected an aborted run");
    }
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("insufficient valid endorsements of c*");
    expect(outcome.detail).toBe(
      "3 valid distinct endorsements, quorum Q_e = 5",
    );
    expect(outcome.members).toEqual(["M4", "M5"]);
    // Nothing reached the escrow, and the excluded members were never asked for a view.
    expect(scene.readerCalls).toEqual(FIVE);
    expect(scene.escrowCalls).toEqual([]);
    expect(await scene.target.isPrepared()).toBe(false);
    const report = judgeReport(outcome.evidence, scene.pubKeyring);
    expect(blamedOf(report)).toEqual([]);
    expect(report.escrowFindings).toEqual([]);
    expect(report.unattributedFindings).toEqual([]);
  });

  test("one excluded and one withholding approval: a committee of four aborts on two approvals of three", async () => {
    const scene = sceneOf(SEVEN.slice(0, 4), 3);
    const { outcome } = await play(scene, {
      configEndorsementDigests: { M4: FOREIGN_DIGEST },
      rounds: { approvers: ["M1", "M2"] },
    });
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected an aborted run");
    }
    expect(outcome.phase).toBe("migration");
    expect(outcome.reason).toBe("insufficient-approvals");
    expect(outcome.detail).toBe(
      "2 distinct approvals are recorded on the escrow, quorum Q_e = 3",
    );
    // The abort names the member that withheld, not the one that was excluded.
    expect(outcome.members).toEqual(["M3"]);
    expect(scene.readerCalls).toEqual(["M1", "M2", "M3"]);
    expect(scene.escrowCalls).toEqual(["M1", "M2", "M3", "M1", "M2"]);
    expect(await scene.target.isCommitted()).toBe(false);
    const report = judgeReport(outcome.evidence, scene.pubKeyring);
    expect(blamedOf(report)).toEqual([]);
    expect(report.escrowFindings).toEqual([]);
    expect(report.unattributedFindings).toEqual([]);
  });

  test("the verifier refuses an evidence whose escrow committed on three approvals of the record and two from outside it, and accepts the evidence the run produces with the outsiders idle", async () => {
    const scene = sceneOf(SEVEN, 5);
    const { outcome } = await play(scene, {
      configEndorsementDigests: TWO_EXCLUDED,
    });
    const { evidence } = committedOutcome(outcome);
    // The evidence of the first scenario above, as the run produced it, is accepted.
    expect(judgeVerifiesBundle(evidence, scene.pubKeyring)).toBe(true);
    // The evidence as it stood when an excluded member was still an
    // approver: the escrow committed on five approvals, three of the record
    // and two of the members outside it. The verifier counted them over the
    // committee then, five made the quorum, and the commit stood.
    const held = evidence.escrowCommitRecord;
    const { cStarDigest, dStarDigest } = evidence;
    if (held === null || cStarDigest === null || dStarDigest === null) {
      throw new Error("expected the evidence of a committed run");
    }
    const approvers = ["M1", "M2", "M3", "M6", "M7"];
    const digest = approvalDigest(evidence.cfgDigest, cStarDigest, dStarDigest);
    const asItStood: EvidenceBundle = {
      ...evidence,
      approvals: approvers.map((memberId) => ({
        memberId,
        signature: signDigestHex(digest, keyOf(scene, memberId).privateKey),
      })),
      escrowCommitRecord: { ...held, approvers },
    };
    const report = judgeReport(asItStood, scene.pubKeyring);
    // Three approvals count: the two from outside the record count for
    // nothing. The commit was without its quorum, a finding against the
    // escrow; and the two approvals are findings against nobody.
    expect(report.escrowFindings).toEqual([
      {
        violation: "commit-without-quorum",
        detail:
          "the escrow executed the commit on 3 approvals of members of the agreement record that their keys signed, quorum 5",
      },
    ]);
    expect(report.unattributedFindings).toEqual([
      {
        violation: "incomplete-commit",
        detail: "missing or inconsistent authenticated leader commit",
      },
      {
        violation: "approver-outside-agreement",
        detail:
          "M6 is recorded among the approvals, and is not in the agreement record",
      },
      {
        violation: "approver-outside-agreement",
        detail:
          "M7 is recorded among the approvals, and is not in the agreement record",
      },
    ]);
    expect(blamedOf(report)).toEqual([]);
    expect(judgeVerifiesBundle(asItStood, scene.pubKeyring)).toBe(false);
  });

  test("an escrow deployed for the members of the record refuses a member outside it: it is no approver", async () => {
    const target = makeTarget(FIVE, 5);
    const cStar = `0x${"cd".repeat(32)}`;
    const dStar = `0x${"ef".repeat(32)}`;
    // A member outside the record is refused when it prepares.
    await expect(
      target.prepare("M6", cStar, dStar, 2, 1),
    ).rejects.toMatchObject({ violation: "not-a-member" });
    await expect(
      target.prepare("M7", cStar, dStar, 2, 1),
    ).rejects.toMatchObject({ violation: "not-a-member" });
    for (const memberId of FIVE) {
      await target.prepare(memberId, cStar, dStar, 2, 1);
    }
    // And when it approves, once the escrow is prepared.
    await expect(target.approve("M6", cStar, dStar)).rejects.toMatchObject({
      violation: "not-a-member",
    });
    await expect(target.approve("M7", cStar, dStar)).rejects.toMatchObject({
      violation: "not-a-member",
    });
    // A member of the record approves, and the escrow counts it.
    await expect(target.approve("M1", cStar, dStar)).resolves.toBeUndefined();
    expect(await target.approvals()).toEqual(["M1"]);
  });

  test("a leader outside the record ends the run before the record is signed: it stays idle, and nothing is asked of anyone", async () => {
    const scene = sceneOf(SEVEN.slice(0, 4), 3);
    // M1 is the leader, the first of the committee: it signs another digest.
    const { outcome, events } = await play(scene, {
      configEndorsementDigests: { M1: FOREIGN_DIGEST },
    });
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected an aborted run");
    }
    expect(outcome.phase).toBe("agreement");
    expect(outcome.reason).toBe("leader-outside-agreement");
    expect(outcome.members).toEqual(["M1"]);
    // The record was never signed, and no phase followed the agreement.
    expect(outcome.evidence.agreement).toBeNull();
    expect(outcome.evidence.acceptedViews).toEqual([]);
    expect(scene.readerCalls).toEqual([]);
    expect(scene.escrowCalls).toEqual([]);
    expect(events.map((event) => event.type)).toEqual([
      "phase-started",
      "aborted",
    ]);
    // Every member is back to Idle, the leader included; nobody is blamed.
    expect(outcome.stateMachines.map((machine) => machine.phase)).toEqual([
      MemberPhase.Idle,
      MemberPhase.Idle,
      MemberPhase.Idle,
      MemberPhase.Idle,
    ]);
    expect(judgeBlame(outcome.evidence, scene.pubKeyring).size).toBe(0);
  });

  test("the verifier refuses an agreement record that a member outside the record signed: nobody is accused", async () => {
    const four = SEVEN.slice(0, 4);
    const scene = sceneOf(four, 3);
    const { outcome } = await play(scene);
    const { evidence } = committedOutcome(outcome);
    // The leader's own endorsement leaves the evidence, and it signs the
    // record of the three endorsements that remain: it signed a record it is
    // not in.
    const endorsements = evidence.configEndorsements.filter(
      (offer) => offer.memberId !== "M1",
    );
    const signed: EvidenceBundle = {
      ...evidence,
      configEndorsements: endorsements,
      agreement: {
        leaderId: "M1",
        signature: signDigestHex(
          agreementRecordDigest(evidence.cfgDigest, endorsements),
          keyOf(scene, "M1").privateKey,
        ),
      },
    };
    const report = judgeReport(signed, scene.pubKeyring);
    // The record signer is named against nobody. So is every other artifact
    // M1 signed, now that it is outside the record: its view, its two
    // endorsements and its approval.
    expect(report.unattributedFindings).toContainEqual({
      violation: "leader-outside-agreement",
      detail:
        "M1 signed the agreement record, and is not in the agreement record",
    });
    expect(
      report.unattributedFindings.map((finding) => finding.violation),
    ).toEqual(
      expect.arrayContaining([
        "leader-outside-agreement",
        "reader-outside-agreement",
        "endorser-outside-agreement",
        "approver-outside-agreement",
      ]),
    );
    expect(blamedOf(report)).toEqual([]);
    expect(report.predicates.agreement).toBe(false);
    expect(judgeVerifiesBundle(signed, scene.pubKeyring)).toBe(false);
  });
});
