import {
  AresMigrationRun,
  AresConfig,
  AresConfigError,
  ApprovalRecord,
  EvidenceBundle,
  IJudgeVerificationContext,
  JudgeRoundMessage,
  RunLog,
  SignedView,
  approvalDigest,
  digestConfig,
  generateMemberKeyPair,
  isVettedRun,
  isFullyVerified,
  judgeVerifies,
  judgeVerifiesBundle,
  judgeReport,
  roundStatementDigest,
  signDigestHex,
  signEndorsement,
  signProtocolRecord,
  viewClosureDigest,
  viewEntriesRoot,
  viewHeaderDigest,
  viewOpeningDigest,
} from "../../../main/typescript/index";
import {
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

async function committedFixture(
  memberIds = ["A"],
  overrides: Partial<AresConfig> = {},
  approvers?: readonly string[],
) {
  const notary = generateMemberKeyPair(memberIds[0]);
  const inputs = {
    ...overrides,
    notary,
    memberIds,
    quorumSize: Math.floor((2 * memberIds.length) / 3) + 1,
  };
  const fixture = makeCommittee(inputs);
  const config = makeConfig(inputs);
  const { target } = fixture;
  const invitation = fixture.members[0].expectedInstance!;
  seedPublicState(
    fixture.ledger,
    Object.fromEntries(config.scope.map((key) => [key, `value-${key}`])),
  );
  const outcome = await new AresMigrationRun({
    config,
    members: fixture.members,
    rounds: { approvers },
    notaryPublicKey: notary.publicKey,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: target,
  }).execute();
  if (outcome.status !== "committed") {
    throw new Error(outcome.detail);
  }
  const sourceCommitment = {
    ledgerId: fixture.ledger.ledgerId,
    height: config.cutoffHeight,
    committedStateRoots: await fixture.ledger.committedStateRootsAt(
      config.cutoffHeight,
    ),
  };
  const commit = await target.commitRecord();
  const state = await target.finalState();
  if (!commit || !state) throw new Error("no simulated ledger commit");
  const context = {
    bindings: { invitation, inspection: await target.inspectMigrator() },
    controllerActions: await target.readControllerActions(),
    sourceCommitment,
    ledgerReads: {
      source: {
        ledgerId: sourceCommitment.ledgerId,
        height: sourceCommitment.height,
        stateRoot: sourceCommitment.committedStateRoots[0],
      },
      target: {
        ledgerId: target.ledgerId,
        cfgDigest: outcome.evidence.cfgDigest,
        commit,
        state: Object.fromEntries(state),
        complete: true,
      },
    },
  };
  return { ...fixture, evidence: outcome.evidence, context, notary };
}

type Fixture = Awaited<ReturnType<typeof committedFixture>>;

/** Reissue the fixture's leader publication without duplicate off-chain
 * approval signatures. The independent target receipt is unchanged. */
function rawOnly(f: Fixture): EvidenceBundle {
  const record = f.evidence.commitRecord!;
  const commit = signProtocolRecord(
    f.evidence.cfgDigest,
    record.memberId,
    { ...record, approvals: [] },
    f.keyPairs[record.memberId].privateKey,
  );
  return {
    ...f.evidence,
    approvals: [],
    escrowCommitRecord: f.context.controllerActions.commit,
    commitRecord: commit,
    protocolRecords: f.evidence.protocolRecords.map((r) =>
      r.kind === "commit" ? commit : r,
    ),
    logRecords: f.evidence.logRecords.map((r) =>
      r.kind === "protocol" && r.record.kind === "commit"
        ? { ...r, record: commit }
        : r,
    ),
  };
}

function statement(f: Fixture, memberId: string, message: JudgeRoundMessage) {
  return {
    ...message,
    memberId,
    signature: signDigestHex(
      roundStatementDigest(
        f.evidence.config.migrationId,
        f.evidence.cfgDigest,
        memberId,
        message,
      ),
      f.keyPairs[memberId].privateKey,
    ),
  };
}

/** Close a small, synthetic header log. Only the producer signs a header;
 * the mailbox label has no role in authentication. */
function closedFixture(
  f: Fixture,
  entries: SignedView["entries"],
): EvidenceBundle {
  const e = f.evidence;
  const log = new RunLog(f.pubKeyring, e.config);
  const agreement = e.logRecords.find((r) => r.kind === "agreement");
  if (agreement?.kind !== "agreement") throw new Error("no signed agreement");
  log.publishAgreement(agreement.record);
  const header = {
    ...e.viewHeaders[0].header,
    viewRoot: viewEntriesRoot(entries),
    openingDigest: viewOpeningDigest(entries),
  };
  const digest = viewHeaderDigest(header);
  const signature = signDigestHex(
    digest,
    f.keyPairs[header.readerId].privateKey,
  );
  const view = { header, signature, entries };
  log.publishHeader(view);
  const payload = log.closurePayload();
  log.publishClosure({
    ...payload,
    signature: signDigestHex(
      viewClosureDigest(payload),
      f.keyPairs[payload.leaderId].privateKey,
    ),
  });
  return {
    ...e,
    viewHeaders: log.firstHeaders(),
    viewClosure: log.closure,
    logRecords: log.records(),
    viewOpenings: [{ view, holderId: "mailbox", headerDigest: digest }],
  };
}

describe("W6 public verifier", () => {
  test("reports five named checks and does not infer a ledger read", async () => {
    const { evidence, pubKeyring } = await committedFixture();
    const report = judgeReport(evidence, pubKeyring);
    expect(Object.keys(report.checks)).toEqual(["B1", "B2", "B3", "B4", "B5"]);
    expect(report.predicates).not.toHaveProperty("fairness");
    expect(report.checks.B5.status).toBe("unknown");
    expect(report.blame).toEqual([]);
    expect(report.vetted).toBe(true);
  });

  test("a verified raw receipt needs no duplicate off-chain approvals", async () => {
    const f = await committedFixture();
    const e = rawOnly(f);
    const report = judgeReport(e, f.pubKeyring, undefined, f.context);
    expect(report.vetted).toBe(true);
    expect(isVettedRun(e, f.pubKeyring, f.context)).toBe(true);
    expect(report.escrowFindings).toEqual([]);
    expect(report.unattributedFindings).toEqual([]);
    expect(report.artifactFindings).toEqual([]);
    expect(judgeVerifies(e, f.pubKeyring, undefined, f.context)).toBe(true);
    expect(isFullyVerified(report)).toBe(true);
  });

  test("a partial bundle cannot project two source keys onto one target", async () => {
    const f = await committedFixture();
    const config = { ...f.evidence.config, identityMap: { k1: "k2" } };
    const partial = {
      ...f.evidence,
      config,
      cfgDigest: digestConfig(config),
      viewOpenings: [],
    };
    expect(() =>
      judgeReport(partial, f.pubKeyring, undefined, f.context),
    ).toThrow(AresConfigError);
  });

  test("a standalone raw commit attributes delivery without establishing B4", async () => {
    const f = await committedFixture();
    const e = rawOnly(f);
    const { ledgerReads, controllerActions } = f.context;
    const raw = controllerActions.commit!;
    const target = {
      ...ledgerReads.target,
      migratorAddress: controllerActions.migratorAddress,
      rawCommit: raw,
    };
    const context = {
      ...f.context,
      controllerActions: undefined,
      ledgerReads: { ...ledgerReads, target },
    };
    const report = judgeReport(e, f.pubKeyring, undefined, context);
    expect(report.checks.B5).toEqual({ status: "clear", members: [] });
    expect(report.checks.B4).toEqual({ status: "unknown", members: [] });
    expect(isFullyVerified(report)).toBe(false);
    expect(report.vetted).toBe(true);
    expect(isVettedRun(e, f.pubKeyring, context)).toBe(true);
    expect(report.escrowFindings).toEqual([]);
    const check = (t: typeof target) =>
      judgeReport(e, f.pubKeyring, undefined, {
        ...context,
        ledgerReads: { ...ledgerReads, target: { ...t, state: {} } },
      }).checks.B5;
    expect(check(target)).toEqual({ status: "violation", members: ["A"] });
    for (const t of [
      { ...target, migratorAddress: "another-deployment" },
      { ...target, rawCommit: { ...raw, dStar: `0x${"12".repeat(32)}` } },
      {
        ...target,
        rawCommit: { ...raw, transactionCount: raw.transactionCount + 1 },
      },
    ])
      expect(check(t)).toEqual({ status: "unknown", members: [] });
  });

  test("a scoped state contradiction is still provable when approvers cannot be attributed", async () => {
    const f = await committedFixture();
    const { controllerActions, ledgerReads } = f.context;
    const raw = controllerActions.commit!;
    const target = {
      ...ledgerReads.target,
      migratorAddress: controllerActions.migratorAddress,
      state: {},
    };
    const context = {
      ...f.context,
      controllerActions: undefined,
      ledgerReads: { ...ledgerReads, target },
    };
    const report = (ctx: IJudgeVerificationContext) =>
      judgeReport(f.evidence, f.pubKeyring, undefined, ctx);
    for (const ctx of [
      context,
      // Even if a legacy name resembles a controller key it is not raw evidence.
      {
        ...context,
        ledgerReads: { ...ledgerReads, target: { ...target, commit: raw } },
      },
      {
        ...context,
        bindings: undefined,
        ledgerReads: {
          ...ledgerReads,
          target: { ...target, rawCommit: raw },
        },
      },
    ]) {
      const r = report(ctx);
      expect(r.checks.B5).toEqual({ status: "violation", members: [] });
      expect(r.predicates.soundness).toBe(false);
      expect(r.blame).toEqual([]);
    }
    expect(
      report({
        ...context,
        ledgerReads: {
          ...ledgerReads,
          target: { ...target, migratorAddress: undefined },
        },
      }).checks.B5,
    ).toEqual({ status: "unknown", members: [] });
  });
  test("B5 names only committed controllers, even without any off-chain approvals", async () => {
    const f = await committedFixture(["A", "B", "C", "D"], {}, ["A", "C", "D"]);
    const e = rawOnly(f);
    const { ledgerReads, controllerActions } = f.context;
    const target = { ...ledgerReads.target, state: {} };
    const context = { ...f.context, ledgerReads: { ...ledgerReads, target } };
    const check = (ctx: IJudgeVerificationContext) =>
      judgeReport(e, f.pubKeyring, undefined, ctx).checks.B5;
    expect(check(context)).toEqual({
      status: "violation",
      members: ["A", "C", "D"],
    });
    for (const ctx of [
      { ...context, bindings: undefined },
      { ...context, controllerActions: undefined },
      {
        ...context,
        controllerActions: {
          ...controllerActions,
          migratorAddress: "different",
        },
      },
      {
        ...context,
        controllerActions: { ...controllerActions, ledgerId: "different" },
      },
      {
        ...context,
        ledgerReads: {
          ...ledgerReads,
          target: { ...target, cfgDigest: "ab".repeat(32) },
        },
      },
      {
        ...context,
        ledgerReads: {
          ...ledgerReads,
          target: {
            ...target,
            commit: { ...target.commit, approvers: ["A", "B", "C"] },
          },
        },
      },
      {
        ...context,
        ledgerReads: {
          ...ledgerReads,
          target: {
            ...target,
            commit: {
              ...target.commit,
              transactionCount: target.commit.transactionCount + 1,
            },
          },
        },
      },
      {
        ...context,
        bindings: {
          ...context.bindings,
          inspection: { ...context.bindings.inspection, threshold: 1 },
        },
      },
      {
        ...context,
        bindings: {
          ...context.bindings,
          invitation: {
            ...context.bindings.invitation,
            migrationId: "another",
          },
        },
      },
    ])
      expect(check(ctx)).toEqual({ status: "unknown", members: [] });
  });

  test("B4 compares individual accepted target actions to complete authenticated replay", async () => {
    const f = await committedFixture(["A", "B", "C", "D"]);
    const actions = f.context.controllerActions;
    const [prepare] = actions.prepares;
    const wrong = {
      ...prepare,
      dStar: `0x${"12".repeat(32)}`,
      controllers: [prepare.controllers[1]],
    };
    const ctx = {
      ...f.context,
      controllerActions: { ...actions, prepares: [...actions.prepares, wrong] },
    };
    const e = rawOnly(f);
    expect(judgeReport(e, f.pubKeyring, undefined, ctx).checks.B4).toEqual({
      status: "violation",
      members: ["B"],
    });
    expect(
      judgeReport({ ...e, viewOpenings: [] }, f.pubKeyring, undefined, ctx)
        .checks.B4,
    ).toEqual({ status: "unknown", members: [] });
    expect(
      judgeReport(e, f.pubKeyring, undefined, {
        ...ctx,
        sourceCommitment: { ...ctx.sourceCommitment, committedStateRoots: [] },
      }).checks.B4,
    ).toEqual({ status: "unknown", members: [] });
    const approving = {
      ...ctx,
      ledgerReads: undefined,
      controllerActions: {
        ...actions,
        approvals: { ...wrong, controllers: [prepare.controllers[2]] },
        commit: null,
      },
    };
    expect(
      judgeReport(e, f.pubKeyring, undefined, approving).checks.B4,
    ).toEqual({ status: "violation", members: ["C"] });
    expect(
      judgeReport(e, f.pubKeyring, undefined, {
        ...ctx,
        controllerActions: {
          ...ctx.controllerActions,
          migratorAddress: "other",
        },
      }).checks.B4,
    ).toEqual({ status: "unknown", members: [] });
  });

  test("the public verdict is not a bundle-only consistency check", async () => {
    const f = await committedFixture();
    const report = judgeReport(f.evidence, f.pubKeyring, undefined, f.context);
    expect(isFullyVerified(report)).toBe(true);
    expect(judgeVerifiesBundle(f.evidence, f.pubKeyring)).toBe(true);
    expect(judgeVerifies(f.evidence, f.pubKeyring)).toBe(false);
    for (const name of ["B1", "B2", "B3", "B4", "B5"] as const) {
      for (const check of [
        undefined,
        { status: "unknown", members: [] },
        { status: "violation", members: ["A"] },
      ]) {
        expect(
          isFullyVerified({
            ...report,
            checks: { ...report.checks, [name]: check },
          }),
        ).toBe(false);
      }
    }
    expect(
      judgeVerifies(f.evidence, f.pubKeyring, undefined, {
        ...f.context,
        controllerActions: { ...f.context.controllerActions, prepares: [] },
      }),
    ).toBe(false);
    const { ledgerReads } = f.context;
    for (const target of [
      { ...ledgerReads.target, complete: false },
      {
        ...ledgerReads.target,
        state: { ...ledgerReads.target.state, extra: "unexpected" },
      },
    ]) {
      expect(
        judgeReport(f.evidence, f.pubKeyring, undefined, {
          ...f.context,
          ledgerReads: { ...ledgerReads, target },
        }).checks.B5,
      ).toEqual({ status: "unknown", members: [] });
    }
  });

  test("B2 compares independently endorsed configurations only for the same invitation", async () => {
    const f = await committedFixture(["A", "B", "C", "D"]);
    const witness = (config: AresConfig) => {
      const digest = digestConfig(config);
      return {
        config,
        cfgDigest: digest,
        configEndorsements: [
          {
            memberId: "C",
            signature: signEndorsement(digest, digest, f.keyPairs.C.privateKey),
          },
        ],
      };
    };
    const propose = { ...f.evidence.config, budgets: { roundMs: 42_000 } };
    const second = witness(propose);
    const check = (other: typeof second) =>
      judgeReport(f.evidence, f.pubKeyring, undefined, {
        ...f.context,
        configWitnesses: [other],
      });
    const report = check(second);
    expect(report.checks.B2).toEqual({ status: "violation", members: ["C"] });
    expect(report.predicates.soundness).toBe(true);
    expect(isFullyVerified(report)).toBe(false);
    for (const unrelated of [
      witness(f.evidence.config),
      witness({ ...propose, migrationId: "other-run" }),
      witness({ ...propose, migratorAddress: "other-deployment" }),
      witness({ ...propose, scope: ["different-invitation"] }),
      { ...second, cfgDigest: f.evidence.cfgDigest },
      {
        ...second,
        configEndorsements: f.evidence.configEndorsements.slice(0, 1),
      },
    ])
      expect(check(unrelated).checks.B2.members).toEqual([]);
  });

  test("vetted requires every signature; an authentic complaint disqualifies but does not accuse", async () => {
    const { evidence, pubKeyring, keyPairs } = await committedFixture();
    for (const field of [
      "configEndorsements",
      "cStarEndorsements",
      "dStarEndorsements",
      "approvals",
    ] as const) {
      expect(isVettedRun({ ...evidence, [field]: [] }, pubKeyring)).toBe(false);
    }
    const complaint = signProtocolRecord(
      evidence.cfgDigest,
      "A",
      {
        kind: "complaint",
        check: "prepared-pair",
        artifact: "observed tuple",
      },
      keyPairs.A.privateKey,
    );
    const withComplaint = {
      ...evidence,
      protocolRecords: [...evidence.protocolRecords, complaint],
    };
    expect(judgeReport(withComplaint, pubKeyring).blame).toEqual([]);
    expect(isVettedRun(withComplaint, pubKeyring)).toBe(false);
    expect(
      isVettedRun(
        {
          ...evidence,
          protocolRecords: [
            ...evidence.protocolRecords,
            {
              ...complaint,
              signature: new Uint8Array(64),
            },
          ],
        },
        pubKeyring,
      ),
    ).toBe(true);
  });

  test("escrow commit without leader commit is incomplete, not an abort or evidence against a member", async () => {
    const { evidence, pubKeyring } = await committedFixture();
    const report = judgeReport(
      {
        ...evidence,
        commitRecord: null,
        protocolRecords: evidence.protocolRecords.filter(
          (r) => r.kind !== "commit",
        ),
      },
      pubKeyring,
    );
    expect(report.predicates).toMatchObject({
      committed: true,
      completeness: false,
    });
    expect(report.blame).toEqual([]);
  });

  test("a valid signature from outside the agreement cannot veto unanimity or stand for the leader", async () => {
    const f = await committedFixture();
    const outsider = generateMemberKeyPair("outside");
    const keys = { ...f.pubKeyring, outside: outsider.publicKey };
    const complaint = signProtocolRecord(
      f.evidence.cfgDigest,
      "outside",
      {
        kind: "complaint",
        check: "prepared-pair",
        artifact: "observer",
      },
      outsider.privateKey,
    );
    expect(
      isVettedRun(
        {
          ...f.evidence,
          protocolRecords: [...f.evidence.protocolRecords, complaint],
        },
        keys,
      ),
    ).toBe(true);
    const records = f.evidence.protocolRecords.map((record) =>
      record.kind !== "commit"
        ? record
        : {
            ...record,
            signature: signDigestHex("ff".repeat(32), outsider.privateKey),
          },
    );
    const report = judgeReport(
      { ...f.evidence, protocolRecords: records },
      keys,
    );
    expect(report.vetted).toBe(false);
    expect(report.predicates.completeness).toBe(false);
    expect(report.blame).toEqual([]);
  });

  test("B1 names only actual cfg signers; a changed cfg beside their original signatures is not signed", async () => {
    const f = await committedFixture(["A", "B", "C", "D"]);
    const bad = {
      ...f.context,
      bindings: {
        ...f.context.bindings,
        inspection: { ...f.context.bindings.inspection, threshold: 1 },
      },
    };
    const configEndorsements = f.evidence.configEndorsements.map((e) =>
      e.memberId === "D" ? { ...e, signature: new Uint8Array(64) } : e,
    );
    expect(
      judgeReport(
        { ...f.evidence, configEndorsements },
        f.pubKeyring,
        undefined,
        bad,
      ).checks.B1.members,
    ).toEqual(["A", "B", "C"]);
    expect(
      judgeReport(
        {
          ...f.evidence,
          config: { ...f.evidence.config, migratorAddress: "other" },
        },
        f.pubKeyring,
        undefined,
        bad,
      ).checks.B1.members,
    ).toEqual([]);
  });

  test.each(["cfg", "c-star", "d-star"] as const)(
    "B2 requires two verifying messages in the same %s round",
    async (round) => {
      const f = await committedFixture();
      const second = statement(f, "A", { round, digest: "ab".repeat(32) });
      const check = (s: typeof second) =>
        judgeReport(
          {
            ...f.evidence,
            roundStatements: [...(f.evidence.roundStatements ?? []), s],
          },
          f.pubKeyring,
        ).checks.B2;
      expect(check(second).members).toEqual(["A"]);
      expect(
        check({ ...second, signature: new Uint8Array(64) }).members,
      ).toEqual([]);
    },
  );

  test("B3 distinguishes a signed invalid proof from proof bytes substituted by a holder", async () => {
    const f = await committedFixture();
    const v = f.evidence.viewOpenings[0].view;
    const entries = v.entries.map((entry) => ({
      ...entry,
      proof: { ...entry.proof, leafHash: "00".repeat(32) },
    }));
    const signed = closedFixture(f, entries);
    expect(
      judgeReport(signed, f.pubKeyring, undefined, f.context).checks.B3.members,
    ).toEqual(["A"]);
    const unrelated = {
      ...f.evidence,
      viewOpenings: [
        { ...f.evidence.viewOpenings[0], view: { ...v, entries } },
      ],
    };
    const report = judgeReport(unrelated, f.pubKeyring, undefined, f.context);
    expect(report.openingsComplete).toBe(false);
    expect(report.checks.B3.members).toEqual([]);
    expect(report.checks.B4.status).toBe("unknown");
  });

  test("B4 replays the authenticated closed set, not acceptedViews or a holder's absence", async () => {
    const f = await committedFixture();
    const check = (e: EvidenceBundle) =>
      judgeReport(e, f.pubKeyring, undefined, f.context);
    const missingKey = closedFixture(
      f,
      f.evidence.viewOpenings[0].view.entries.slice(1),
    );
    expect(check(missingKey).checks.B4.members).toEqual(["A"]);
    expect(check({ ...missingKey, viewOpenings: [] }).checks.B4).toEqual({
      status: "unknown",
      members: [],
    });
    expect(
      check({ ...f.evidence, acceptedViews: [] }).recompute.expectedDStar,
    ).toBe(f.evidence.dStarDigest);
    const cStar = "aa".repeat(32);
    const dStar = "bb".repeat(32);
    const prepared = statement(f, "A", { round: "prepare", cStar, dStar });
    const approval: ApprovalRecord = {
      memberId: "A",
      cStar,
      dStar,
      signature: signDigestHex(
        approvalDigest(f.evidence.cfgDigest, cStar, dStar),
        f.keyPairs.A.privateKey,
      ),
    };
    expect(
      check({ ...f.evidence, approvals: [approval] }).checks.B4.members,
    ).toEqual(["A"]);
    expect(
      check({ ...f.evidence, roundStatements: [prepared] }).checks.B4.members,
    ).toEqual(["A"]);
  });

  test("B5 authenticates the source and committed pair independently of every opening", async () => {
    const f = await committedFixture();
    const { ledgerReads } = f.context;
    const e = {
      ...f.evidence,
      viewOpenings: [],
      acceptedViews: [],
      viewClosure: null,
      finalTargetState: {},
    };
    const check = (reads: typeof ledgerReads, bundle: EvidenceBundle = e) =>
      judgeReport(bundle, f.pubKeyring, undefined, {
        ...f.context,
        ledgerReads: reads,
      }).checks.B5;
    expect(check(ledgerReads).status).toBe("clear");
    const missing = {
      ...ledgerReads,
      target: { ...ledgerReads.target, state: {} },
    };
    expect(check(missing)).toEqual({ status: "violation", members: ["A"] });
    expect(
      check({
        ...ledgerReads,
        target: {
          ...ledgerReads.target,
          state: { k1: "different" },
          complete: false,
        },
      }),
    ).toEqual({ status: "violation", members: ["A"] });
    expect(
      check({ ...missing, target: { ...missing.target, complete: false } })
        .status,
    ).toBe("unknown");
    expect(
      check({ ...missing, source: { ...missing.source, height: 7 } }).status,
    ).toBe("unknown");
    expect(check(missing, { ...e, sourceProofs: [] }).status).toBe("unknown");
    const wrongPair = {
      ...missing,
      target: {
        ...missing.target,
        commit: { ...missing.target.commit, dStar: `0x${"ff".repeat(32)}` },
      },
    };
    expect(check(wrongPair).members).toEqual([]);
  });

  test("a commit carries the first quorum in log order, even when all invitees vetted", async () => {
    const f = await committedFixture(["A", "B", "C", "D"]);
    const record = f.evidence.commitRecord!;
    expect(record.cStarEndorsements.map((e) => e.memberId)).toEqual([
      "A",
      "B",
      "C",
    ]);
    expect(isVettedRun(f.evidence, f.pubKeyring)).toBe(true);
    // The leader's aggregate is not an independent time ordering. Removing
    // one of the first voters' individual publications invalidates this E*.
    const withoutFirstVote = {
      ...f.evidence,
      logRecords: f.evidence.logRecords.filter(
        (row) =>
          !(
            row.kind === "protocol" &&
            row.record.kind === "c-star-vote" &&
            row.record.memberId === "A"
          ),
      ),
    };
    expect(isVettedRun(withoutFirstVote, f.pubKeyring)).toBe(false);
    for (const endorsements of [
      f.evidence.cStarEndorsements,
      [...record.cStarEndorsements].reverse(),
      f.evidence.cStarEndorsements.slice(1),
    ]) {
      const report = judgeReport(
        {
          ...f.evidence,
          commitRecord: { ...record, cStarEndorsements: endorsements },
        },
        f.pubKeyring,
      );
      expect(report.predicates.endorsementDiscipline).toBe(false);
      expect(report.blame).toEqual([]);
    }
  });

  test("B5 indexes only migrated values at digest granularity", async () => {
    const f = await committedFixture(["A"], {
      scope: ["alpha/ref", "beta/value"],
      application: { contracts: ["mock-contract"], domains: ["alpha", "beta"] },
      referencePolicy: { alpha: "referenced" },
      migrationGranularity: "digest",
    });
    expect(
      judgeReport(
        { ...f.evidence, viewOpenings: [] },
        f.pubKeyring,
        undefined,
        f.context,
      ).checks.B5.status,
    ).toBe("clear");
  });

  test("a bare notarization is not a chain-backed B5 contradiction", async () => {
    const f = await committedFixture(["A"], { proofFormat: "notarization" });
    expect(
      judgeReport(f.evidence, f.pubKeyring, undefined, f.context).checks.B3,
    ).toEqual({ status: "clear", members: [] });
    expect(() =>
      judgeReport(
        f.evidence,
        f.pubKeyring,
        generateMemberKeyPair("other-notary").publicKey,
        f.context,
      ),
    ).toThrow("differs from the endorsed configuration");
    const ledgerReads = {
      ...f.context.ledgerReads,
      target: { ...f.context.ledgerReads.target, state: {} },
    };
    const sourceProofs = f.evidence.viewOpenings[0].view.entries.map(
      (entry) => ({
        ...ledgerReads.source,
        entry: { ...entry, proof: { ...entry.proof, path: [] } },
      }),
    );
    expect(sourceProofs[0].entry.notarization).toBeDefined();
    expect(
      judgeReport(
        { ...f.evidence, sourceProofs },
        f.pubKeyring,
        f.notary.publicKey,
        { ...f.context, ledgerReads },
      ).checks.B5,
    ).toEqual({ status: "unknown", members: [] });
  });
});
