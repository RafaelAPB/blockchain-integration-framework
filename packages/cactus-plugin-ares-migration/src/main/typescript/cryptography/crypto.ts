/*
 * Signature utilities for the Ares migration protocol.
 *
 * Individual (non-threshold) secp256k1 signatures are used deliberately so
 * that attribution is per-signer by construction (Design Rationale, paper
 * Section on individual accountability). Every quorum is a collection of
 * individual signatures over a digest, which keeps the blame function
 * trivially per-signer.
 */

import secp256k1 from "secp256k1";
import { Secp256k1Keys } from "@hyperledger-cacti/cactus-common";
import { keccak256Hex } from "./canonical";

/** Key pair of one migration consortium member (or source reader, or the notary). */
export interface MemberKeyPair {
  readonly memberId: string;
  readonly privateKey: Buffer;
  readonly publicKey: Uint8Array;
}

/** Public keys of all members and readers, indexed by process id. */
export type PublicKeyring = Readonly<Record<string, Uint8Array>>;

/**
 * One individual signature by member `memberId`: over the message of a
 * protocol act of one run (see endorsementDigest and approvalDigest).
 */
export interface Endorsement {
  readonly memberId: string;
  readonly signature: Uint8Array;
}

/** Generates a fresh secp256k1 key pair for a member or reader. */
export function generateMemberKeyPair(memberId: string): MemberKeyPair {
  const generated = Secp256k1Keys.generateKeyPairsBuffer();
  return {
    memberId,
    privateKey: generated.privateKey,
    publicKey: generated.publicKey,
  };
}

/** Signs a 32-byte message given as hex with a secp256k1 private key. */
export function signDigestHex(
  digestHex: string,
  privateKey: Buffer,
): Uint8Array {
  if (!isDigestHex(digestHex)) {
    throw new AresCryptoError(
      `signDigestHex: expected a 32-byte hex digest, got ${describeDigestHex(digestHex)}`,
    );
  }
  return secp256k1.ecdsaSign(Buffer.from(digestHex, "hex"), privateKey)
    .signature;
}

/**
 * Verifies a secp256k1 signature over a 32-byte message given as hex.
 *
 * Fail-closed: malformed inputs (wrong-length or non-hex digest,
 * wrong-length signature, malformed public key) return `false` instead of
 * leaking a raw exception from the native binding - hostile artifacts must
 * be rejections, never crashes.
 */
export function verifyDigestHex(
  digestHex: string,
  signature: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  if (
    !isDigestHex(digestHex) ||
    !isSignature(signature) ||
    !isPublicKey(publicKey)
  ) {
    return false;
  }
  try {
    return secp256k1.ecdsaVerify(
      signature,
      Buffer.from(digestHex, "hex"),
      publicKey,
    );
  } catch {
    // Defensive: the native binding rejects some borderline encodings with a
    // throw. A verification failure is a boolean result, never a crash.
    return false;
  }
}

/** 64 hex characters = 32 bytes (case-insensitive). */
export function isDigestHex(digestHex: unknown): digestHex is string {
  return typeof digestHex === "string" && /^[0-9a-fA-F]{64}$/.test(digestHex);
}

function isSignature(signature: Uint8Array): boolean {
  return signature instanceof Uint8Array && signature.length === 64;
}

/**
 * Whether `publicKey` has the shape verification accepts: the 33 or 65
 * bytes of a secp256k1 public key. Anything else never verifies, and fails
 * closed here instead of passing for a key.
 */
export function isPublicKey(publicKey: unknown): publicKey is Uint8Array {
  return (
    publicKey instanceof Uint8Array &&
    (publicKey.length === 33 || publicKey.length === 65)
  );
}

function describeDigestHex(digestHex: unknown): string {
  return typeof digestHex === "string"
    ? `hex string of length ${digestHex.length}`
    : typeof digestHex;
}

/**
 * Signs an arbitrary JSON-representable protocol payload. The payload is
 * canonicalized and digested before signing, so verification recomputes the
 * exact same digest from the payload alone (no encoding ambiguity).
 */
export function signPayload(payload: unknown, privateKey: Buffer): Uint8Array {
  return signDigestHex(keccak256Hex(payload), privateKey);
}

/** Verifies a signature produced by {@link signPayload}. */
export function verifyPayload(
  payload: unknown,
  signature: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  return verifyDigestHex(keccak256Hex(payload), signature, publicKey);
}

/** Result of validating a set of endorsements against an expected digest. */
export interface EndorsementEvaluation {
  /** Endorsements whose signature verifies over the digest, for an allowed member. */
  readonly valid: readonly Endorsement[];
  /** Endorsements that are forged, malformed, or bind another digest or run. */
  readonly invalid: readonly Endorsement[];
  /** True when the distinct valid endorsers reach the required quorum. */
  readonly quorumMet: boolean;
}

/**
 * The digest a member signs to endorse `digest` in the run of
 * `cfgDigest`: a domain-separated digest of the run and the digest. The
 * signature of an endorsement replays in no other run, whatever the key
 * signs elsewhere.
 */
export function endorsementDigest(cfgDigest: string, digest: string): string {
  return keccak256Hex({ domain: "ares/endorsement", cfgDigest, digest });
}

/**
 * The digest a member signs to approve the pair (c*, d*) on the escrow in
 * the run of `cfgDigest`.
 */
export function approvalDigest(
  cfgDigest: string,
  cStarDigest: string,
  dStarDigest: string,
): string {
  return keccak256Hex({
    domain: "ares/approval",
    cfgDigest,
    cStar: cStarDigest,
    dStar: dStarDigest,
    act: "approve",
  });
}

/** What a notary signs over: one entry of a view, with what binds it. */
export interface NotarizedEntry {
  /** digest(cfg) of the run the view is extracted for. */
  readonly cfgDigest: string;
  /** The source ledger the entry was read from. */
  readonly ledgerId: string;
  /** The height and the state root of the view's header. */
  readonly height: number;
  readonly stateRoot: string;
  /** The identifier of the notary, as its key pair names it. */
  readonly notaryId: string;
  readonly key: string;
  readonly value: string;
  readonly kind?: "value" | "reference";
  readonly pointer?: string;
}

/**
 * The digest a notary signs to notarize one entry of a view, in the proof
 * format "notarization": the ledger, the height and the state root of the
 * view's header, the entry, and the run (digest(cfg)). Domain-separated
 * like the other signed messages of a run, and bound to all of the above,
 * so that a notarization stands for one entry of one view of one run, and
 * replays on no other.
 */
export function notarizationDigest(notarized: NotarizedEntry): string {
  return keccak256Hex({
    domain: "ares/notarization",
    cfgDigest: notarized.cfgDigest,
    ledgerId: notarized.ledgerId,
    height: notarized.height,
    stateRoot: notarized.stateRoot,
    notaryId: notarized.notaryId,
    key: notarized.key,
    value: notarized.value,
    ...(notarized.kind === undefined ? {} : { kind: notarized.kind }),
    ...(notarized.pointer === undefined ? {} : { pointer: notarized.pointer }),
  });
}

/** The signature of a key over the endorsement of `digest` in the run of `cfgDigest`. */
export function signEndorsement(
  cfgDigest: string,
  digest: string,
  privateKey: Buffer,
): Uint8Array {
  return signDigestHex(endorsementDigest(cfgDigest, digest), privateKey);
}

/** Typed failure of a signing/verification helper (fail-closed entry points). */
export class AresCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresCryptoError";
  }
}

/**
 * Validates a collection of endorsements of `digestHex` in the run of
 * `cfgDigest`.
 *
 * Endorsement binding (I5): the quorum counts distinct members whose
 * individual signatures verify against the member public keys over exactly
 * the endorsement message of `cfgDigest` and `digestHex`. A signature over
 * any other digest, or over the same digest of another run, does not count
 * toward the quorum, and neither does a second signature by an
 * already-counted member: quorum is a set of DISTINCT members, so duplicates
 * are classified invalid and never double-counted.
 *
 * When `allowedMemberIds` is given, only those identities count
 * toward the quorum - pass the run's cfg.committee so a signature from an
 * identity outside the migration committee (e.g. a reader-only key, or an
 * unrelated keyring entry) can never complete Q_e.
 */
export function evaluateEndorsements(
  cfgDigest: string,
  digestHex: string,
  endorsements: readonly Endorsement[],
  keyring: PublicKeyring,
  quorumSize: number,
  allowedMemberIds?: ReadonlySet<string>,
): EndorsementEvaluation {
  const message = endorsementDigest(cfgDigest, digestHex);
  const seenMemberIds = new Set<string>();
  const valid: Endorsement[] = [];
  const invalid: Endorsement[] = [];
  for (const endorsement of endorsements) {
    const publicKey = keyring[endorsement.memberId];
    const memberAllowed =
      allowedMemberIds === undefined ||
      allowedMemberIds.has(endorsement.memberId);
    const signatureOk =
      publicKey !== undefined &&
      memberAllowed &&
      !seenMemberIds.has(endorsement.memberId) &&
      verifyDigestHex(message, endorsement.signature, publicKey);
    if (signatureOk) {
      seenMemberIds.add(endorsement.memberId);
      valid.push(endorsement);
    } else {
      invalid.push(endorsement);
    }
  }
  return {
    valid,
    invalid,
    quorumMet: valid.length >= Math.max(quorumSize, 0),
  };
}
