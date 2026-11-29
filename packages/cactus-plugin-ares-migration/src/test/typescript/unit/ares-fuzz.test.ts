/*
 * Robustness properties over a seeded PRNG harness (fast-check is present in
 * the monorepo lockfile only as a transitive dependency of @truffle/abi-utils
 * and is NOT resolvable from this package, so the properties run on the
 * hand-rolled mulberry32 harness in utils/ares-fuzz-utils.ts - every failure
 * is reproducible via the seed).
 *
 * Properties:
 *  Metamorphic    - random valid runs (random keys and values, empty
 *                    values, one-key scopes, non-ASCII keys, f=1 committee)
 *                    produce result digests IDENTICAL regardless of member
 *                    processing order, and checkInvariants holds at every
 *                    state transition.
 *  Hostile        - random byte-mutations of signed views / decision
 *                    records fed to acceptSignedView / decision endorsement
 *                    / judge ALWAYS yield a controlled typed rejection,
 *                    never a crash, never an acceptance.
 *  Quorum         - random signature sets (dupes, outsiders, mixed cfgs,
 *                    replays from other runs, garbage) against endorsement
 *                    evaluation give EXACTLY the mathematically-correct
 *                    accept/reject.
 */

import {
  AresCanonicalizationError,
  AresInvariantViolationError,
  AresMigrationRun,
  AresRunError,
  ConflictCandidate,
  DecisionRecord,
  Endorsement,
  SignedView,
  ViewAcceptance,
  acceptSignedView,
  endorsementDigest,
  canonicalViewOrder,
  checkInvariants,
  decisionRecordDigest,
  defaultDecisionProposal,
  detectConflicts,
  digestConfig,
  evaluateEndorsements,
  judgeVerifies,
  mergeViews,
  readEscrowSnapshot,
  signDigestHex,
  signEndorsement,
  sourceCommitmentView,
  verifyDigestHex,
} from "../../../main/typescript/index";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

import { SeededRandom } from "../utils/ares-fuzz-utils";

/** The invariant guardrail, as a run observer. */
function guard(): (state: Parameters<typeof checkInvariants>[0]) => void {
  return (state) => checkInvariants(state);
}

interface RandomRunSpec {
  readonly keys: readonly string[];
  readonly publicValues: Readonly<Record<string, string>>;
  readonly conflictKey: string;
  readonly privateValue: string;
  readonly memberIds: readonly string[];
}

/**
 * Names a state key may share with a member of Object.prototype: the
 * in-memory ledgers must hold them like any other key.
 */
const PROTOTYPE_LIKE_KEYS: readonly string[] = [
  "constructor",
  "__proto__",
  "toString",
  "hasOwnProperty",
  "valueOf",
  "isPrototypeOf",
];

/** Fragments of scripts whose characters take several bytes in UTF-8, or two units in UTF-16. */
const NON_ASCII_FRAGMENTS: readonly string[] = [
  "clé",
  "ключ",
  "鍵",
  "\u00e9",
  "\u0301",
  "\ud83d\udd11",
  "\u00f1",
  "\u03a9",
];

/** A random value: ASCII or not, sometimes empty. */
function randomValue(random: SeededRandom): string {
  const length = random.int(0, 10);
  const fragment = random.bool(0.3) ? random.pick(NON_ASCII_FRAGMENTS) : "";
  return `${fragment}${random.string(length)}`;
}

/**
 * A random state key: plain ASCII, a name of a member of Object.prototype,
 * or one with characters outside ASCII.
 */
function randomKey(random: SeededRandom): string {
  const kind = random.int(0, 2);
  if (kind === 0) {
    return `key-${random.string(random.int(1, 6))}`;
  }
  if (kind === 1) {
    return random.bool(0.5)
      ? random.pick(PROTOTYPE_LIKE_KEYS)
      : `${random.pick(PROTOTYPE_LIKE_KEYS)}-${random.string(random.int(1, 3))}`;
  }
  return `${random.pick(NON_ASCII_FRAGMENTS)}${random.string(random.int(0, 4))}`;
}

/** Generates a random but VALID run specification (f=1 crash committee). */
function randomRunSpec(random: SeededRandom): RandomRunSpec {
  // From a scope of one key up.
  const keyCount = random.int(1, 6);
  const keys: string[] = [];
  while (keys.length < keyCount) {
    const key = randomKey(random);
    if (!keys.includes(key)) {
      keys.push(key);
    }
  }
  // Without a prototype: a key named "__proto__" must land in the spec
  // like any other, not set the prototype of the spec's own object.
  const publicValues: Record<string, string> = Object.create(null);
  for (const key of keys) {
    publicValues[key] = randomValue(random);
  }
  return {
    keys,
    publicValues,
    conflictKey: random.pick(keys),
    privateValue: `val-private-${random.string(random.int(1, 10))}`,
    memberIds: ["M1", "M2", "M3"],
  };
}

/** Materializes a random run spec into an executed run (guardrailed). */
async function executeRandomRun(
  spec: RandomRunSpec,
  order: readonly string[],
): Promise<{
  status: "committed" | "aborted";
  cStar: string | null;
  /** d*, the plan digest the run endorsed; null when the run aborted. */
  dStar: string | null;
  finalState: Readonly<Record<string, string>> | null;
}> {
  const config = makeConfig({
    memberIds: spec.memberIds,
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 1,
    scope: spec.keys,
  });
  const memberIdsByOrder = [...order];
  const fixture: CommitteeFixture = makeCommittee({
    memberIds: memberIdsByOrder,
    quorumSize: 2,
    visibility: {
      [spec.memberIds[1]]: { kind: "collection", name: "priv" },
    },
  });
  const privateState: Record<string, string> = Object.create(null);
  for (const key of spec.keys) {
    privateState[key] =
      key === spec.conflictKey ? spec.privateValue : spec.publicValues[key];
  }
  seedWithPrivateCollection(
    fixture.ledger,
    { ...spec.publicValues },
    "priv",
    privateState,
  );

  const run = new AresMigrationRun({
    config,
    members: memberIdsByOrder.map(
      (memberId) =>
        fixture.members.find(
          (member) => member.memberId === memberId,
        ) as (typeof fixture.members)[number],
    ),
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    // The endorsed decision picks the private candidate for the conflict.
    decisionProposals: Object.fromEntries(
      [spec.conflictKey].map((key) => [
        key,
        {
          conflictKey: key,
          chosenReaderId: spec.memberIds[1],
          chosenValue: spec.privateValue,
          cfgDigest: digestConfig(config),
        } satisfies DecisionRecord,
      ]),
    ),
    invariantObserver: guard(),
  });
  const outcome = await run.execute();
  const finalState = await outcome.targetLedger.finalState();
  return {
    status: outcome.status,
    cStar: outcome.status === "committed" ? outcome.cStarDigest : null,
    dStar: outcome.status === "committed" ? outcome.dStarDigest : null,
    finalState:
      finalState === null ? null : Object.fromEntries(finalState.entries()),
  };
}

describe("Metamorphic: member order never changes the run outcome", () => {
  test("300 seeded runs: identical (c*, final state, verdict) under reversed/shuffled member order", async () => {
    const random = new SeededRandom(0xa2e5f1);
    for (let iteration = 0; iteration < 300; iteration++) {
      const spec = randomRunSpec(random);
      const forward = await executeRandomRun(spec, spec.memberIds);
      const shuffled = random.shuffle(spec.memberIds);
      const backward = await executeRandomRun(spec, shuffled);

      expect(backward.status).toBe(forward.status);
      expect(backward.cStar).toBe(forward.cStar);
      // The plan digest is a function of the consolidated view: member
      // order does not change it either.
      expect(backward.dStar).toBe(forward.dStar);
      expect(backward.finalState).toEqual(forward.finalState);
      expect(forward.status).toBe("committed");
      if (forward.cStar !== null && backward.cStar !== null) {
        expect(forward.cStar).toBe(backward.cStar);
      }
      // The conflict was resolved through the endorsed decision.
      expect(forward.finalState?.[spec.conflictKey]).toBe(spec.privateValue);
    }
  });

  test("200 seeded view sets: Merge and conflict detection are functions of the view SET", async () => {
    const random = new SeededRandom(0xbeef);
    for (let iteration = 0; iteration < 200; iteration++) {
      const config = makeConfig({
        memberIds: ["M1", "M2", "M3"],
        quorumSize: 2,
        adversaryModel: "crash",
        maxFaults: 1,
        scope: ["k1", "k2", "k3"],
      });
      const fixture = makeCommittee({
        memberIds: ["M1", "M2", "M3"],
        quorumSize: 2,
        visibility: {
          M2: { kind: "collection", name: "priv" },
          M3: { kind: "collection", name: "priv2" },
        },
      });
      seedWithPrivateCollection(
        fixture.ledger,
        { k1: `v1-${iteration}`, k2: "shared", k3: `v3-${iteration}` },
        "priv",
        { k1: `alt-${iteration}`, k2: "shared", k3: `v3-${iteration}` },
      );
      const views = await Promise.all(
        fixture.members.map((member) => member.reader.extractView(config)),
      );
      const conflictsForward = detectConflicts(views);
      const conflictsBackward = detectConflicts(random.shuffle(views));
      expect(JSON.stringify(conflictsBackward)).toEqual(
        JSON.stringify(conflictsForward),
      );

      // Deterministic resolution: default proposal for every conflict.
      const decisions = conflictsForward.map((conflict) =>
        defaultDecisionProposal(conflict, digestConfig(config)),
      );
      const forward = mergeViews({
        acceptedViews: views,
        cfg: config,
        decisions,
      });
      const backward = mergeViews({
        acceptedViews: random.shuffle(views),
        cfg: config,
        decisions: random.shuffle([...decisions, ...decisions]),
      });
      expect(backward.digest).toBe(forward.digest);
      expect(JSON.stringify(backward.entries)).toBe(
        JSON.stringify(forward.entries),
      );
      // Canonical view order is stable under shuffling.
      expect(JSON.stringify(canonicalViewOrder(random.shuffle(views)))).toBe(
        JSON.stringify(canonicalViewOrder(views)),
      );
    }
  });
});

describe("Hostile artifacts: controlled typed rejection, never a crash, never an acceptance", () => {
  async function hostileFixture(): Promise<{
    config: ReturnType<typeof makeConfig>;
    fixture: CommitteeFixture;
    honest: SignedView;
    commitment: Awaited<ReturnType<typeof sourceCommitmentView>>;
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
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "value-1", k2: "value-2" },
      "unused",
      {},
    );
    const honest = await fixture.members[0].reader.extractView(config);
    const commitment = await sourceCommitmentView(
      fixture.ledger,
      config.cutoffHeight,
    );
    return { config, fixture, honest, commitment };
  }

  test("byte-mutated signed views: acceptSignedView never throws and never accepts (400 cases)", async () => {
    const random = new SeededRandom(0xd1ab);
    for (let iteration = 0; iteration < 400; iteration++) {
      const { config, fixture, honest, commitment } = await hostileFixture();
      const mutationKind = random.int(0, 4);
      let mutated: SignedView;
      if (mutationKind === 0) {
        mutated = {
          ...honest,
          signature: random.mutateBytes(honest.signature),
        };
      } else if (mutationKind === 1) {
        const index = random.int(0, honest.entries.length - 1);
        mutated = {
          ...honest,
          entries: honest.entries.map((entry, i) =>
            i === index
              ? { ...entry, value: random.mutateString(entry.value) }
              : entry,
          ),
        };
      } else if (mutationKind === 2) {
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
      } else if (mutationKind === 3) {
        mutated = {
          header: {
            ...honest.header,
            stateRoot: random.mutateString(honest.header.stateRoot),
          },
          signature: honest.signature,
          entries: honest.entries,
        };
      } else {
        mutated = {
          header: {
            ...honest.header,
            viewRoot: random.mutateString(honest.header.viewRoot),
          },
          signature: honest.signature,
          entries: honest.entries,
        };
      }
      let acceptance: ViewAcceptance;
      try {
        acceptance = acceptSignedView(
          mutated,
          config,
          commitment,
          fixture.pubKeyring,
        );
      } catch (error) {
        throw new Error(
          `acceptSignedView crashed on mutated view (seed 0xd1ab, iter ${iteration}, kind ${mutationKind}): ${String(error)}`,
        );
      }
      // A mutated view is never accepted.
      expect(acceptance.accepted).toBe(false);
      if (!acceptance.accepted) {
        expect(acceptance.reason.length).toBeGreaterThan(0);
      }
    }
  });

  test("deeply corrupted views (type-level corruption) are typed rejections, never throws (200 cases)", async () => {
    const random = new SeededRandom(0xc0de);
    for (let iteration = 0; iteration < 200; iteration++) {
      const { config, fixture, honest, commitment } = await hostileFixture();
      const corruption = random.int(0, 5);
      let corrupted: SignedView;
      if (corruption === 0) {
        corrupted = {
          ...honest,
          signature: random.bytes(random.int(0, 100)),
        };
      } else if (corruption === 1) {
        // Emptying the entries is well-formed but recomputes a different
        // view root -> view-root-mismatch (never accepted).
        corrupted = { ...honest, entries: [] };
      } else if (corruption === 2) {
        corrupted = {
          ...honest,
          entries: honest.entries.map((entry) => ({
            ...entry,
            proof: {
              ...entry.proof,
              path: random.bytes(8) as unknown as typeof entry.proof.path,
            },
          })),
        };
      } else if (corruption === 3) {
        corrupted = {
          header: {
            ...honest.header,
            readerId: random.string(random.int(1, 8)),
          },
          signature: random.bytes(64),
          entries: honest.entries,
        };
      } else if (corruption === 4) {
        corrupted = {
          header: { ...honest.header, height: random.int(0, 1000) },
          signature: random.bytes(64),
          entries: honest.entries,
        };
      } else {
        corrupted = {
          header: {
            readerId: random.string(3),
            height: random.int(0, 10),
            stateRoot: random.hex64(),
            viewRoot: random.hex64(),
          },
          signature: random.bytes(64),
          entries: Array.from({ length: random.int(0, 3) }, () => ({
            key: random.string(3),
            value: random.string(3),
            proof: {
              key: random.string(3),
              leafHash: random.hex64(),
              path: Array.from({ length: random.int(0, 3) }, () => ({
                siblingHash: random.hex64(),
                siblingOnLeft: random.bool(),
              })),
            },
          })),
        };
      }
      let acceptance: ViewAcceptance;
      try {
        acceptance = acceptSignedView(
          corrupted,
          config,
          commitment,
          fixture.pubKeyring,
        );
      } catch (error) {
        throw new Error(`acceptSignedView crashed: ${String(error)}`);
      }
      if (acceptance.accepted) {
        // The only way a corrupted view is accepted is when the corruption
        // was a no-op (empty entries of an honest view is still well-formed
        // but recomputes a DIFFERENT root -> never accepted).
        throw new Error(
          `corrupted view accepted (iter ${iteration}, kind ${corruption})`,
        );
      }
    }
  });

  test("mutated decision records fed to endorsement + judge: typed outcomes only (300 cases)", async () => {
    const random = new SeededRandom(0xdec1);
    const committeeIds = ["M1", "M2", "M3"];
    for (let iteration = 0; iteration < 300; iteration++) {
      const config = makeConfig({
        memberIds: committeeIds,
        quorumSize: 2,
        adversaryModel: "crash",
        maxFaults: 1,
      });
      const fixture = makeCommittee({
        memberIds: committeeIds,
        quorumSize: 2,
        visibility: { M2: { kind: "collection", name: "priv" } },
      });
      seedWithPrivateCollection(
        fixture.ledger,
        { k1: "public-v1", k2: "shared-v2" },
        "priv",
        { k1: "private-v1", k2: "shared-v2" },
      );
      const conflict = detectConflicts(
        await Promise.all(
          fixture.members.map((member) => member.reader.extractView(config)),
        ),
      )[0];
      const record = defaultDecisionProposal(conflict, digestConfig(config));

      // Mutate the record, then sign the MUTATED digest (what a byzantine
      // proposer would have the quorum sign) and evaluate.
      const field = random.int(0, 2);
      const mutatedRecord: DecisionRecord =
        field === 0
          ? { ...record, chosenValue: random.mutateString(record.chosenValue) }
          : field === 1
            ? {
                ...record,
                chosenReaderId: random.mutateString(record.chosenReaderId),
              }
            : {
                ...record,
                conflictKey: random.mutateString(record.conflictKey),
              };
      const mutatedDigest = decisionRecordDigest(mutatedRecord);
      const offers: Endorsement[] = random
        .shuffle(committeeIds)
        .map((memberId) => ({
          memberId,
          signature: signEndorsement(
            digestConfig(config),
            mutatedDigest,
            fixture.keyPairs[memberId].privateKey,
          ),
        }));

      let evaluation: ReturnType<typeof evaluateEndorsements>;
      try {
        evaluation = evaluateEndorsements(
          digestConfig(config),
          mutatedDigest,
          offers,
          fixture.pubKeyring,
          config.endorsementQuorumSize,
          new Set(config.committee),
        );
      } catch (error) {
        throw new Error(`evaluateEndorsements crashed: ${String(error)}`);
      }
      // The mutated record is internally consistent: everyone signed ITS
      // digest, so quorum math must hold exactly (all distinct signers).
      expect(evaluation.valid).toHaveLength(committeeIds.length);
      expect(evaluation.quorumMet).toBe(
        committeeIds.length >= config.endorsementQuorumSize,
      );

      // Feeding the mutated record to the RUN's own decision collection:
      // correct members only endorse proposals within the accepted
      // candidates, so an out-of-candidates proposal cannot reach quorum.
      const withinCandidates = conflict.candidates.some(
        (candidate: ConflictCandidate) =>
          candidate.readerId === mutatedRecord.chosenReaderId &&
          candidate.value === mutatedRecord.chosenValue,
      );
      const run = new AresMigrationRun({
        config,
        members: fixture.members,
        pubKeyring: fixture.pubKeyring,
        sourceAnchor: fixture.ledger,
        targetLedger: fixture.target,
        decisionProposals: {
          [mutatedRecord.conflictKey]: mutatedRecord,
        },
        invariantObserver: guard(),
      });
      const outcome = await run.execute();
      // Either the record is within candidates (commits soundly) or it is
      // not (abort with evidence) - never a crash, never an unjust commit.
      if (outcome.status === "committed") {
        expect(withinCandidates).toBe(true);
        expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
      } else {
        expect(outcome.phase).toBe("consolidation");
      }
    }
  });
});

describe("Quorum fuzz: exactly the mathematically-correct verdict", () => {
  test("400 seeded signature sets (dupes, outsiders, mixed digests, replays from other runs, garbage)", () => {
    const random = new SeededRandom(0x930);
    const committeeIds = ["M1", "M2", "M3", "M4", "M5"];
    const outsiderIds = ["R1", "R2"];
    const all = makeCommittee({
      memberIds: [...committeeIds, ...outsiderIds],
      quorumSize: 3,
    });
    const committee = new Set(committeeIds);
    const trueDigest = digestConfig(
      makeConfig({
        memberIds: committeeIds,
        quorumSize: 3,
        adversaryModel: "crash",
        maxFaults: 2,
      }),
    );
    const otherDigest = digestConfig(
      makeConfig({
        memberIds: committeeIds,
        quorumSize: 3,
        adversaryModel: "crash",
        maxFaults: 2,
        escrowCodeDigest: "other-run",
      }),
    );

    for (let iteration = 0; iteration < 400; iteration++) {
      const quorum = random.int(1, committeeIds.length);
      const offers: Endorsement[] = [];
      // Random pool of endorsements + garbage. Only one kind is the
      // endorsement of this run: the rest sign another digest, sign for
      // another run (a replay), sign the bare digest, or are noise.
      const poolSize = random.int(0, 12);
      for (let i = 0; i < poolSize; i++) {
        const memberId = random.pick([...committeeIds, ...outsiderIds]);
        const kind = random.int(0, 5);
        if (kind === 3) {
          offers.push({ memberId, signature: random.bytes(64) });
          continue;
        }
        if (!(memberId in all.keyPairs)) {
          continue;
        }
        const privateKey = all.keyPairs[memberId].privateKey;
        offers.push({
          memberId,
          signature:
            kind === 4
              ? signEndorsement(otherDigest, trueDigest, privateKey)
              : kind === 5
                ? signDigestHex(trueDigest, privateKey)
                : signEndorsement(
                    trueDigest,
                    kind === 0
                      ? trueDigest
                      : kind === 1
                        ? otherDigest
                        : random.hex64(),
                    privateKey,
                  ),
        });
      }

      const evaluation = evaluateEndorsements(
        trueDigest,
        trueDigest,
        offers,
        all.pubKeyring,
        quorum,
        committee,
      );
      // What an endorsement of this run signs: a digest bound to the run.
      const message = endorsementDigest(trueDigest, trueDigest);

      // Ground truth, computed independently of evaluateEndorsements.
      const distinctValid = new Set<string>();
      for (const offer of offers) {
        if (!committee.has(offer.memberId)) continue;
        if (distinctValid.has(offer.memberId)) continue;
        const publicKey = all.pubKeyring[offer.memberId];
        if (
          publicKey !== undefined &&
          verifyDigestHex(message, offer.signature, publicKey)
        ) {
          distinctValid.add(offer.memberId);
        }
      }
      expect(evaluation.valid).toHaveLength(distinctValid.size);
      expect(evaluation.quorumMet).toBe(distinctValid.size >= quorum);
      expect(
        evaluation.valid.every((offer) => committee.has(offer.memberId)),
      ).toBe(true);
      // Every invalid endorsement is explainable: outside the committee,
      // a duplicate of an already-counted member, or a failing signature.
      const validIds = new Set(evaluation.valid.map((offer) => offer.memberId));
      for (const offer of evaluation.invalid) {
        const explained =
          !committee.has(offer.memberId) ||
          validIds.has(offer.memberId) ||
          all.pubKeyring[offer.memberId] === undefined ||
          !verifyDigestHex(
            message,
            offer.signature,
            all.pubKeyring[offer.memberId],
          );
        expect(explained).toBe(true);
      }
    }
  });

  test("misconfigured runs surface as typed errors under fuzzed policies (100 cases)", async () => {
    const random = new SeededRandom(0xfa11);
    for (let iteration = 0; iteration < 100; iteration++) {
      const fixture = makeCommittee({
        memberIds: ["M1", "M2", "M3"],
        quorumSize: 2,
      });
      seedWithPrivateCollection(
        fixture.ledger,
        { k1: "v1", k2: "v2" },
        "u",
        {},
      );
      const config = makeConfig({
        memberIds: ["M1", "M2", "M3"],
        quorumSize: 2,
        adversaryModel: "crash",
        maxFaults: 1,
      });
      const policy = random.bool()
        ? {
            configEndorsers: random
              .shuffle(["M1", "M2", "M3", "Spy"])
              .slice(0, random.int(1, 4)),
          }
        : {
            cStarEndorsers: random
              .shuffle(["M1", "M2", "M3", "Ghost"])
              .slice(0, random.int(1, 4)),
          };
      const run = new AresMigrationRun({
        config,
        members: fixture.members,
        pubKeyring: fixture.pubKeyring,
        sourceAnchor: fixture.ledger,
        targetLedger: fixture.target,
        rounds: policy,
        invariantObserver: guard(),
      });
      try {
        const outcome = await run.execute();
        // A legal outcome must still be coherent.
        if (outcome.status === "committed") {
          expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(
            true,
          );
        }
      } catch (error) {
        // Only the typed misconfiguration error may escape.
        expect(error).toBeInstanceOf(AresRunError);
      }
    }
  });
});

// Guard against accidental canonicalization softening: hostile JSON values
// must stay typed rejections inside fuzzed runs too.
describe("Canonicalization stays fail-closed under fuzz", () => {
  test("hostile payload values never produce digests (200 cases)", () => {
    const random = new SeededRandom(0xcafe);
    const hostileValues: unknown[] = [];
    for (let iteration = 0; iteration < 200; iteration++) {
      const value: Record<string, unknown> = {};
      const kind = random.int(0, 3);
      if (kind === 0) {
        value[random.string(3)] = undefined;
      } else if (kind === 1) {
        value[random.string(3)] = Number.NaN;
      } else if (kind === 2) {
        value[random.string(3)] = 123n;
      } else {
        value[random.string(3)] = new Map();
      }
      hostileValues.push(value);
    }
    for (const value of hostileValues) {
      let threwTyped = false;
      try {
        digestConfig(value as never);
      } catch (error) {
        threwTyped = error instanceof AresCanonicalizationError;
      }
      expect(threwTyped).toBe(true);
    }
  });
});

// The invariant guard must be reachable and tamper-sensitive from the fuzz
// path as well (the sanity of the guardrail wiring under a random run).
describe("Invariant self-check catches mid-flight tampering", () => {
  test("an endorsement stripped from the evidence is flagged", async () => {
    const random = new SeededRandom(0x1248);
    const spec = randomRunSpec(random);
    const config = makeConfig({
      memberIds: spec.memberIds,
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
      scope: spec.keys,
    });
    const fixture = makeCommittee({ memberIds: spec.memberIds, quorumSize: 2 });
    seedWithPrivateCollection(
      fixture.ledger,
      { ...spec.publicValues },
      "unused",
      {},
    );
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
    });
    const outcome = await run.execute();
    if (outcome.status !== "committed") {
      throw new Error("fixture failed");
    }
    const stripped = {
      ...outcome.evidence,
      // Q_e = 2: dropping to a single endorsement breaks Invariant 4.
      configEndorsements: outcome.evidence.configEndorsements.slice(2),
    };
    const escrow = await readEscrowSnapshot(fixture.target);
    expect(() =>
      checkInvariants({
        config,
        evidence: stripped,
        pubKeyring: fixture.pubKeyring,
        escrow,
        stateMachines: outcome.stateMachines,
      }),
    ).toThrow(AresInvariantViolationError);
  });
});
