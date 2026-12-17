import { keccak256Hex } from "../cryptography/canonical";
import {
  Endorsement,
  PublicKeyring,
  endorsementDigest,
  signDigestHex,
  verifyDigestHex,
} from "../cryptography/crypto";
import type { CommitRecord } from "../migration/target-ledger";

export type ApprovalCheck =
  | "view-closure"
  | "migrator-address"
  | "prepared-pair"
  | "staged-leaves"
  | "endorsed-digest";

export type ChallengeCheck = ApprovalCheck;

export type ProtocolPayload =
  | {
      readonly kind: "c-star-vote" | "d-star-vote";
      readonly digest: string;
      readonly vote: Uint8Array;
    }
  | {
      readonly kind: "c-star" | "d-star";
      readonly digest: string;
      readonly endorsements: readonly Endorsement[];
    }
  | {
      readonly kind: "checkpoint";
      readonly index: number;
      readonly layerDigest: string;
      readonly processedPrefixDigest: string;
      readonly dStar: string;
    }
  | {
      readonly kind: "challenge";
      readonly check: ApprovalCheck;
      readonly artifact: string;
    }
  | {
      readonly kind: "abort";
      readonly cause: string;
      readonly detail: string;
      readonly waitedFor: readonly string[];
      readonly keys: readonly string[];
    }
  | ({
      readonly kind: "commit";
      readonly approvals: readonly Endorsement[];
    } & CommitRecord);

export type SignedProtocolRecord<T extends ProtocolPayload = ProtocolPayload> =
  T & {
    readonly cfgDigest: string;
    readonly memberId: string;
    readonly signature: Uint8Array;
  };

export type SignedCommitRecord = SignedProtocolRecord<
  Extract<ProtocolPayload, { readonly kind: "commit" }>
>;

function signatures(offers: readonly Endorsement[]) {
  return offers.map(({ memberId, signature }) => ({
    memberId,
    signature: Buffer.from(signature).toString("hex"),
  }));
}

export function protocolRecordDigest(
  cfgDigest: string,
  payload: ProtocolPayload & { readonly memberId: string },
): string {
  const { kind, memberId } = payload;
  const prefix = { domain: "ares/log-record", cfgDigest, kind, memberId };
  switch (payload.kind) {
    case "c-star-vote":
    case "d-star-vote":
      return keccak256Hex({
        ...prefix,
        digest: payload.digest,
        vote: Buffer.from(payload.vote).toString("hex"),
      });
    case "c-star":
    case "d-star":
      return keccak256Hex({
        ...prefix,
        digest: payload.digest,
        endorsements: signatures(payload.endorsements),
      });
    case "checkpoint":
      return keccak256Hex({
        ...prefix,
        index: payload.index,
        layerDigest: payload.layerDigest,
        processedPrefixDigest: payload.processedPrefixDigest,
        dStar: payload.dStar,
      });
    case "challenge":
      return keccak256Hex({
        ...prefix,
        check: payload.check,
        artifact: payload.artifact,
      });
    case "abort":
      return keccak256Hex({
        ...prefix,
        cause: payload.cause,
        detail: payload.detail,
        waitedFor: payload.waitedFor,
        keys: payload.keys,
      });
    case "commit":
      return keccak256Hex({
        ...prefix,
        cStar: payload.cStar,
        cStarEndorsements: signatures(payload.cStarEndorsements),
        dStar: payload.dStar,
        dStarEndorsements: signatures(payload.dStarEndorsements),
        approvals: signatures(payload.approvals),
        finalCheckpoint: payload.finalCheckpoint,
      });
  }
}

/** Storage order is the order of the individual publications, not an order
 * the leader can choose when assembling its endorsement list. */
export function firstEndorsements(
  records: readonly SignedProtocolRecord[],
  kind: "c-star-vote" | "d-star-vote",
  digest: string,
  cfgDigest: string,
  quorum: number,
  members: ReadonlySet<string>,
  keys: PublicKeyring,
): Endorsement[] {
  const found: Endorsement[] = [];
  const seen = new Set<string>();
  const message = endorsementDigest(cfgDigest, digest);
  for (const r of records) {
    if (r?.kind === "commit") break;
    if (
      !r ||
      r.kind !== kind ||
      r.cfgDigest !== cfgDigest ||
      r.digest !== digest ||
      !members.has(r.memberId) ||
      seen.has(r.memberId) ||
      !Object.hasOwn(keys, r.memberId) ||
      !(r.vote instanceof Uint8Array) ||
      !verifyDigestHex(message, r.vote, keys[r.memberId]) ||
      !verifyDigestHex(
        protocolRecordDigest(cfgDigest, r),
        r.signature,
        keys[r.memberId],
      )
    )
      continue;
    found.push({ memberId: r.memberId, signature: r.vote });
    seen.add(r.memberId);
    if (found.length === quorum) break;
  }
  return found;
}

export function signProtocolRecord<T extends ProtocolPayload>(
  cfgDigest: string,
  memberId: string,
  payload: T,
  privateKey: Buffer,
): SignedProtocolRecord<T> {
  const message = { ...payload, memberId, cfgDigest };
  return {
    ...message,
    signature: signDigestHex(
      protocolRecordDigest(cfgDigest, message),
      privateKey,
    ),
  };
}
