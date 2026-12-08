/*
 * The run's log: one publication per artifact. The agreement record, signed
 * by the leader, opens it, and it then holds exactly one signed view header
 * per member of that record - the first one published. Publishing the same header again
 * changes nothing; a second, different header of a member is kept as
 * evidence of equivocation without replacing the first; a view the member's
 * key does not sign is no publication of that member and is refused, and so
 * is a view of a member outside the agreement record: the members of a run
 * are the members that agreed to its configuration.
 */

import {
  AgreementRecord,
  Endorsement,
  RunLog,
  SignedView,
  agreementRecordDigest,
  digestConfig,
  endorsementDigest,
  signDigestHex,
  signEndorsement,
  viewHeaderDigest,
} from "../../../main/typescript/index";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3"];

/** The configuration the fixtures of this suite run under (crash-only, Q_e = 2). */
function config(): ReturnType<typeof makeConfig> {
  return makeConfig({
    memberIds: [...MEMBER_IDS],
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 1,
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

/** A 3-member committee over a seeded source, with each member's view. */
async function viewsOfCommittee(): Promise<{
  readonly fixture: CommitteeFixture;
  readonly views: readonly SignedView[];
}> {
  const fixture = makeCommittee({ memberIds: MEMBER_IDS, quorumSize: 2 });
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
  test("the agreement record is published once", async () => {
    const { fixture } = await viewsOfCommittee();
    const log = new RunLog(fixture.pubKeyring);
    expect(log.agreement).toBeNull();
    const record = signedByTheLeader(fixture, {
      config: config(),
      cfgDigest: digestConfig(config()),
      endorsements: [],
    });
    log.publishAgreement(record);
    expect(log.agreement).toBe(record);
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
    expect(log.publishView(m1)).toEqual({ outcome: "first", view: m1 });
    expect(log.publishView(m1)).toEqual({ outcome: "repeated", view: m1 });
    expect(log.publishView({ ...m1 })).toEqual({
      outcome: "repeated",
      view: { ...m1 },
    });
    expect(log.views()).toEqual([m1]);
    expect(log.equivocations()).toEqual([]);
    expect(log.absentMembers(["M1", "M2", "M3"])).toEqual(["M2", "M3"]);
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
    log.publishView(m2);
    expect(log.publishView(second)).toEqual({
      outcome: "equivocation",
      view: second,
      first: m2,
    });
    // The first header stands; the second is the evidence against M2.
    expect(log.views()).toEqual([m2]);
    expect(log.equivocations()).toEqual([second]);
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
    log.publishView(third);
    expect(log.views()).toEqual([m2]);
    expect(log.equivocations()).toEqual([second, third]);
  });

  test("views are held per member in canonical order, whatever the publication order", async () => {
    const { fixture, views } = await viewsOfCommittee();
    const [m1, m2, m3] = views;
    if (m1 === undefined || m2 === undefined || m3 === undefined) {
      throw new Error("fixture error: three views expected");
    }
    const log = logAgreedOn(fixture);
    log.publishView(m3);
    log.publishView(m1);
    expect(log.absentMembers(["M1", "M2", "M3"])).toEqual(["M2"]);
    log.publishView(m2);
    expect(log.views()).toEqual([m1, m2, m3]);
    expect(log.absentMembers(["M1", "M2", "M3"])).toEqual([]);
    // A reader outside the committee is no member of it.
    expect(log.absentMembers(["M1", "M2", "M3", "M9"])).toEqual(["M9"]);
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
    expect(log.publishView(forged)).toMatchObject({
      outcome: "refused",
      reason: "invalid-signature",
    });
    // A header naming a reader the keyring does not know.
    const stranger: SignedView = {
      ...m1,
      header: { ...m1.header, readerId: "Stranger" },
    };
    expect(log.publishView(stranger)).toMatchObject({
      outcome: "refused",
      reason: "unknown-reader-key",
    });
    // A structurally broken view.
    const broken: SignedView = { ...m1, signature: m1.signature.slice(0, 30) };
    expect(log.publishView(broken)).toMatchObject({
      outcome: "refused",
      reason: "malformed-view",
    });
    expect(log.views()).toEqual([]);
    expect(log.absentMembers(["M1", "M2", "M3"])).toEqual(["M1", "M2", "M3"]);
    // Once M1 signs its header properly, the log takes it.
    expect(log.publishView(m1).outcome).toBe("first");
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
    expect(log.agreedMembers()).toEqual(["M1", "M2"]);
    // The log takes the views of M1 and M2...
    const [v1, v2, v3] = await Promise.all(
      fixture.members.map((member) => member.reader.extractView(config())),
    );
    if (v1 === undefined || v2 === undefined || v3 === undefined) {
      throw new Error("fixture error: three views expected");
    }
    expect(log.publishView(v1).outcome).toBe("first");
    expect(log.publishView(v2).outcome).toBe("first");
    // ... and refuses M3's, signed by M3's own key as it is.
    const refused = log.publishView(v3);
    expect(refused).toMatchObject({
      outcome: "refused",
      reason: "reader-outside-agreement",
      view: v3,
    });
    expect(log.views().map((view) => view.header.readerId)).toEqual([
      "M1",
      "M2",
    ]);
    expect(log.absentMembers(log.agreedMembers())).toEqual([]);
    // M3 is not a member of the agreement: it cannot be absent from it.
    expect(log.absentMembers(MEMBER_IDS)).toEqual(["M3"]);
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
    const log = logAgreedOn(fixture, ["M1", "M2"]);
    const refused = log.publishView(v3);
    expect(refused).toMatchObject({
      outcome: "refused",
      reason: "reader-outside-agreement",
      detail: expect.stringContaining("M3 is not in the agreement record"),
    });
    // The refusal is total: M3's second header is not an equivocation either.
    expect(log.publishView(secondHeaderOf(fixture, v3))).toMatchObject({
      outcome: "refused",
      reason: "reader-outside-agreement",
    });
    expect(log.views()).toEqual([]);
    expect(log.equivocations()).toEqual([]);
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
    expect(log.publishView(v1)).toMatchObject({
      outcome: "refused",
      reason: "reader-outside-agreement",
    });
    // An endorsement message is not a bare digest: what the log reads is bound to the run.
    expect(
      endorsementDigest(digestConfig(config()), digestConfig(config())),
    ).not.toBe(digestConfig(config()));
  });
});
