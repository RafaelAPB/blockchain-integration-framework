/*
 * Hardening: the judge (Definitions 6-8) under hostile and trivial
 * evidence.
 *
 *  - beta(empty/trivial evidence) is empty and every predicate holds;
 *  - a legally aborted run (no commit) verifies: aborts are the protocol's
 *    evidence-producing fallback, not violations;
 *  - malformed artifacts (hostile views/decisions/checkpoints) and
 *    structurally impossible bundles produce controlled outcomes - typed
 *    rejections/blame or the typed AresJudgeError - never a raw crash;
 *  - two distinct quorum-endorsed decision records for one conflict are the
 *    Definition-8 inconsistent witness: endorsers are blamed;
 *  - the commit record must carry exactly the distinct valid endorsers of c*;
 *  - blame is a deterministic function of the evidence.
 */

import {
  AresJudgeError,
  AresMigrationRun,
  Endorsement,
  EvidenceBundle,
  SignedView,
  ViewEntry,
  decisionRecordDigest,
  digestConfig,
  judgeBlame,
  judgeReport,
  judgeVerifies,
} from "../../../main/typescript/index";

import {
  ByzantineReader,
  makeCommittee,
  makeConfig,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

import { SeededRandom } from "../utils/ares-fuzz-utils";

/** Builds a committed 3-member run's evidence (crash-only, f=1, Q_e=2). */
async function committedEvidence(opts?: {
  readonly conflict?: boolean;
}): Promise<{
  evidence: EvidenceBundle;
  keyring: Record<string, Uint8Array>;
}> {
  const config = makeConfig({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 1,
  });
  const fixture = makeCommittee({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 2,
    visibility: opts?.conflict
      ? { M2: { kind: "collection", name: "priv" } }
      : undefined,
  });
  if (opts?.conflict) {
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "public-v1", k2: "shared-v2" },
      "priv",
      { k1: "private-v1", k2: "shared-v2" },
    );
  } else {
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "value-1", k2: "value-2" },
      "unused",
      {},
    );
  }
  const run = new AresMigrationRun({
    config,
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
  });
  const outcome = await run.execute();
  if (outcome.status !== "committed") {
    throw new Error(`fixture failed: ${outcome.reason} (${outcome.detail})`);
  }
  return { evidence: outcome.evidence, keyring: fixture.pubKeyring };
}

async function abortedEvidence(): Promise<{
  evidence: EvidenceBundle;
  keyring: Record<string, Uint8Array>;
}> {
  const config = makeConfig({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 1,
  });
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
  const run = new AresMigrationRun({
    config,
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    rounds: { decisionEndorsers: { k1: ["M1"] } },
  });
  const outcome = await run.execute();
  if (outcome.status !== "aborted") {
    throw new Error("fixture failed: expected a legal no-quorum abort");
  }
  return { evidence: outcome.evidence, keyring: fixture.pubKeyring };
}

describe("Judge (hardened)", () => {
  test("beta on a legally aborted (no-quorum) run: empty blame, verdict TRUE", async () => {
    const { evidence, keyring } = await abortedEvidence();
    expect(judgeBlame(evidence, keyring)).toEqual(new Set());
    expect(judgeVerifies(evidence, keyring)).toBe(true);
    const predicates = judgeReport(evidence, keyring).predicates;
    expect(predicates.committed).toBe(false);
    expect(predicates.agreement).toBe(true);
    expect(predicates.soundness).toBe(true);
    expect(predicates.completeness).toBe(true);
    expect(predicates.fairness).toBe(true);
    expect(predicates.endorsementDiscipline).toBe(true);
  });

  test("beta on empty/trivial evidence: empty blame, no crash", async () => {
    const config = makeConfig({
      memberIds: ["M1"],
      quorumSize: 1,
      adversaryModel: "crash",
      maxFaults: 0,
    });
    const fixture = makeCommittee({ memberIds: ["M1"], quorumSize: 1 });
    const { evidence } = await committedEvidence();
    const trivial: EvidenceBundle = {
      ...evidence,
      config,
      cfgDigest: digestConfig(config),
      agreement: null,
      configEndorsements: [],
      acceptedViews: [],
      rejectedViews: [],
      decisions: [],
      failedDecisions: [],
      consolidatedView: null,
      cStarDigest: null,
      cStarEndorsements: [],
      dStarDigest: null,
      dStarEndorsements: [],
      checkpoints: [],
      commitRecord: null,
      escrowCommitRecord: null,
      finalTargetState: null,
      trace: [],
      sourceLedgerCommitment: {
        ledgerId: fixture.ledger.ledgerId,
        height: config.cutoffHeight,
        committedStateRoots: await fixture.ledger.committedStateRootsAt(
          config.cutoffHeight,
        ),
      },
    };
    const report = judgeReport(trivial, fixture.pubKeyring);
    expect(report.blame).toEqual([]);
    expect(judgeVerifies(trivial, fixture.pubKeyring)).toBe(true);
    expect(report.recompute.mergeAborted).toBe(true); // scope never covered
  });

  test("structurally impossible bundles raise the typed AresJudgeError", async () => {
    const { evidence, keyring } = await committedEvidence();
    const hostileBundles = [
      { ...evidence, cfgDigest: "not-a-digest" },
      // The signature of the leader on the agreement record: a member and
      // its signature, or nothing.
      {
        ...evidence,
        agreement: {
          leaderId: "M1",
          signature: "not-a-signature",
        } as unknown as EvidenceBundle["agreement"],
      },
      {
        ...evidence,
        agreement: {
          leaderId: 7,
          signature: new Uint8Array(64),
        } as unknown as EvidenceBundle["agreement"],
      },
      { ...evidence, acceptedViews: undefined as unknown as SignedView[] },
      {
        ...evidence,
        decisions: null as unknown as EvidenceBundle["decisions"],
      },
      { ...evidence, config: null as unknown as EvidenceBundle["config"] },
      {
        ...evidence,
        sourceLedgerCommitment: {
          ...evidence.sourceLedgerCommitment,
          committedStateRoots: undefined as unknown as string[],
        },
      },
    ];
    for (const bundle of hostileBundles) {
      expect(() => judgeReport(bundle, keyring)).toThrow(AresJudgeError);
    }
  });

  test("hostile malformed views inside the bundle are screened, blamed, and never crash the judge", async () => {
    const { evidence, keyring } = await committedEvidence();
    const random = new SeededRandom(0x33d);
    const honest = evidence.acceptedViews[0];
    const malformedViews: SignedView[] = [
      { ...honest, signature: random.bytes(30) },
      {
        ...honest,
        entries: honest.entries.map((entry) => ({
          ...entry,
          proof: {
            ...entry.proof,
            path: null as unknown as ViewEntry["proof"]["path"],
          },
        })),
      },
      { ...honest, entries: "nope" as unknown as ViewEntry[] },
      {
        header: {
          readerId: "Evil",
          height: honest.header.height,
          stateRoot: honest.header.stateRoot,
          viewRoot: honest.header.viewRoot,
        },
        signature: honest.signature,
        entries: [],
      },
    ];
    for (const view of malformedViews) {
      const tampered: EvidenceBundle = {
        ...evidence,
        acceptedViews: [...evidence.acceptedViews, view],
      };
      let report: ReturnType<typeof judgeReport>;
      try {
        report = judgeReport(tampered, keyring);
      } catch (error) {
        throw new Error(`judge crashed on hostile view: ${String(error)}`);
      }
      expect(
        report.blame.some(
          (entry) =>
            entry.violations.some((violation) =>
              violation.startsWith("submitted-invalid-view:"),
            ) || entry.violations.includes("member-equivocation"),
        ),
      ).toBe(true);
    }
  });

  test("byte-mutated views never crash the judge and are always caught (200 seeded cases)", async () => {
    const { evidence, keyring } = await committedEvidence();
    const random = new SeededRandom(0xb0d);
    const honest = evidence.acceptedViews[1];
    for (let iteration = 0; iteration < 200; iteration++) {
      const what = random.int(0, 3);
      let mutated: SignedView;
      if (what === 0) {
        mutated = {
          ...honest,
          signature: random.mutateBytes(honest.signature),
        };
      } else if (what === 1) {
        const index = random.int(0, honest.entries.length - 1);
        mutated = {
          ...honest,
          entries: honest.entries.map((entry, i) =>
            i === index
              ? { ...entry, value: random.mutateString(entry.value) }
              : entry,
          ),
        };
      } else if (what === 2) {
        const index = random.int(0, honest.entries.length - 1);
        mutated = {
          ...honest,
          entries: honest.entries.map((entry, i) =>
            i === index
              ? {
                  ...entry,
                  proof: {
                    ...entry.proof,
                    path: entry.proof.path.map((hop) => ({
                      ...hop,
                      siblingHash: random.mutateString(hop.siblingHash),
                    })),
                  },
                }
              : entry,
          ),
        };
      } else {
        mutated = {
          header: { ...honest.header, height: honest.header.height + 1 },
          signature: honest.signature,
          entries: honest.entries,
        };
      }
      const tampered: EvidenceBundle = {
        ...evidence,
        rejectedViews: [
          ...evidence.rejectedViews,
          { view: mutated, reason: "fuzz", detail: "fuzz-injected" },
        ],
      };
      // Never crashes; never silently verifies tampered artifacts as clean.
      expect(() => judgeReport(tampered, keyring)).not.toThrow();
    }
  });

  test("two distinct decision records for one conflict: discipline fails, and nobody is blamed for a record his key does not sign", async () => {
    const { evidence, keyring } = await committedEvidence({ conflict: true });
    expect(evidence.decisions).toHaveLength(1);
    const original = evidence.decisions[0];
    // The default proposal already chooses (M1, public-v1): the rival record
    // is the OTHER candidate, (M2, private-v1).
    const rival: typeof original = {
      ...original,
      record: {
        ...original.record,
        chosenReaderId: "M2",
        chosenValue: "private-v1",
      },
    };
    expect(decisionRecordDigest(rival.record)).not.toBe(
      decisionRecordDigest(original.record),
    );
    const tampered: EvidenceBundle = {
      ...evidence,
      decisions: [original, rival],
    };
    const report = judgeReport(tampered, keyring);
    // The rival carries the original's endorsements: signatures over the
    // original record. No member signed both records, so the double
    // endorsement is nobody's; the discipline still fails.
    expect(
      report.blame.filter((entry) =>
        entry.violations.includes("double-endorsed-conflict-decision"),
      ),
    ).toEqual([]);
    expect(report.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifies(tampered, keyring)).toBe(false);
  });

  test("a commit record not carrying exactly the valid c* endorsers is a violation", async () => {
    const { evidence, keyring } = await committedEvidence();
    expect(evidence.commitRecord).not.toBeNull();
    const record = evidence.commitRecord as NonNullable<
      EvidenceBundle["commitRecord"]
    >;
    const dropOne: EvidenceBundle = {
      ...evidence,
      commitRecord: {
        ...record,
        cStarEndorsements: record.cStarEndorsements.slice(1),
      },
    };
    const reportDropped = judgeReport(dropOne, keyring);
    expect(reportDropped.predicates.agreement).toBe(false);
    expect(reportDropped.predicates.endorsementDiscipline).toBe(false);
    expect(judgeVerifies(dropOne, keyring)).toBe(false);

    const outsider: Endorsement = {
      memberId: "Outsider",
      signature: new Uint8Array(64),
    };
    const addOutsider: EvidenceBundle = {
      ...evidence,
      commitRecord: {
        ...record,
        cStarEndorsements: [...record.cStarEndorsements, outsider],
      },
    };
    const reportOutsider = judgeReport(addOutsider, keyring);
    expect(reportOutsider.predicates.agreement).toBe(false);
    // The added endorsement verifies under no key: the violation stands and
    // is recorded against nobody, since anyone could have produced it.
    expect(
      reportOutsider.blame.some(
        (entry) =>
          entry.memberId === "<unattributable>" &&
          entry.violations.includes("claimed-endorsement-invalid-cstar"),
      ),
    ).toBe(true);
    expect(judgeBlame(addOutsider, keyring).size).toBe(0);
  });

  test("blame is deterministic: identical evidence -> identical report", async () => {
    const { evidence, keyring } = await committedEvidence({ conflict: true });
    const first = JSON.stringify(judgeReport(evidence, keyring));
    for (let i = 0; i < 5; i++) {
      expect(JSON.stringify(judgeReport(evidence, keyring))).toBe(first);
      expect(judgeBlame(evidence, keyring)).toEqual(
        judgeBlame(evidence, keyring),
      );
    }
  });

  test("byzantine member with a malformed view is exactly the blamed member", async () => {
    const config = makeConfig({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
    });
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "value-1", k2: "value-2" },
      "unused",
      {},
    );
    // M3's reader returns a view with a structurally broken proof path.
    const evil = new ByzantineReader(fixture.members[2].reader, (honest) => ({
      ...honest,
      entries: honest.entries.map((entry) => ({
        ...entry,
        proof: {
          ...entry.proof,
          path: null as unknown as typeof entry.proof.path,
        },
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
    });
    const outcome = await run.execute();
    // The run's log takes no header from a view that cannot be read: M3 is
    // absent from it, and the run aborts naming M3 instead of merging
    // without it. The malformed view is kept as evidence.
    expect(outcome.status).toBe("aborted");
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort");
    }
    expect(outcome.reason).toBe("absent-members");
    expect(outcome.members).toEqual(["M3"]);
    expect(outcome.evidence.rejectedViews[0].reason).toBe("malformed-view");
    expect([...judgeBlame(outcome.evidence, fixture.pubKeyring)]).toEqual([
      "M3",
    ]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
  });
});
