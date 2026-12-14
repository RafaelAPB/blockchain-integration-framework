import {
  AresConfig,
  AresConfigError,
  digestConfig,
  validateAresConfig,
} from "../../../main/typescript/protocol/ares-cfg";
import {
  generateMemberKeyPair,
  notarizationDigest,
  signDigestHex,
} from "../../../main/typescript/cryptography/crypto";
import { InMemoryLedger } from "../../../main/typescript/ledgers/in-memory-ledger";
import {
  SignedView,
  ViewEntry,
  acceptSignedView,
  entryForPolicy,
  verifyEntryOpening,
  viewEntriesRoot,
  viewOpeningDigest,
  viewHeaderDigest,
} from "../../../main/typescript/views/ledger-reader";
import {
  buildMerkleTree,
  merkleValueHash,
} from "../../../main/typescript/cryptography/merkle";
import {
  consolidatedViewDigest,
  mergeViews,
} from "../../../main/typescript/views/merge";
import { buildPlanWithDigest } from "../../../main/typescript/migration/plan";
import { AresMigrationRun } from "../../../main/typescript/protocol/run";
import { judgeReport } from "../../../main/typescript/evidence/judge";
import { checkInvariants } from "../../../main/typescript/evidence/invariants";
import { makeCommittee, makeConfig } from "../utils/ares-test-harness";
import { buildSignedKvView } from "../../../main/typescript/ledgers/kv-view";
import {
  CapabilityReader,
  CapabilityAnchor,
  MigrationCapableContract,
} from "../../../main/typescript/ledgers/capability";

const secret = "source-only value";
const state: Readonly<Record<string, string>> = {
  "records/alice": secret,
  "wallets/alice": "8",
  "accounts/alice": "7",
};

const cfg: AresConfig = {
  migrationId: "domain-policy",
  sourceLedgerId: "source",
  targetLedgerId: "target",
  committee: ["reader"],
  scope: Object.keys(state),
  cutoffHeight: 1,
  confirmationBufferDepth: 0,
  endorsementQuorumSize: 1,
  identityMap: {},
  escrowCodeDigest: "escrow",
};

const application = {
  contracts: ["accounts-contract", "records-contract", "wallets-contract"],
  domains: ["accounts", "records", "wallets"],
};
const mixed: AresConfig = {
  ...cfg,
  application,
  referencePolicy: { records: "referenced" },
};
const reader = generateMemberKeyPair("reader");
const notary = generateMemberKeyPair("reader");
const designation = {
  memberId: notary.memberId,
  publicKey: Buffer.from(notary.publicKey).toString("hex"),
};
const keyring = { reader: reader.publicKey };
const tree = buildMerkleTree(
  Object.entries(state).map(([key, value]) => ({ key, value })),
);
const commitment = {
  ledgerId: cfg.sourceLedgerId,
  height: cfg.cutoffHeight,
  committedStateRoots: [tree.root],
};

function project(config: AresConfig): ViewEntry[] {
  return config.scope.map((key) =>
    entryForPolicy(config, key, state[key], tree.proofs[key]),
  );
}

// Deliberately sign independent of the honest reader's policy checks.
function signed(config: AresConfig, entries: readonly ViewEntry[]): SignedView {
  const header = {
    readerId: reader.memberId,
    cfgDigest: digestConfig(config),
    height: cfg.cutoffHeight,
    stateRoot: tree.root,
    viewRoot: viewEntriesRoot(entries),
    openingDigest: viewOpeningDigest(entries),
  };
  return {
    entries,
    header,
    signature: signDigestHex(viewHeaderDigest(header), reader.privateKey),
  };
}

function attest(config: AresConfig, entry: ViewEntry): ViewEntry {
  const signature = signDigestHex(
    notarizationDigest({
      ...entry,
      cfgDigest: digestConfig(config),
      ledgerId: cfg.sourceLedgerId,
      height: cfg.cutoffHeight,
      stateRoot: tree.root,
      notaryId: notary.memberId,
    }),
    notary.privateKey,
  );
  return { ...entry, notarization: { notaryId: notary.memberId, signature } };
}

test("a policy for an undeclared domain is not a migrated-domain default", () => {
  const invalid = {
    ...cfg,
    application,
    referencePolicy: { typo: "referenced" },
  };
  expect(() => validateAresConfig(invalid as AresConfig)).toThrow(
    AresConfigError,
  );
});

test.each([
  { application: null },
  { application: undefined },
  { referencePolicy: {} },
  { application: { ...application, domains: ["records", "records"] } },
  { application: { ...application, domains: ["records/alice"] } },
  { application: { ...application, contracts: [] } },
  { application, referencePolicy: null },
  {
    application,
    referencePolicy: Object.defineProperty({}, "records", {
      value: "referenced",
    }),
  },
  { application, referencePolicy: { records: "reference" } },
  { application, scope: ["alice"] },
  { application, scope: ["records/"] },
  { application, scope: ["missing/alice"] },
])("malformed explicit declaration is not legacy: %j", (overrides) => {
  expect(() =>
    validateAresConfig({ ...cfg, ...overrides } as AresConfig),
  ).toThrow(AresConfigError);
});

test("the agreement digest binds the declared application and the policy", () => {
  validateAresConfig(mixed);
  expect(digestConfig(mixed)).not.toBe(
    digestConfig({ ...mixed, referencePolicy: {} }),
  );
  expect(digestConfig(mixed)).not.toBe(
    digestConfig({
      ...mixed,
      application: { ...application, contracts: ["other-contract"] },
    }),
  );
});

test.each(["merkle", "notarization"] as const)(
  "native in-memory → BUNGEE → verifier: mixed %s view opens without disclosing reference plaintext",
  async (proofFormat) => {
    const config = {
      ...mixed,
      proofFormat,
      ...(proofFormat === "notarization" && { notary: designation }),
    };
    const ledger = new InMemoryLedger({ ledgerId: cfg.sourceLedgerId });
    ledger.appendBlock(state);
    const nativeReader = ledger.createReader({
      readerId: reader.memberId,
      keyPair: reader,
      visibility: { kind: "public" },
      notary,
    });
    const view = await nativeReader.extractView(config);
    expect(
      acceptSignedView(view, config, commitment, keyring, notary.publicKey),
    ).toEqual({ accepted: true });
    expect(view.entries[0]).toMatchObject({
      key: "records/alice",
      kind: "reference",
      value: merkleValueHash(secret),
      pointer: expect.any(String),
    });
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(view.entries[2]).toMatchObject({
      key: "accounts/alice",
      kind: "value",
      value: "7",
    });
  },
);

test.each(["merkle", "notarization"] as const)(
  "%s: even a validly signed and proven opening of the wrong kind is refused in either direction",
  (proofFormat) => {
    const config = {
      ...mixed,
      proofFormat,
      ...(proofFormat === "notarization" && { notary: designation }),
    };
    const opposite: AresConfig = {
      ...config,
      referencePolicy: { records: "migrated", accounts: "referenced" },
    };
    for (const key of ["records/alice", "accounts/alice"]) {
      const wrong = entryForPolicy(opposite, key, state[key], tree.proofs[key]);
      expect(verifyEntryOpening(wrong, tree.root)).toBe(true);
      const view = signed(config, [attest(config, wrong)]);
      expect(
        acceptSignedView(view, config, commitment, keyring, notary.publicKey),
      ).toMatchObject({
        accepted: false,
        reason: "entry-policy-mismatch",
      });
    }
    const legacy = {
      key: "accounts/alice",
      value: "7",
      proof: tree.proofs["accounts/alice"],
    };
    expect(
      acceptSignedView(
        signed(config, [attest(config, legacy)]),
        config,
        commitment,
        keyring,
        notary.publicKey,
      ),
    ).toMatchObject({
      accepted: false,
      reason: "entry-policy-mismatch",
    });
  },
);

test("reference opening binds the qualified source key and value commitment; the signed root, notary and c* bind the locator", () => {
  const [ref] = project(mixed);
  expect(verifyEntryOpening(ref, tree.root)).toBe(true);
  for (const other of [
    { ...commitment, ledgerId: "another-ledger" },
    { ...commitment, height: commitment.height + 1 },
  ]) {
    expect(
      acceptSignedView(signed(mixed, [ref]), mixed, other, keyring),
    ).toMatchObject({ accepted: false, reason: "state-root-not-committed" });
  }
  for (const altered of [
    { ...ref, key: "wallets/alice" },
    { ...ref, value: merkleValueHash("different") },
    { ...ref, proof: tree.proofs["wallets/alice"] },
    { ...ref, proof: { ...ref.proof, path: new Array(1) } },
  ]) {
    expect(verifyEntryOpening(altered, tree.root)).toBe(false);
  }
  const wrong = { ...ref, pointer: `${ref.pointer}/elsewhere` };
  expect(viewEntriesRoot([wrong])).not.toBe(viewEntriesRoot([ref]));
  expect(consolidatedViewDigest([wrong])).not.toBe(
    consolidatedViewDigest([ref]),
  );
  expect(
    acceptSignedView(
      { ...signed(mixed, [ref]), entries: [wrong] },
      mixed,
      commitment,
      keyring,
    ),
  ).toMatchObject({ reason: "view-opening-mismatch" });
  expect(
    acceptSignedView(signed(mixed, [wrong]), mixed, commitment, keyring),
  ).toMatchObject({ reason: "entry-policy-mismatch" });
  const config: AresConfig = {
    ...mixed,
    proofFormat: "notarization",
    notary: designation,
  };
  const altered = { ...attest(config, ref), pointer: wrong.pointer };
  expect(
    acceptSignedView(
      signed(config, [altered]),
      config,
      commitment,
      keyring,
      notary.publicKey,
    ),
  ).toMatchObject({ reason: "notarization-failure" });
});

test.each(["packed", "digest", "packed-digest"] as const)(
  "%s: deterministic coverage includes references but the plan has only contiguous migrated layers",
  (migrationGranularity) => {
    const config = { ...mixed, migrationGranularity };
    function consolidate(config: AresConfig, reverse: boolean) {
      const entries = project(config);
      const partial = [
        signed(config, entries.slice(0, 1)),
        signed(config, entries.slice(1)),
      ];
      return mergeViews({
        cfg: config,
        decisions: [],
        acceptedViews: reverse ? partial.reverse() : partial,
      });
    }
    const view = consolidate(config, false);
    expect(view).toEqual(consolidate(config, true));
    const plan = buildPlanWithDigest(view, config);
    expect(plan.transactions.map(({ key, layer }) => [key, layer])).toEqual([
      ["accounts/alice", 0],
      ["wallets/alice", 1],
    ]);
    // Same source values, different ledger => different canonical reference locator.
    const other = { ...config, sourceLedgerId: "another-source" };
    const otherView = consolidate(other, false);
    expect(otherView.digest).not.toBe(view.digest);
    expect(buildPlanWithDigest(otherView, other).tree.root).toBe(
      plan.tree.root,
    );
  },
);

test("incomplete coverage names sorted domains and keys, including domains with no scoped keys", () => {
  const config = {
    ...mixed,
    application: {
      ...application,
      domains: [...application.domains, "archive"],
    },
  };
  for (const scope of [cfg.scope, [...cfg.scope].reverse()]) {
    expect(() =>
      mergeViews({
        cfg: { ...config, scope },
        decisions: [],
        acceptedViews: [signed(config, [project(config)[2]])],
      }),
    ).toThrow(
      expect.objectContaining({
        kind: "incomplete-coverage",
        keys: ["records/alice", "wallets/alice"],
        uncoveredDomains: ["archive", "records", "wallets"],
        message: expect.stringContaining(
          "uncovered domains: archive, records, wallets",
        ),
      }),
    );
  }
});

test("all-reference scope covers the domain but fails planning explicitly; no dummy write", () => {
  const config = {
    ...mixed,
    scope: ["records/alice"],
    application: { contracts: ["records-contract"], domains: ["records"] },
  };
  const view = mergeViews({
    cfg: config,
    decisions: [],
    acceptedViews: [signed(config, project(config))],
  });
  expect(view.digest).toBe(consolidatedViewDigest(project(config)));
  expect(() => buildPlanWithDigest(view, config)).toThrow(
    /no migrated values.*empty plan/,
  );
});

test.each(["merkle", "notarization"] as const)(
  "%s: escrow writes only migrated values and the judge rejects a reference injected into the target",
  async (proofFormat) => {
    const notary = generateMemberKeyPair("M1");
    const proposal = {
      memberIds: ["M1", "M2"],
      quorumSize: 2,
      application,
      scope: cfg.scope,
      referencePolicy: mixed.referencePolicy,
      proofFormat,
      notary,
    };
    const fixture = makeCommittee({ ...proposal, notary });
    const config = makeConfig(proposal);
    fixture.ledger.appendBlock(state);
    const outcome = await new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      notaryPublicKey: notary.publicKey,
      invariantObserver: checkInvariants,
    }).execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected a mixed-domain commit: ${outcome.detail}`);
    }
    const evidence = outcome.evidence;
    expect(evidence.finalTargetState).toEqual({
      "accounts/alice": "7",
      "wallets/alice": "8",
    });
    expect(
      judgeReport(evidence, fixture.pubKeyring, notary.publicKey).predicates
        .soundness,
    ).toBe(true);
    const injected = {
      ...evidence,
      finalTargetState: {
        ...evidence.finalTargetState,
        "records/alice": merkleValueHash(secret),
      },
    };
    expect(
      judgeReport(injected, fixture.pubKeyring, notary.publicKey).predicates
        .soundness,
    ).toBe(false);
  },
);

test("legacy keys remain opaque; neither reference nor untagged explicit-domain entries can bypass the policy", () => {
  const entries = project(cfg);
  expect(entries.every((entry) => entry.kind === undefined)).toBe(true);
  expect(viewEntriesRoot(entries)).toBe(tree.root);
  expect(
    acceptSignedView(signed(cfg, entries), cfg, commitment, keyring),
  ).toEqual({ accepted: true });
  expect(
    acceptSignedView(signed(cfg, project(mixed)), cfg, commitment, keyring),
  ).toMatchObject({ accepted: false });
  expect(() =>
    buildPlanWithDigest(
      { entries, digest: consolidatedViewDigest(entries) },
      mixed,
    ),
  ).toThrow(/domain policy/);
});

test("KV namespace reader projects same-local-key states under their own domains", () => {
  const instances = Object.entries(state).map(([qualified, value]) => ({
    instanceName: qualified.split("/")[0],
    entries: { alice: value },
    committedRoot: buildMerkleTree([{ key: "alice", value }]).root,
  }));
  const view = buildSignedKvView({
    cfg: mixed,
    sourceLedgerId: mixed.sourceLedgerId,
    readerId: reader.memberId,
    keyPair: reader,
    height: 1,
    instances,
  });
  expect(acceptSignedView(view, mixed, commitment, keyring)).toEqual({
    accepted: true,
  });
  expect(view.entries).toEqual(project(mixed));
});

test("a single named capability domain verifies its local snapshot before opening the qualified source root", async () => {
  const root = buildMerkleTree([{ key: "alice", value: secret }]).root;
  const contract: MigrationCapableContract = {
    ledgerId: cfg.sourceLedgerId,
    contractId: "records-contract",
    blockNumber: async () => 1n,
    state: async () => ({
      keys: ["alice"],
      values: [secret],
      entries: new Map([["alice", secret]]),
      root,
    }),
    snapshotState: async () => ({
      taken: true,
      root: `0x${root}`,
      entryCount: 1,
      height: 1,
    }),
    isFrozen: jest.fn(),
    isDecommissioned: jest.fn(),
    freeze: jest.fn(),
    unfreeze: jest.fn(),
    snapshot: jest.fn(),
    decommission: jest.fn(),
    probeWrite: jest.fn(),
    isRefusal: jest.fn(),
    isFrozenRefusal: jest.fn(),
  };
  const contracts = [{ domain: "records", contract }];
  const view = await new CapabilityReader({
    readerId: reader.memberId,
    keyPair: reader,
    contracts,
  }).extractView(mixed);
  const roots = await new CapabilityAnchor({ contracts }).committedStateRootsAt(
    1,
  );
  expect(roots).not.toContain(root);
  expect(
    acceptSignedView(
      view,
      mixed,
      { ...commitment, committedStateRoots: roots },
      keyring,
    ),
  ).toEqual({ accepted: true });
  expect(view.entries).toHaveLength(1);
  expect(view.entries[0]).toMatchObject({
    key: "records/alice",
    kind: "reference",
    value: merkleValueHash(secret),
  });
});
