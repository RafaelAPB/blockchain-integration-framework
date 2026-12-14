/*
 * Hardening: endorsement evaluation (Invariant 4) under adversarial
 * quorum composition.
 *
 * The quorum is the set of DISTINCT committee members whose signatures
 * verify over exactly the target digest:
 *   - duplicates by the same member count once (never double-counted);
 *   - a signature by an identity outside cfg.committee (reader-only or
 *     foreign keyring entry) counts only when explicitly allowed;
 *   - a signature over a DIFFERENT digest, or over the same digest of
 *     another run (replay), never counts;
 *   - malformed signatures/digests/keys are rejections, never crashes.
 *
 * An endorsement is bound to its run: it signs a domain-separated digest of
 * digest(cfg) and the endorsed digest.
 */

import {
  AresCryptoError,
  Endorsement,
  endorsementDigest,
  evaluateEndorsements,
  generateMemberKeyPair,
  signDigestHex,
  signEndorsement,
  signPayload,
  verifyDigestHex,
  verifyPayload,
} from "../../../main/typescript/index";

import { SeededRandom } from "../utils/ares-fuzz-utils";

/** The run every endorsement of this suite is made for. */
const CFG = "ef".repeat(32);
const DIGEST = "ab".repeat(32);
const OTHER_DIGEST = "cd".repeat(32);

function makeCommittee(ids: readonly string[]) {
  const keyPairs = Object.fromEntries(
    ids.map((id) => [id, generateMemberKeyPair(id)]),
  );
  const keyring = Object.fromEntries(
    Object.entries(keyPairs).map(([id, pair]) => [id, pair.publicKey]),
  );
  return { keyPairs, keyring };
}

function sigOf(
  keyPairs: Record<string, { privateKey: Buffer }>,
  memberId: string,
  digest: string = DIGEST,
): Endorsement {
  return {
    memberId,
    signature: signEndorsement(CFG, digest, keyPairs[memberId].privateKey),
  };
}

describe("Endorsement evaluation (Invariant 4, hardened)", () => {
  test("duplicate signatures from the same member count exactly once", () => {
    const { keyPairs, keyring } = makeCommittee(["M1", "M2", "M3"]);
    const duplicateM1 = sigOf(keyPairs, "M1");
    const offers = [
      duplicateM1,
      { ...duplicateM1 },
      {
        memberId: "M1",
        signature: signDigestHex(DIGEST, keyPairs.M1.privateKey),
      },
    ];
    const evaluation = evaluateEndorsements(CFG, DIGEST, offers, keyring, 2);
    expect(evaluation.valid).toHaveLength(1);
    expect(evaluation.invalid).toHaveLength(2);
    expect(evaluation.quorumMet).toBe(false);

    // With M2 joining, the quorum is met by two DISTINCT members.
    const mixed = evaluateEndorsements(
      CFG,
      DIGEST,
      [...offers, sigOf(keyPairs, "M2"), { ...sigOf(keyPairs, "M2") }],
      keyring,
      2,
    );
    expect(
      mixed.valid.map((endorsement) => endorsement.memberId).sort(),
    ).toEqual(["M1", "M2"]);
    expect(mixed.invalid).toHaveLength(3); // the duplicate offers
    expect(mixed.quorumMet).toBe(true);
  });

  test("duplicate-counting is independent of arrival order", () => {
    const { keyPairs, keyring } = makeCommittee(["M1", "M2", "M3"]);
    const random = new SeededRandom(0xe04);
    for (let iteration = 0; iteration < 100; iteration++) {
      const offers = random.shuffle([
        sigOf(keyPairs, "M1"),
        { ...sigOf(keyPairs, "M1") },
        sigOf(keyPairs, "M2"),
        sigOf(keyPairs, "M3", OTHER_DIGEST), // wrong digest
        sigOf(keyPairs, "M3"),
      ]);
      const evaluation = evaluateEndorsements(CFG, DIGEST, offers, keyring, 3);
      expect(evaluation.valid.map((e) => e.memberId).sort()).toEqual([
        "M1",
        "M2",
        "M3",
      ]);
      expect(evaluation.invalid).toHaveLength(2);
      expect(evaluation.quorumMet).toBe(true);
    }
  });

  test("a signature from an identity outside cfg.committee does not count", () => {
    const { keyPairs, keyring } = makeCommittee(["M1", "M2", "M3", "R1"]);
    // R1 is in the keyring (a reader) but NOT in the migration committee.
    const committee = new Set(["M1", "M2", "M3"]);
    const offers = [
      sigOf(keyPairs, "M1"),
      sigOf(keyPairs, "R1"),
      sigOf(keyPairs, "R1"),
    ];
    const restricted = evaluateEndorsements(
      CFG,
      DIGEST,
      offers,
      keyring,
      2,
      committee,
    );
    expect(restricted.valid.map((e) => e.memberId)).toEqual(["M1"]);
    expect(restricted.quorumMet).toBe(false);
    // R1's signature is well-formed and DOES verify when allowed: the
    // restriction is the committee, not the key.
    const unrestricted = evaluateEndorsements(CFG, DIGEST, offers, keyring, 2);
    expect(unrestricted.valid.map((e) => e.memberId).sort()).toEqual([
      "M1",
      "R1",
    ]);
    expect(unrestricted.quorumMet).toBe(true);
  });

  test("cross-run/cross-config replay: a signature over a different digest never counts", () => {
    const { keyPairs, keyring } = makeCommittee(["M1", "M2"]);
    const offers = [
      sigOf(keyPairs, "M1", OTHER_DIGEST),
      sigOf(keyPairs, "M2", OTHER_DIGEST),
    ];
    const evaluation = evaluateEndorsements(CFG, DIGEST, offers, keyring, 2);
    expect(evaluation.valid).toHaveLength(0);
    expect(evaluation.quorumMet).toBe(false);
  });

  test("Q_e boundary is exact: q-1 rejects, q accepts, q+1 accepts", () => {
    const { keyPairs, keyring } = makeCommittee(["M1", "M2", "M3", "M4"]);
    const quorum = 3;
    const endorsers = ["M1", "M2", "M3", "M4"];
    for (let k = 0; k <= endorsers.length; k++) {
      const offers = endorsers.slice(0, k).map((id) => sigOf(keyPairs, id));
      const evaluation = evaluateEndorsements(
        CFG,
        DIGEST,
        offers,
        keyring,
        quorum,
      );
      expect(evaluation.quorumMet).toBe(k >= quorum);
      expect(evaluation.valid).toHaveLength(Math.min(k, endorsers.length));
    }
  });

  test("malformed signatures, digests and keys are rejections, never crashes", () => {
    const { keyPairs, keyring } = makeCommittee(["M1", "M2"]);
    const random = new SeededRandom(0x3bad);
    for (let iteration = 0; iteration < 200; iteration++) {
      const hostile: Endorsement[] = [
        { memberId: "M1", signature: random.bytes(64) }, // garbage bytes
        { memberId: "M1", signature: random.bytes(63) }, // short
        { memberId: "M1", signature: random.bytes(65) }, // long
        { memberId: "M1", signature: new Uint8Array(0) }, // empty
        { memberId: "Ghost", signature: random.bytes(64) }, // unknown key
      ];
      const evaluation = evaluateEndorsements(CFG, DIGEST, hostile, keyring, 1);
      expect(evaluation.valid).toHaveLength(0);
      expect(evaluation.quorumMet).toBe(false);
    }
    // Malformed digests fail closed.
    for (const badDigest of [
      "",
      "zz",
      "ab".repeat(31),
      `${"ab".repeat(32)}ff`,
      "not-hex",
    ]) {
      expect(
        verifyDigestHex(
          endorsementDigest(CFG, badDigest),
          sigOf(keyPairs, "M1").signature,
          keyring.M1,
        ),
      ).toBe(false);
      const evaluation = evaluateEndorsements(
        CFG,
        badDigest,
        [sigOf(keyPairs, "M1")],
        keyring,
        1,
      );
      expect(evaluation.quorumMet).toBe(false);
    }
    // Malformed public keys fail closed.
    expect(
      verifyDigestHex(
        endorsementDigest(CFG, DIGEST),
        sigOf(keyPairs, "M1").signature,
        new Uint8Array(33),
      ),
    ).toBe(false);
  });

  test("signDigestHex fails closed with the typed error on malformed digests", () => {
    const { keyPairs } = makeCommittee(["M1"]);
    expect(() => signDigestHex("nothex", keyPairs.M1.privateKey)).toThrow(
      AresCryptoError,
    );
    expect(() =>
      signDigestHex("ab".repeat(20), keyPairs.M1.privateKey),
    ).toThrow(AresCryptoError);
  });

  test("payload signing round-trips; any payload mutation invalidates", () => {
    const { keyPairs, keyring } = makeCommittee(["M1"]);
    const payload = { view: "entries", height: 7, ids: ["a", "b"] };
    const signature = signPayload(payload, keyPairs.M1.privateKey);
    expect(verifyPayload(payload, signature, keyring.M1)).toBe(true);
    expect(
      verifyPayload({ ...payload, height: 8 }, signature, keyring.M1),
    ).toBe(false);
    expect(
      verifyPayload(
        { height: 7, view: "entries", ids: ["a", "b"] },
        signature,
        keyring.M1,
      ),
    ).toBe(true); // key order is irrelevant (canonical digest)
  });

  test("an endorsement replays in no other run: the same digest under another cfgDigest counts for nothing", () => {
    const { keyPairs, keyring } = makeCommittee(["M1", "M2"]);
    const offers = [sigOf(keyPairs, "M1"), sigOf(keyPairs, "M2")];
    expect(
      evaluateEndorsements(CFG, DIGEST, offers, keyring, 2).quorumMet,
    ).toBe(true);
    // The very same signatures, evaluated in another run.
    const otherRun = "99".repeat(32);
    const replayed = evaluateEndorsements(otherRun, DIGEST, offers, keyring, 2);
    expect(replayed.valid).toEqual([]);
    expect(replayed.invalid).toEqual(offers);
    expect(replayed.quorumMet).toBe(false);
    // A signature over the bare digest, as an earlier version of the protocol
    // took it, counts nowhere.
    const bare: Endorsement = {
      memberId: "M1",
      signature: signDigestHex(DIGEST, keyPairs.M1.privateKey),
    };
    expect(evaluateEndorsements(CFG, DIGEST, [bare], keyring, 1).valid).toEqual(
      [],
    );
    // And the message of an endorsement is not the digest of any other act.
    expect(endorsementDigest(CFG, DIGEST)).not.toBe(DIGEST);
    expect(endorsementDigest(CFG, DIGEST)).not.toBe(
      endorsementDigest(otherRun, DIGEST),
    );
    expect(endorsementDigest(CFG, DIGEST)).not.toBe(
      endorsementDigest(CFG, OTHER_DIGEST),
    );
  });
});
