/*
 * The run's log: one publication per artifact. The agreement record, signed
 * by the leader, opens it. Closure selects at most one authenticated header
 * per agreement member - the first one published. Publishing the same header again
 * changes nothing; a second, different header of a member is kept as
 * evidence of equivocation without replacing the first; a view the member's
 * key does not sign is no publication of that member and is refused, and so
 * is a view of a member outside the agreement record: the members of a run
 * are the members that agreed to its configuration.
 */

import {
  AgreementRecord,
  AresMigrationRun,
  Endorsement,
  RunLog,
  RunLogRecordConflictError,
  SignedView,
  agreementRecordDigest,
  acceptSignedView,
  digestConfig,
  endorsementDigest,
  protocolRecordDigest,
  signDigestHex,
  signEndorsement,
  signedHeaderOf,
  signProtocolRecord,
  verifyDigestHex,
  viewClosureDigest,
  viewHeaderDigest,
} from "../../../main/typescript/index";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3", "M4"];

/** The configuration the fixtures of this suite run under (Q_e = 3). */
function config(): ReturnType<typeof makeConfig> {
  return makeConfig({
    memberIds: [...MEMBER_IDS],
    quorumSize: 3,
  });
}

/** The leader of the committee: its first member. */
const LEADER = "M1";

/** The agreement record as the run publishes it: signed by the leader. */
function signedByTheLeader(
  fixture: CommitteeFixture,
  record: {
    readonly config: ReturnType<typeof config>;
    readonly cfgDigest: string;
    readonly endorsements: readonly Endorsement[];
  },
): AgreementRecord {
  const keyPair = fixture.keyPairs[LEADER];
  if (keyPair === undefined) {
    throw new Error(`fixture error: no key for ${LEADER}`);
  }
  return {
    ...record,
    leaderId: LEADER,
    signature: signDigestHex(
      agreementRecordDigest(record.cfgDigest, record.endorsements),
      keyPair.privateKey,
    ),
  };
}

/** A committee over a seeded source, with each member's view. */
async function viewsOfCommittee(): Promise<{
  readonly fixture: CommitteeFixture;
  readonly views: readonly SignedView[];
}> {
  const fixture = makeCommittee({ memberIds: MEMBER_IDS, quorumSize: 3 });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  const cfg = config();
  const views: SignedView[] = [];
  for (const member of fixture.members) {
    views.push(await member.reader.extractView(cfg));
  }
  return { fixture, views };
}

/**
 * The agreement record of a committee whose `members` endorsed the
 * configuration with a verifying signature, and nobody else.
 */
function agreementOf(
  fixture: CommitteeFixture,
  members: readonly string[] = MEMBER_IDS,
): AgreementRecord {
  const cfg = config();
  const cfgDigest = digestConfig(cfg);
  const endorsements = members.map((memberId) => {
    const keyPair = fixture.keyPairs[memberId];
    if (keyPair === undefined) {
      throw new Error(`fixture error: no key for ${memberId}`);
    }
    return {
      memberId,
      signature: signEndorsement(cfgDigest, cfgDigest, keyPair.privateKey),
    };
  });
  return signedByTheLeader(fixture, { config: cfg, cfgDigest, endorsements });
}

/** A run's log opened by the agreement of `members` on the configuration. */
function logAgreedOn(
  fixture: CommitteeFixture,
  members: readonly string[] = MEMBER_IDS,
): RunLog {
  const log = new RunLog(fixture.pubKeyring);
  log.publishAgreement(agreementOf(fixture, members));
  return log;
}

/**
 * A second view of a member: the same entries under another view root,
 * signed by the member's own key - a header the member really signed.
 */
function secondHeaderOf(
  fixture: CommitteeFixture,
  view: SignedView,
): SignedView {
  const keyPair = fixture.keyPairs[view.header.readerId];
  if (keyPair === undefined) {
    throw new Error(`fixture error: no key for ${view.header.readerId}`);
  }
  const header = { ...view.header, viewRoot: "ab".repeat(32) };
  return {
    header,
    signature: signDigestHex(viewHeaderDigest(header), keyPair.privateKey),
    entries: view.entries,
  };
}

describe("The run's log", () => {
  test("publishing a view never places entries on the ordered log", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const log = logAgreedOn(fixture);
    log.publishHeader(views[0]);
    expect(log.records()[1]).toEqual({
      kind: "header",
      record: signedHeaderOf(views[0]),
    });
    expect(log.firstHeaders()[0]).not.toHaveProperty("entries");
    views[0].signature.fill(0);
    log.firstHeaders()[0].signature.fill(0);
    expect(log.firstHeaders()[0].signature).not.toEqual(views[0].signature);
  });

  test("the agreement record is published once", async () => {
    const { fixture } = await viewsOfCommittee();
    const log = new RunLog(fixture.pubKeyring);
    expect(log.agreement).toBeNull();
    const record = agreementOf(fixture);
    log.publishAgreement(record);
    expect(log.agreement).toEqual(record);
    expect(() => log.publishAgreement(record)).toThrow(/published once/);
  });

  test("the log refuses an agreement record that the leader did not sign, and then holds nothing", async () => {
    const { fixture } = await viewsOfCommittee();
    const record = agreementOf(fixture);
    const [leader, other] = [fixture.keyPairs.M1, fixture.keyPairs.M2];
    if (leader === undefined || other === undefined) {
      throw new Error("fixture error: no keys for M1 and M2");
    }
    const log = new RunLog(fixture.pubKeyring);
    // Signed by another member: the record is not the leader's.
    const digest = agreementRecordDigest(record.cfgDigest, record.endorsements);
    expect(() =>
      log.publishAgreement({
        ...record,
        signature: signDigestHex(digest, other.privateKey),
      }),
    ).toThrow(/not signed by the leader M1/);
    // Signed by the leader, over the endorsements of another record.
    expect(() =>
      log.publishAgreement({
        ...record,
        endorsements: record.endorsements.slice(1),
      }),
    ).toThrow(/not signed by the leader M1/);
    // Naming a member that is not the first of the committee.
    expect(() =>
      log.publishAgreement({
        ...record,
        leaderId: "M2",
        signature: signDigestHex(digest, other.privateKey),
      }),
    ).toThrow(/not signed by the leader M1/);
    expect(log.agreement).toBeNull();
    expect(log.agreedMembers()).toEqual([]);
  });

  test("the first view a member publishes is the one the log holds; publishing it again changes nothing", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const [m1] = views;
    if (m1 === undefined) {
      throw new Error("fixture error: no view of M1");
    }
    const log = logAgreedOn(fixture);
    expect(log.publishHeader(m1)).toEqual({ outcome: "first" });
    expect(log.publishHeader(m1)).toEqual({ outcome: "repeated" });
    expect(log.publishHeader({ ...m1 })).toEqual({ outcome: "repeated" });
    expect(log.firstHeaders()).toEqual([signedHeaderOf(m1)]);
    expect(log.records()).toHaveLength(2);
  });

  test("a second, different header of a member is kept as evidence and does not replace the first", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const [, m2] = views;
    if (m2 === undefined) {
      throw new Error("fixture error: no view of M2");
    }
    const second = secondHeaderOf(fixture, m2);
    expect(viewHeaderDigest(second.header)).not.toBe(
      viewHeaderDigest(m2.header),
    );
    const log = logAgreedOn(fixture);
    log.publishHeader(m2);
    expect(log.publishHeader(second)).toEqual({
      outcome: "equivocation",
      first: signedHeaderOf(m2),
    });
    // The first header stands; the second is the evidence against M2.
    expect(log.firstHeaders()).toEqual([signedHeaderOf(m2)]);
    // A third header of the same member is more evidence of the same thing.
    const thirdHeader = { ...second.header, viewRoot: "cd".repeat(32) };
    const third: SignedView = {
      header: thirdHeader,
      signature: signDigestHex(
        viewHeaderDigest(thirdHeader),
        fixture.keyPairs.M2.privateKey,
      ),
      entries: second.entries,
    };
    log.publishHeader(third);
    expect(log.firstHeaders()).toEqual([signedHeaderOf(m2)]);
    expect(log.records().slice(1)).toEqual(
      [m2, second, third].map((view) => ({
        kind: "header",
        record: signedHeaderOf(view),
      })),
    );
  });

  test("the leader closes exactly the first headers, in publication order, never late headers", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const [m1, m2, m3] = views;
    if (m1 === undefined || m2 === undefined || m3 === undefined) {
      throw new Error("fixture error: three views expected");
    }
    const log = logAgreedOn(fixture);
    log.publishHeader(m3);
    log.publishHeader(secondHeaderOf(fixture, m3));
    log.publishHeader(m1);
    const payload = log.closurePayload();
    expect(payload.headerDigests).toEqual(
      [m3, m1].map((view) => viewHeaderDigest(view.header)),
    );
    const sign = (p: typeof payload, id: string) => ({
      ...p,
      signature: signDigestHex(
        viewClosureDigest(p),
        fixture.keyPairs[id].privateKey,
      ),
    });
    expect(() => log.publishClosure(sign(payload, "M2"))).toThrow(/closure/);
    const omit = { ...payload, headerDigests: payload.headerDigests.slice(1) };
    expect(() => log.publishClosure(sign(omit, LEADER))).toThrow(/closure/);
    const closure = sign(payload, LEADER);
    log.publishClosure(closure);
    expect(log.publishHeader(m2)).toEqual({ outcome: "late" });
    expect(log.firstHeaders()).toEqual([m3, m1].map(signedHeaderOf));
    expect(log.closure).toEqual(closure);
    expect(log.records().map((item) => item.kind)).toEqual([
      "agreement",
      "header",
      "header",
      "header",
      "closure",
      "header",
    ]);
    expect(() => log.publishClosure(closure)).toThrow(/closure/);
  });

  test("a view the member's key does not sign is refused: nobody publishes in its name", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const [m1, m2] = views;
    if (m1 === undefined || m2 === undefined) {
      throw new Error("fixture error: two views expected");
    }
    const log = logAgreedOn(fixture);
    // M2's signature over M1's header.
    const forged: SignedView = { ...m1, signature: m2.signature };
    expect(log.publishHeader(forged)).toMatchObject({
      outcome: "refused",
      reason: "invalid-signature",
    });
  });

  test("a valid signature over a different or unbound run is not a publication or an accepted view", async () => {
    const {
      fixture,
      views: [view],
    } = await viewsOfCommittee();
    const log = logAgreedOn(fixture);
    const { cfgDigest: _omitted, ...legacy } = view.header;
    for (const header of [legacy, { ...legacy, cfgDigest: "ab".repeat(32) }]) {
      const signed = {
        ...view,
        header,
        signature: signDigestHex(
          viewHeaderDigest(header),
          fixture.keyPairs.M1.privateKey,
        ),
      };
      expect(log.publishHeader(signed)).toMatchObject({
        outcome: "refused",
        reason: "wrong-config",
      });
      expect(
        acceptSignedView(
          signed,
          config(),
          {
            ledgerId: fixture.ledger.ledgerId,
            height: 1,
            committedStateRoots: [header.stateRoot],
          },
          fixture.pubKeyring,
        ),
      ).toMatchObject({ accepted: false, reason: "wrong-config" });
    }
    expect(log.records()).toHaveLength(1);
  });

  test("pre-agreement aborts are authorized against the configured invitees, not the keyring", async () => {
    const { fixture } = await viewsOfCommittee();
    const cfg = makeConfig({ memberIds: ["M1", "M2"], quorumSize: 2 });
    const log = new RunLog(fixture.pubKeyring, cfg);
    const abort = (id: string, digest = digestConfig(cfg)) =>
      signProtocolRecord(
        digest,
        id,
        {
          kind: "abort",
          cause: "no-quorum",
          detail: "",
          waitedFor: ["M1"],
          keys: [],
        },
        fixture.keyPairs[id].privateKey,
      );
    expect(() => log.publishRecord(abort("M3"))).toThrow(/unauthorized/);
    expect(() => log.publishRecord(abort("M2", "ab".repeat(32)))).toThrow(
      /unauthorized/,
    );
    log.publishRecord(abort("M2"));
    log.publishRecord(abort("M1"));
    log.publishRecord(abort("M2"));
    expect(log.protocolRecords().map((r) => r.memberId)).toEqual(["M2", "M1"]);
  });

  test("protocol signatures, record slots and terminal commit share the header order", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const log = logAgreedOn(fixture, ["M1", "M2", "M3"]);
    const cfgDigest = digestConfig(config());
    const checkpoint = (
      index: number,
      id = LEADER,
      layerDigest = "ab".repeat(32),
    ) =>
      signProtocolRecord(
        cfgDigest,
        id,
        {
          kind: "checkpoint",
          index,
          layerDigest,
          processedPrefixDigest: layerDigest,
          dStar: layerDigest,
        },
        fixture.keyPairs[id].privateKey,
      );
    const challenge = (id: string) =>
      signProtocolRecord(
        cfgDigest,
        id,
        {
          kind: "challenge",
          check: "prepared-pair",
          artifact: "observed",
        },
        fixture.keyPairs[id].privateKey,
      );
    expect(() => log.publishRecord(checkpoint(0, "M2"))).toThrow(
      /unauthorized/,
    );
    expect(() => log.publishRecord(challenge("M4"))).toThrow(/unauthorized/);
    expect(() =>
      log.publishRecord({
        ...challenge("M2"),
        signature: new Uint8Array(64),
      }),
    ).toThrow(/signature/);
    log.publishHeader(views[0]);
    log.publishRecord(challenge("M2"));
    const closure = log.closurePayload();
    log.publishClosure({
      ...closure,
      signature: signDigestHex(
        viewClosureDigest(closure),
        fixture.keyPairs.M1.privateKey,
      ),
    });
    log.publishRecord(checkpoint(0));
    log.publishRecord(checkpoint(0));
    expect(() =>
      log.publishRecord(checkpoint(0, LEADER, "cd".repeat(32))),
    ).toThrow(RunLogRecordConflictError);
    expect(log.protocolRecords().at(-1)).toEqual(checkpoint(0));
    log.publishRecord(checkpoint(1));
    const commit = signProtocolRecord(
      cfgDigest,
      LEADER,
      {
        kind: "commit",
        cStar: "c",
        dStar: "d",
        finalCheckpoint: "p",
        approvals: [],
        cStarEndorsements: [],
        dStarEndorsements: [],
      },
      fixture.keyPairs.M1.privateKey,
    );
    log.publishRecord(commit);
    expect(
      log
        .records()
        .map((r) => (r.kind === "protocol" ? r.record.kind : r.kind)),
    ).toEqual([
      "agreement",
      "header",
      "challenge",
      "closure",
      "checkpoint",
      "checkpoint",
      "commit",
    ]);
    expect(() => log.publishRecord(challenge("M3"))).toThrow(/closed/);
    expect(() => log.publishHeader(views[1])).toThrow(/closed/);
  });

  test("a conflicting record ends execution with signed aborts without replacing an earlier record or abort", async () => {
    const { fixture } = await viewsOfCommittee();
    const cfg = config();
    const log = new RunLog(fixture.pubKeyring, cfg);
    const priorAbort = signProtocolRecord(
      digestConfig(cfg),
      "M2",
      {
        kind: "abort",
        cause: "cancelled",
        detail: "",
        keys: [],
        waitedFor: [],
      },
      fixture.keyPairs.M2.privateKey,
    );
    log.publishRecord(priorAbort);
    // Both announcements carry the same valid votes, in different orders.
    const publish = log.publishRecord.bind(log);
    jest.spyOn(log, "publishRecord").mockImplementation((record) => {
      if (record.kind === "c-star") {
        publish(
          signProtocolRecord(
            record.cfgDigest,
            LEADER,
            {
              kind: "c-star",
              digest: record.digest,
              endorsements: [...record.endorsements].reverse(),
            },
            fixture.keyPairs[LEADER].privateKey,
          ),
        );
      }
      publish(record);
    });
    const outcome = await new AresMigrationRun({
      config: cfg,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      runLog: log,
    }).execute();
    expect(outcome).toMatchObject({
      status: "aborted",
      phase: "consolidation",
      reason: "protocol-record-conflict",
      members: [LEADER],
    });
    const records = outcome.evidence.protocolRecords;
    const announcements = records.filter((r) => r.kind === "c-star");
    expect(announcements).toHaveLength(1);
    expect(announcements[0]).toMatchObject({
      endorsements: [...MEMBER_IDS].reverse().map((memberId) => ({ memberId })),
    });
    const aborts = records.filter((r) => r.kind === "abort");
    expect(aborts.filter((r) => r.memberId === "M2")).toEqual([priorAbort]);
    expect(aborts.map((r) => r.memberId).sort()).toEqual(MEMBER_IDS);
    for (const r of aborts.filter((r) => r.memberId !== "M2")) {
      expect(r).toMatchObject({
        cause: "protocol-record-conflict",
        waitedFor: [],
      });
      expect(
        verifyDigestHex(
          protocolRecordDigest(r.cfgDigest, r),
          r.signature,
          fixture.pubKeyring[r.memberId],
        ),
      ).toBe(true);
    }
    expect(await fixture.target.isPrepared()).toBe(false);
  });
  test("unknown readers and malformed signatures leave no publication", async () => {
    const {
      fixture,
      views: [m1],
    } = await viewsOfCommittee();
    const log = logAgreedOn(fixture);
    const stranger: SignedView = {
      ...m1,
      header: { ...m1.header, readerId: "Stranger" },
    };
    expect(log.publishHeader(stranger)).toMatchObject({
      outcome: "refused",
      reason: "unknown-reader-key",
    });
    // A structurally broken view.
    const broken: SignedView = { ...m1, signature: m1.signature.slice(0, 30) };
    expect(log.publishHeader(broken)).toMatchObject({
      outcome: "refused",
      reason: "malformed-view",
    });
    expect(log.firstHeaders()).toEqual([]);
    // Once M1 signs its header properly, the log takes it.
    expect(log.publishHeader(m1).outcome).toBe("first");
  });

  test("the members of the agreement record are those whose endorsement of the configuration verifies", async () => {
    const { fixture } = await viewsOfCommittee();
    const cfgDigest = digestConfig(config());
    const [m1, m2, m3] = fixture.members;
    if (m1 === undefined || m2 === undefined || m3 === undefined) {
      throw new Error("fixture error: three members expected");
    }
    const log = new RunLog(fixture.pubKeyring);
    expect(log.agreedMembers()).toEqual([]);
    const endorsements = [
      ...agreementOf(fixture, ["M4"]).endorsements,
      // M1 and M2 sign the configuration of the run...
      {
        memberId: "M1",
        signature: signEndorsement(cfgDigest, cfgDigest, m1.keyPair.privateKey),
      },
      {
        memberId: "M2",
        signature: signEndorsement(cfgDigest, cfgDigest, m2.keyPair.privateKey),
      },
      // ... M3 signs another digest, under the same key.
      {
        memberId: "M3",
        signature: signEndorsement(
          cfgDigest,
          "cd".repeat(32),
          m3.keyPair.privateKey,
        ),
      },
    ];
    log.publishAgreement(
      signedByTheLeader(fixture, { config: config(), cfgDigest, endorsements }),
    );
    expect(log.agreedMembers()).toEqual(["M4", "M1", "M2"]);
    // The log takes the views of M1 and M2...
    const [v1, v2, v3] = await Promise.all(
      fixture.members.map((member) => member.reader.extractView(config())),
    );
    if (v1 === undefined || v2 === undefined || v3 === undefined) {
      throw new Error("fixture error: three views expected");
    }
    expect(log.publishHeader(v1).outcome).toBe("first");
    expect(log.publishHeader(v2).outcome).toBe("first");
    // ... and refuses M3's, signed by M3's own key as it is.
    const refused = log.publishHeader(v3);
    expect(refused).toMatchObject({
      outcome: "refused",
      reason: "reader-outside-agreement",
    });
    expect(log.firstHeaders().map((view) => view.header.readerId)).toEqual([
      "M1",
      "M2",
    ]);
  });

  test("a view of a member outside the agreement record is refused before it reaches the log, whatever it holds", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const [m1, m2, m3] = fixture.members;
    const v3 = views[2];
    if (
      m1 === undefined ||
      m2 === undefined ||
      m3 === undefined ||
      v3 === undefined
    ) {
      throw new Error("fixture error: three members expected");
    }
    // M3 took no part in the agreement: the log was opened by M1 and M2.
    const log = logAgreedOn(fixture, ["M1", "M2", "M4"]);
    const refused = log.publishHeader(v3);
    expect(refused).toMatchObject({
      outcome: "refused",
      reason: "reader-outside-agreement",
      detail: expect.stringContaining("M3 is not in the agreement record"),
    });
    // The refusal is total: M3's second header is not an equivocation either.
    expect(log.publishHeader(secondHeaderOf(fixture, v3))).toMatchObject({
      outcome: "refused",
      reason: "reader-outside-agreement",
    });
    expect(log.firstHeaders()).toEqual([]);
    expect(log.records()).toHaveLength(1);
    // An agreement that M3 joined afterwards would have been another run:
    // the record is published once.
    expect(() => log.publishAgreement(agreementOf(fixture))).toThrow(
      /published once/,
    );
  });

  test("nothing is published before the agreement record: with no record, no member is in it", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const log = new RunLog(fixture.pubKeyring);
    const [v1] = views;
    if (v1 === undefined) {
      throw new Error("fixture error: a view is missing");
    }
    expect(log.publishHeader(v1)).toMatchObject({
      outcome: "refused",
      reason: "reader-outside-agreement",
    });
    // An endorsement message is not a bare digest: what the log reads is bound to the run.
    expect(
      endorsementDigest(digestConfig(config()), digestConfig(config())),
    ).not.toBe(digestConfig(config()));
  });
});
