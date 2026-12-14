/*
 * The proof format of a view: the configuration's `proofFormat`. A view is
 * proven by Merkle inclusion proofs - the default, and what the package
 * always did - or by the notary's signature over each of its entries. The
 * notary is a party distinct from the members: the process that reads the
 * source on behalf of the migration and signs what it reads.
 *
 *  - an honest notary: the run commits and the verifier's verdict is clean;
 *  - a value changed after the notarization: the view is rejected, its
 *    signer is blamed, and a key only that view covered aborts the run;
 *  - a notarization signed by any key but the notary's is refused, and so is
 *    one that stands for another entry, root, height, ledger or run;
 *  - a view of a state root the source did not commit is refused as it is
 *    under the Merkle format, notarizations or not;
 *  - the format notarization without the notary's public key, and the
 *    format zk, are configuration errors;
 *  - an absent format and "merkle" are one configuration: the same digest,
 *    and a fabricated proof is rejected as it always was.
 */

import {
  AresConfig,
  AresConfigError,
  AresExtractionError,
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  AresRunOutcome,
  EntryNotarization,
  ILedgerReader,
  InMemoryLedger,
  MemberKeyPair,
  MemberRuntime,
  ProofFormat,
  SignedView,
  ViewAcceptance,
  ViewEntry,
  acceptSignedView,
  checkInvariants,
  digestConfig,
  generateMemberKeyPair,
  judgeBlame,
  judgeReport,
  judgeVerifiesBundle,
  keccak256Hex,
  DEFAULT_RUN_BUDGETS,
  notarizationDigest,
  signDigestHex,
  sourceCommitmentView,
  validateAresConfig,
  verifyDigestHex,
  viewHeaderDigest,
  viewEntriesRoot,
  viewOpeningDigest,
} from "../../../main/typescript/index";

import {
  ByzantineReader,
  CommitteeFixture,
  Visibility,
  makeCommittee,
  makeConfig,
  seedPublicState,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3"];

/** The source state every scenario migrates. */
const SOURCE_STATE: Readonly<Record<string, string>> = {
  k1: "value-1",
  k2: "value-2",
};

/** The ledger id of the harness's mock source. */
const SOURCE_LEDGER_ID = "mock-source";

/** M1 uses a separate key for notarization and for member endorsements. */
const NOTARY_ID = "M1";
const NOTARY = generateMemberKeyPair(NOTARY_ID);

/**
 * The configuration every scenario runs under (Q_e = 3), in the
 * proof format given: a configuration that names none is proven by Merkle
 * proofs.
 */
function config(
  proofFormat?: ProofFormat,
  scope?: readonly string[],
): AresConfig {
  return makeConfig({
    memberIds: MEMBER_IDS,
    quorumSize: 3,
    scope,
    proofFormat,
    notary: NOTARY,
  });
}

/** A configuration read off the wire, whose proof format the type does not know. */
function configNaming(proofFormat: string): AresConfig {
  return JSON.parse(JSON.stringify({ ...config(), proofFormat })) as AresConfig;
}

/** A committee whose every reader holds the notary's key pair, and the notary. */
interface Notarized {
  readonly fixture: CommitteeFixture;
  readonly notary: MemberKeyPair;
}

/** A committee over the seeded source whose readers notarize with the notary's key pair. */
function notarizedCommittee(
  visibility: Readonly<Record<string, Visibility>> = {},
): Notarized {
  const notary = NOTARY;
  const fixture = makeCommittee({
    memberIds: MEMBER_IDS,
    quorumSize: 3,
    notary,
    visibility,
  });
  seedPublicState(fixture.ledger, SOURCE_STATE);
  return { fixture, notary };
}

/** The three members of a committee fixture, in order. */
function membersOf(
  fixture: CommitteeFixture,
): readonly [MemberRuntime, MemberRuntime, MemberRuntime] {
  const [m1, m2, m3] = fixture.members;
  if (m1 === undefined || m2 === undefined || m3 === undefined) {
    throw new Error("fixture error: three members expected");
  }
  return [m1, m2, m3];
}

/**
 * The options every run of a notarized committee is given: the fixture's
 * ledgers, the notary's public key, and the invariants checked at every
 * transition of the run.
 */
function runOptions(committee: Notarized, cfg: AresConfig): AresRunOptions {
  return {
    config: cfg,
    members: committee.fixture.members,
    pubKeyring: committee.fixture.pubKeyring,
    sourceAnchor: committee.fixture.ledger,
    targetLedger: committee.fixture.target,
    notaryPublicKey: committee.notary.publicKey,
    invariantObserver: (state) => checkInvariants(state),
  };
}

function expectCommitted(
  outcome: AresRunOutcome,
): Extract<AresRunOutcome, { status: "committed" }> {
  if (outcome.status !== "committed") {
    throw new Error(
      `expected a committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
  return outcome;
}

function expectAborted(
  outcome: AresRunOutcome,
): Extract<AresRunOutcome, { status: "aborted" }> {
  if (outcome.status !== "aborted") {
    throw new Error(`expected an aborted run, got ${outcome.status}`);
  }
  return outcome;
}

/** The key pair of the member a view's header names. */
function keyOf(fixture: CommitteeFixture, memberId: string): MemberKeyPair {
  const keyPair = fixture.keyPairs[memberId];
  if (keyPair === undefined) {
    throw new Error(`fixture error: no key for ${memberId}`);
  }
  return keyPair;
}

/** The entry of `key` in the view. */
function entryOf(view: SignedView, key: string): ViewEntry {
  const entry = view.entries.find((candidate) => candidate.key === key);
  if (entry === undefined) {
    throw new Error(`fixture error: the view holds no entry ${key}`);
  }
  return entry;
}

/** The view under a header its own reader signs over its entries: the view root recomputed, so that a changed view is still its reader's. */
function reSigned(
  fixture: CommitteeFixture,
  view: SignedView,
  viewRoot = viewEntriesRoot(view.entries),
): SignedView {
  const header = {
    ...view.header,
    viewRoot,
    openingDigest: viewOpeningDigest(view.entries),
  };
  return {
    header,
    signature: signDigestHex(
      viewHeaderDigest(header),
      keyOf(fixture, view.header.readerId).privateKey,
    ),
    entries: view.entries,
  };
}

/** The view with the notarization of the entry of `key` replaced. */
function withNotarization(
  fixture: CommitteeFixture,
  view: SignedView,
  key: string,
  notarization: EntryNotarization | undefined,
): SignedView {
  return reSigned(fixture, {
    ...view,
    entries: view.entries.map((entry) =>
      entry.key === key ? { ...entry, notarization } : entry,
    ),
  });
}

/**
 * The message a notarization of (`key`, `value`) in `view` verifies over:
 * the entry, under the height and the state root of the view's header, on
 * the source ledger, in the run of `cfg`.
 */
function notarizationMessage(
  key: string,
  value: string,
  view: SignedView,
  cfg: AresConfig,
  ledgerId: string = SOURCE_LEDGER_ID,
): string {
  return notarizationDigest({
    cfgDigest: digestConfig(cfg),
    ledgerId,
    height: view.header.height,
    stateRoot: view.header.stateRoot,
    notaryId: NOTARY_ID,
    key,
    value,
  });
}

/** The notary's signature over the message of (`key`, `value`) in `view`. */
function notarizedBy(
  notary: MemberKeyPair,
  key: string,
  value: string,
  view: SignedView,
  cfg: AresConfig,
): EntryNotarization {
  return {
    notaryId: NOTARY_ID,
    signature: signDigestHex(
      notarizationMessage(key, value, view, cfg),
      notary.privateKey,
    ),
  };
}

/** The members of `fixture`, the reader of the last of them replaced by `reader`. */
function withLastReader(
  fixture: CommitteeFixture,
  reader: ILedgerReader,
): readonly MemberRuntime[] {
  const [m1, m2, m3] = membersOf(fixture);
  return [m1, m2, { ...m3, reader }];
}

describe("The proof format of a view", () => {
  test("an honest notary: every entry carries the notary's signature, the run commits and the verifier's verdict is clean", async () => {
    const committee = notarizedCommittee();
    const cfg = config("notarization");
    const events: AresRunEvent[] = [];
    const outcome = expectCommitted(
      await new AresMigrationRun({
        ...runOptions(committee, cfg),
        observer: (event) => events.push(event),
      }).execute(),
    );
    const { pubKeyring } = committee.fixture;

    // Three views, each signed by its reader; none is rejected.
    expect(outcome.evidence.rejectedViews).toEqual([]);
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual([...MEMBER_IDS]);
    for (const view of outcome.evidence.acceptedViews) {
      expect(view.entries.map((entry) => entry.key)).toEqual(["k1", "k2"]);
      for (const entry of view.entries) {
        // A Merkle proof proves nothing here: the path is empty.
        expect(entry.proof.path).toEqual([]);
        const notarization = entry.notarization;
        if (notarization === undefined) {
          throw new Error(`entry ${entry.key} carries no notarization`);
        }
        expect(notarization.notaryId).toBe(NOTARY_ID);
        const message = notarizationMessage(entry.key, entry.value, view, cfg);
        // The signature is the notary's, over the entry under the height
        // and the state root of the header...
        expect(
          verifyDigestHex(
            message,
            notarization.signature,
            committee.notary.publicKey,
          ),
        ).toBe(true);
        // The designated notary key is not any member's endorsement key.
        for (const member of committee.fixture.members) {
          expect(
            verifyDigestHex(
              message,
              notarization.signature,
              member.keyPair.publicKey,
            ),
          ).toBe(false);
        }
      }
    }
    // What the target holds is the source state.
    const finalState = await outcome.targetLedger.finalState();
    expect(finalState && Object.fromEntries(finalState.entries())).toEqual(
      SOURCE_STATE,
    );
    // The verifier re-verifies the entries under the notary's public key:
    // the verdict is clean, and nobody is blamed.
    expect(
      judgeVerifiesBundle(
        outcome.evidence,
        pubKeyring,
        committee.notary.publicKey,
      ),
    ).toBe(true);
    expect(
      judgeBlame(outcome.evidence, pubKeyring, committee.notary.publicKey),
    ).toEqual(new Set());
    expect(events.filter((event) => event.type === "view-rejected")).toEqual(
      [],
    );
  });

  test("a value changed after the notarization: the view is rejected, its signer is blamed, and the run aborts on the key only that view covered", async () => {
    const scope: readonly string[] = ["k1", "k2", "k3"];
    const notary = NOTARY;
    // M1 and M2 read a collection that holds k1 and k2; only M3 reads the
    // public state, where k3 lives.
    const fixture = makeCommittee({
      memberIds: MEMBER_IDS,
      quorumSize: 3,
      scope,
      notary,
      visibility: {
        M1: { kind: "collection", name: "priv" },
        M2: { kind: "collection", name: "priv" },
      },
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { ...SOURCE_STATE, k3: "value-3" },
      "priv",
      SOURCE_STATE,
    );
    const cfg = config("notarization", scope);
    // M3 publishes a view in which k1's value was changed after the notary
    // signed it. The header is M3's own signature over the changed entries,
    // so the view root recomputes: only the notarization of k1 is stale.
    const changed = new ByzantineReader(
      membersOf(fixture)[2].reader,
      (honest) =>
        reSigned(fixture, {
          ...honest,
          entries: honest.entries.map((entry) =>
            entry.key === "k1" ? { ...entry, value: "forged" } : entry,
          ),
        }),
    );
    const events: AresRunEvent[] = [];
    const outcome = expectAborted(
      await new AresMigrationRun({
        ...runOptions({ fixture, notary }, cfg),
        members: withLastReader(fixture, changed),
        observer: (event) => events.push(event),
      }).execute(),
    );

    // The view is refused for the notarization alone: its header, its
    // height and its view root all stand.
    expect(outcome.evidence.rejectedViews).toMatchObject([
      {
        reason: "notarization-failure",
        detail: expect.stringContaining("entry k1"),
        view: { header: { readerId: "M3" } },
      },
    ]);
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2"]);
    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: "view-rejected",
          readerId: "M3",
          reason: "notarization-failure",
          detail: expect.stringContaining("entry k1"),
        },
      ]),
    );
    // The whole view is refused, k3 with it: no other view covers k3, and
    // the merge aborts naming the key.
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("merge-abort:incomplete-coverage");
    expect(outcome.keys).toEqual(["k3"]);
    expect(await fixture.target.isPrepared()).toBe(false);
    // The signer of the view answers for it, as for a failing Merkle proof:
    // M3, and nobody else.
    expect([
      ...judgeBlame(outcome.evidence, fixture.pubKeyring, notary.publicKey),
    ]).toEqual(["M3"]);
    expect(
      judgeReport(outcome.evidence, fixture.pubKeyring, notary.publicKey).blame,
    ).toEqual([
      {
        memberId: "M3",
        violations: ["B3"],
      },
    ]);
  });

  test("a notarization signed by a key that is not the notary's is refused, and the signer of the view is blamed", async () => {
    const committee = notarizedCommittee();
    const { fixture, notary } = committee;
    const cfg = config("notarization");
    const honest = await fixture.members[0].reader.extractView(cfg);
    const k1 = entryOf(honest, "k1");
    const commitment = await sourceCommitmentView(
      fixture.ledger,
      cfg.cutoffHeight,
    );
    const accept = (view: SignedView): ViewAcceptance =>
      acceptSignedView(
        view,
        cfg,
        commitment,
        fixture.pubKeyring,
        notary.publicKey,
      );
    expect(accept(honest)).toEqual({ accepted: true });

    // The message of k1, signed under another key: its reader's own,
    // another member's, or a stranger's. None is a notarization.
    for (const keyPair of [
      keyOf(fixture, "M1"),
      keyOf(fixture, "M2"),
      generateMemberKeyPair("stranger"),
    ]) {
      const signature = signDigestHex(
        notarizationMessage(k1.key, k1.value, honest, cfg),
        keyPair.privateKey,
      );
      expect(
        accept(
          withNotarization(fixture, honest, "k1", {
            notaryId: NOTARY_ID,
            signature,
          }),
        ),
      ).toMatchObject({
        accepted: false,
        reason: "notarization-failure",
        detail: expect.stringContaining("entry k1"),
      });
    }
    // No notarization at all is no notarization.
    expect(
      accept(withNotarization(fixture, honest, "k1", undefined)),
    ).toMatchObject({
      accepted: false,
      reason: "notarization-failure",
    });

    // In a run: M3 publishes a view it notarized itself. The view is
    // refused and M3 blamed, while the run commits over the honest views,
    // which cover the whole scope.
    const selfNotarized = new ByzantineReader(
      membersOf(fixture)[2].reader,
      (view) => {
        const entry = entryOf(view, "k1");
        return withNotarization(fixture, view, "k1", {
          notaryId: NOTARY_ID,
          signature: signDigestHex(
            notarizationMessage(entry.key, entry.value, view, cfg),
            keyOf(fixture, "M3").privateKey,
          ),
        });
      },
    );
    const outcome = expectCommitted(
      await new AresMigrationRun({
        ...runOptions(committee, cfg),
        members: withLastReader(fixture, selfNotarized),
      }).execute(),
    );
    expect(outcome.evidence.rejectedViews).toMatchObject([
      {
        reason: "notarization-failure",
        view: { header: { readerId: "M3" } },
      },
    ]);
    expect([
      ...judgeBlame(outcome.evidence, fixture.pubKeyring, notary.publicKey),
    ]).toEqual(["M3"]);
  });

  test("a notarization stands for one entry of one view of one run: transplanted, it verifies nothing", async () => {
    const committee = notarizedCommittee();
    const { fixture, notary } = committee;
    const cfg = config("notarization");
    const honest = await fixture.members[0].reader.extractView(cfg);
    const k1 = entryOf(honest, "k1");
    const commitment = await sourceCommitmentView(
      fixture.ledger,
      cfg.cutoffHeight,
    );
    const accept = (
      view: SignedView,
      over: AresConfig = cfg,
      source = commitment,
    ): ViewAcceptance =>
      acceptSignedView(
        view,
        over,
        source,
        fixture.pubKeyring,
        notary.publicKey,
      );
    expect(accept(honest)).toEqual({ accepted: true });

    // Onto another entry.
    expect(
      accept(withNotarization(fixture, honest, "k2", k1.notarization)),
    ).toMatchObject({
      accepted: false,
      reason: "notarization-failure",
      detail: expect.stringContaining("entry k2"),
    });
    // Under another state root: the header names another root, and the
    // reader re-signs it over the same entries. A root the source did not
    // commit is refused for that, as under Merkle. Taken as committed as
    // well - a source commits several roots - the view is judged on its
    // notarizations, which were signed for the other root.
    const otherRoot = "ab".repeat(32);
    const underAnotherRoot = reSigned(fixture, {
      ...honest,
      header: { ...honest.header, stateRoot: otherRoot },
    });
    expect(accept(underAnotherRoot)).toMatchObject({
      accepted: false,
      reason: "state-root-not-committed",
    });
    expect(
      accept(underAnotherRoot, cfg, {
        ...commitment,
        committedStateRoots: [...commitment.committedStateRoots, otherRoot],
      }),
    ).toMatchObject({ accepted: false, reason: "notarization-failure" });
    // At another height: the notary signs the same entry again for the
    // view of the next height, and that signature is not this view's.
    fixture.ledger.appendBlock({});
    const later = await fixture.members[0].reader.extractView({
      ...cfg,
      cutoffHeight: cfg.cutoffHeight + 1,
    });
    expect(
      accept(
        reSigned(fixture, {
          ...later,
          header: { ...later.header, cfgDigest: digestConfig(cfg) },
        }),
      ),
    ).toMatchObject({
      accepted: false,
      reason: "wrong-height",
    });
    expect(
      accept(
        withNotarization(
          fixture,
          honest,
          "k1",
          entryOf(later, "k1").notarization,
        ),
      ),
    ).toMatchObject({ accepted: false, reason: "notarization-failure" });
    // On another ledger...
    expect(
      accept(honest, cfg, { ...commitment, ledgerId: "another-source" }),
    ).toMatchObject({ accepted: false, reason: "notarization-failure" });
    // ...or in another run: a configuration that differs anywhere differs
    // in digest(cfg), and the notarization is bound to that digest.
    const otherCfg = { ...cfg, escrowCodeDigest: "escrow-code-digest-OTHER" };
    expect(accept(honest, otherCfg)).toMatchObject({
      accepted: false,
      reason: "wrong-config",
    });
    expect(
      accept(
        reSigned(fixture, {
          ...honest,
          header: { ...honest.header, cfgDigest: digestConfig(otherCfg) },
        }),
        otherCfg,
      ),
    ).toMatchObject({ accepted: false, reason: "notarization-failure" });
    // A notarization that cannot be read is malformed, like a proof that
    // cannot be walked.
    const signature = k1.notarization?.signature ?? new Uint8Array(64);
    expect(
      accept(
        withNotarization(fixture, honest, "k1", {
          notaryId: NOTARY_ID,
          signature: signature.slice(0, 63),
        }),
      ),
    ).toMatchObject({ accepted: false, reason: "malformed-view" });
  });

  test("a view of a state root the source did not commit is refused as it is under Merkle, notarizations or not", async () => {
    const committee = notarizedCommittee();
    const { fixture, notary } = committee;
    const cfg = config("notarization");
    // What the source commits at the cut-off height.
    const commitment = await sourceCommitmentView(
      fixture.ledger,
      cfg.cutoffHeight,
    );
    // Another state of a ledger of the same name, read by a reader holding
    // the same notary: its entries carry the notary's own signatures, under
    // a state root the source never committed.
    const other = new InMemoryLedger({ ledgerId: SOURCE_LEDGER_ID });
    other.appendBlock({ ...SOURCE_STATE, k1: "another-value" });
    const read = (
      readerCfg: AresConfig,
      withNotary: boolean,
    ): Promise<SignedView> =>
      other
        .createReader({
          readerId: "M1",
          keyPair: keyOf(fixture, "M1"),
          visibility: { kind: "public" },
          ...(withNotary ? { notary } : {}),
        })
        .extractView(readerCfg);
    const notarized = await read(cfg, true);
    const merkle = await read(config(), false);
    expect(notarized.header.stateRoot).toBe(merkle.header.stateRoot);
    expect(commitment.committedStateRoots).not.toContain(
      notarized.header.stateRoot,
    );

    // The notarizations are valid: against the commitment of the ledger
    // that did commit that root, the view is accepted.
    expect(
      acceptSignedView(
        notarized,
        cfg,
        await sourceCommitmentView(other, cfg.cutoffHeight),
        fixture.pubKeyring,
        notary.publicKey,
      ),
    ).toEqual({ accepted: true });
    // Against the source's commitment, that root is not committed: the view
    // is refused under the same reason, and with the same words, as the
    // Merkle view of the same state.
    const refusal = {
      accepted: false,
      reason: "state-root-not-committed",
      detail: `state root ${notarized.header.stateRoot} is not committed by ${SOURCE_LEDGER_ID} at height ${cfg.cutoffHeight}`,
    };
    expect(
      acceptSignedView(
        notarized,
        cfg,
        commitment,
        fixture.pubKeyring,
        notary.publicKey,
      ),
    ).toEqual(refusal);
    expect(
      acceptSignedView(merkle, config(), commitment, fixture.pubKeyring),
    ).toEqual(refusal);
    // Nothing else changes: the notarized view of the committed root is
    // still accepted.
    const honest = await fixture.members[0].reader.extractView(cfg);
    expect(
      acceptSignedView(
        honest,
        cfg,
        commitment,
        fixture.pubKeyring,
        notary.publicKey,
      ),
    ).toEqual({ accepted: true });
  });

  test("a notarized view is held to every other check a Merkle view is", async () => {
    const committee = notarizedCommittee();
    const { fixture, notary } = committee;
    const cfg = config("notarization");
    const honest = await fixture.members[0].reader.extractView(cfg);
    const commitment = await sourceCommitmentView(
      fixture.ledger,
      cfg.cutoffHeight,
    );
    const accept = (view: SignedView): ViewAcceptance =>
      acceptSignedView(
        view,
        cfg,
        commitment,
        fixture.pubKeyring,
        notary.publicKey,
      );

    // The header must still name the cut-off height...
    expect(
      accept(
        reSigned(fixture, {
          ...honest,
          header: { ...honest.header, height: cfg.cutoffHeight + 1 },
        }),
      ),
    ).toMatchObject({ accepted: false, reason: "wrong-height" });
    // ...the entries must still hash to its view root...
    expect(
      accept(
        reSigned(
          fixture,
          { ...honest, entries: honest.entries.slice(0, 1) },
          honest.header.viewRoot,
        ),
      ),
    ).toMatchObject({ accepted: false, reason: "view-root-mismatch" });
    // ...the member it names must still sign it...
    expect(
      accept({
        ...honest,
        signature: signDigestHex(
          viewHeaderDigest(honest.header),
          keyOf(fixture, "M2").privateKey,
        ),
      }),
    ).toMatchObject({ accepted: false, reason: "invalid-signature" });
    // ...and an entry outside the scope is still refused, notarized or not.
    const outside: ViewEntry = {
      key: "k9",
      value: "outside",
      proof: { key: "k9", leafHash: "", path: [] },
      notarization: notarizedBy(notary, "k9", "outside", honest, cfg),
    };
    expect(
      accept(
        reSigned(fixture, { ...honest, entries: [...honest.entries, outside] }),
      ),
    ).toMatchObject({ accepted: false, reason: "key-outside-scope" });
  });

  test("only the endorsed notary can authenticate a notarized view, without a runtime key", async () => {
    const committee = notarizedCommittee();
    const { fixture, notary } = committee;
    const cfg = config("notarization");
    const { notaryPublicKey, ...withoutTheKey } = runOptions(committee, cfg);
    expect(withoutTheKey).not.toHaveProperty("notaryPublicKey");

    expect(() => validateAresConfig({ ...cfg, notary: undefined })).toThrow(
      AresConfigError,
    );
    const other = generateMemberKeyPair("M2");
    const redirected = {
      ...cfg,
      notary: {
        memberId: other.memberId,
        publicKey: Buffer.from(other.publicKey).toString("hex"),
      },
    };
    expect(digestConfig(cfg)).not.toBe(digestConfig(redirected));
    expect(() =>
      validateAresConfig({
        ...cfg,
        notary: { ...redirected.notary, memberId: "outsider" },
      }),
    ).toThrow(AresConfigError);
    expect(() =>
      validateAresConfig({
        ...cfg,
        notary: { ...redirected.notary, publicKey: "02" + "ff".repeat(32) },
      }),
    ).toThrow(AresConfigError);
    const evidence = expectCommitted(
      await new AresMigrationRun(withoutTheKey).execute(),
    ).evidence;
    const honest = await fixture.members[0].reader.extractView(cfg);
    const commitment = await sourceCommitmentView(
      fixture.ledger,
      cfg.cutoffHeight,
    );
    expect(
      acceptSignedView(honest, cfg, commitment, fixture.pubKeyring),
    ).toEqual({ accepted: true });
    expect(() =>
      acceptSignedView(
        honest,
        cfg,
        commitment,
        fixture.pubKeyring,
        new Uint8Array(10),
      ),
    ).toThrow(AresConfigError);
    expect(() =>
      judgeReport(evidence, fixture.pubKeyring, other.publicKey),
    ).toThrow(AresConfigError);
    expect(judgeReport(evidence, fixture.pubKeyring)).toEqual(
      judgeReport(evidence, fixture.pubKeyring, notary.publicKey),
    );
    expect(judgeBlame(evidence, fixture.pubKeyring)).toEqual(new Set());
  });

  test("the format zk is refused with a message that says it is not implemented, and so is any other value", async () => {
    const committee = notarizedCommittee();
    expect(() => validateAresConfig(config("zk"))).toThrow(AresConfigError);
    expect(() => validateAresConfig(config("zk"))).toThrow(/not implemented/);
    // The run refuses the same way, before any protocol state exists.
    await expect(
      new AresMigrationRun(runOptions(committee, config("zk"))).execute(),
    ).rejects.toThrow(AresConfigError);
    expect(await committee.fixture.target.isPrepared()).toBe(false);
    // A value outside the format, as a hand-written configuration carries.
    expect(() =>
      validateAresConfig(configNaming("proof-of-authority")),
    ).toThrow(AresConfigError);
    expect(() =>
      validateAresConfig(configNaming("proof-of-authority")),
    ).toThrow(/proofFormat must be one of notarization, merkle, zk/);
    // What is implemented is accepted: the notarization, and the Merkle proof.
    for (const format of [undefined, "merkle", "notarization"] as const) {
      expect(() => validateAresConfig(config(format))).not.toThrow();
    }
  });

  test("a reader that holds no key pair of the notary cannot extract in the notarization format, and its member's extraction fails", async () => {
    const fixture = makeCommittee({ memberIds: MEMBER_IDS, quorumSize: 3 });
    seedPublicState(fixture.ledger, SOURCE_STATE);
    const cfg = config("notarization");
    await expect(membersOf(fixture)[0].reader.extractView(cfg)).rejects.toThrow(
      AresExtractionError,
    );
    // The run holds the notary's public key, but M1's reader holds no key
    // to sign with: M1 fails to extract, and the run aborts naming it.
    const outcome = expectAborted(
      await new AresMigrationRun({
        config: cfg,
        members: fixture.members,
        pubKeyring: fixture.pubKeyring,
        sourceAnchor: fixture.ledger,
        targetLedger: fixture.target,
        notaryPublicKey: NOTARY.publicKey,
      }).execute(),
    );
    expect(outcome).toMatchObject({
      phase: "consolidation",
      reason: "extraction-failed",
      members: ["M1"],
    });
  });

  test("an absent format and merkle are one configuration: the same digest, and a fabricated proof is rejected as it always was", async () => {
    const absent = config();
    const merkle = config("merkle");
    expect(digestConfig(merkle)).toBe(digestConfig(absent));
    expect(digestConfig(absent)).toBe(
      keccak256Hex({ ...absent, budgets: DEFAULT_RUN_BUDGETS }),
    );

    for (const format of [undefined, "merkle"] as const) {
      // The readers hold the notary's key pair: under the Merkle format it
      // signs nothing.
      const committee = notarizedCommittee();
      const { fixture } = committee;
      const cfg = config(format);
      // M3 signs the swapped witness; a change in transit is not M3's act.
      const fabricated = new ByzantineReader(
        membersOf(fixture)[2].reader,
        (honest) =>
          reSigned(fixture, {
            ...honest,
            entries: honest.entries.map((entry) =>
              entry.key === "k1"
                ? { ...entry, proof: entryOf(honest, "k2").proof }
                : entry,
            ),
          }),
      );
      const outcome = expectCommitted(
        await new AresMigrationRun({
          ...runOptions(committee, cfg),
          members: withLastReader(fixture, fabricated),
        }).execute(),
      );
      expect(outcome.evidence.rejectedViews).toMatchObject([
        {
          reason: "merkle-proof-failure",
          view: { header: { readerId: "M3" } },
        },
      ]);
      expect([...judgeBlame(outcome.evidence, fixture.pubKeyring)]).toEqual([
        "M3",
      ]);
      expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
        true,
      );
      // The accepted views are proven by Merkle proofs, and carry no
      // notarization.
      for (const view of outcome.evidence.acceptedViews) {
        for (const entry of view.entries) {
          expect(entry.proof.path.length).toBeGreaterThan(0);
          expect(entry).not.toHaveProperty("notarization");
        }
      }
      // The state root must be the source's commitment, under either format:
      // a source that publishes none refuses the view.
      const honest = await membersOf(fixture)[0].reader.extractView(cfg);
      const noCommitment = {
        ledgerId: SOURCE_LEDGER_ID,
        height: cfg.cutoffHeight,
        committedStateRoots: [] as readonly string[],
      };
      expect(
        acceptSignedView(honest, cfg, noCommitment, fixture.pubKeyring),
      ).toMatchObject({
        accepted: false,
        reason: "state-root-not-committed",
      });
    }
  });
});
