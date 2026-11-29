/*
 * (e) Byzantine member: M3 signs inconsistent artifacts.
 *
 *  (e1) a view whose Merkle inclusion proof fails (deceitful fault),
 *  (e2) a double-signed pair of views for the same run (equivocation).
 *
 * In both variants the run still completes soundly over the correct views,
 * the blame function beta blames exactly the faulty member, never any
 * all-correct set, and the judge's re-verification is pure and public
 * (Definitions 7-8; Property: individual accountability).
 */

import {
  AresMigrationRun,
  MemberPhase,
  SignedView,
  buildMerkleTree,
  judgeBlame,
  judgeReport,
  judgeVerifies,
  signDigestHex,
  viewHeaderDigest,
} from "../../../main/typescript/index";
import { checkInvariants } from "../../../main/typescript/index";

import {
  ByzantineReader,
  makeCommittee,
  makeConfig,
  seedPublicState,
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

describe("Byzantine member is blamed and never a correct one", () => {
  test("(e1) view with a failing Merkle proof is rejected and blamed", async () => {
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

    // M3's reader is Byzantine: it keeps the honest header and signature
    // (so the signature verifies) but swaps k1's inclusion proof for k2's,
    // so the entry does not verify against the header state root.
    const byzantineM3 = new ByzantineReader(
      fixture.members[2].reader,
      (honest: SignedView): SignedView => {
        const k2Proof = honest.entries.find(
          (entry) => entry.key === "k2",
        )?.proof;
        if (k2Proof === undefined) {
          throw new Error("fixture error: no k2 entry to misuse");
        }
        return {
          header: honest.header,
          signature: honest.signature,
          entries: honest.entries.map((entry) =>
            entry.key === "k1" ? { ...entry, proof: k2Proof } : entry,
          ),
        };
      },
    );
    const members = [
      fixture.members[0],
      fixture.members[1],
      { ...fixture.members[2], reader: byzantineM3 },
    ];

    const run = new AresMigrationRun({
      config,
      members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
    });
    const outcome = await run.execute();
    expectCommitted(outcome);

    // The deceitful view was rejected at acceptance (Invariant 2).
    expect(outcome.evidence.rejectedViews).toHaveLength(1);
    expect(outcome.evidence.rejectedViews[0].view.header.readerId).toBe("M3");
    expect(outcome.evidence.rejectedViews[0].reason).toBe(
      "merkle-proof-failure",
    );
    // The run still commits soundly over the correct views: M1 and M2 cover
    // the whole scope, so completeness is unaffected.
    const finalState = await outcome.targetLedger.finalState();
    if (finalState === null) {
      throw new Error("target state unexpectedly null after commit");
    }
    expect(Object.fromEntries(finalState.entries())).toEqual({
      k1: "value-1",
      k2: "value-2",
    });

    // beta blames exactly the faulty member - never any all-correct set.
    const blamed = judgeBlame(outcome.evidence, fixture.pubKeyring);
    expect([...blamed]).toEqual(["M3"]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    // No correct member carries any violation entry.
    const report = judgeReport(outcome.evidence, fixture.pubKeyring);
    for (const entry of report.blame) {
      expect(entry.memberId).toBe("M3");
    }
    // Correct members terminate in Committed.
    expect(outcome.stateMachines[0].phase).toBe(MemberPhase.Committed);
    expect(outcome.stateMachines[1].phase).toBe(MemberPhase.Committed);
  });

  test("(e2) double-signed views (equivocation) are detected and blamed", async () => {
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

    // M3 double-signs: a second, different header for the same run over a
    // k1-only projection of its view, signed with M3's own key.
    const m3Reader = fixture.members[2].reader;
    const k1Entries = (await m3Reader.extractView(config)).entries.filter(
      (entry) => entry.key === "k1",
    );
    const injectedViews: SignedView[] = [];
    for (const k1Entry of k1Entries) {
      const honest = await m3Reader.extractView(config);
      const projection = [k1Entry];
      const header = {
        readerId: honest.header.readerId,
        height: honest.header.height,
        stateRoot: honest.header.stateRoot,
        viewRoot: buildMerkleTree(
          projection.map((entry) => ({
            key: entry.key,
            value: entry.value,
          })),
        ).root,
      };
      injectedViews.push({
        header,
        signature: signDigestHex(
          viewHeaderDigest(header),
          fixture.keyPairs["M3"].privateKey,
        ),
        entries: projection,
      } satisfies SignedView);
    }
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
      injectedViews,
    });
    const outcome = await run.execute();
    expectCommitted(outcome);

    // Exactly one of M3's two views is accepted; the equivocating one is
    // rejected as a duplicate submission by the same reader.
    const m3Accepted = outcome.evidence.acceptedViews.filter(
      (view) => view.header.readerId === "M3",
    );
    const m3Rejected = outcome.evidence.rejectedViews.filter(
      (record) => record.view.header.readerId === "M3",
    );
    expect(m3Accepted).toHaveLength(1);
    expect(m3Rejected).toHaveLength(1);

    // beta blames exactly M3 for the double signature.
    const blamed = judgeBlame(outcome.evidence, fixture.pubKeyring);
    expect([...blamed]).toEqual(["M3"]);
    const report = judgeReport(outcome.evidence, fixture.pubKeyring);
    expect(report.predicates.agreement).toBe(true);
    expect(report.predicates.soundness).toBe(true);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
  });
});
