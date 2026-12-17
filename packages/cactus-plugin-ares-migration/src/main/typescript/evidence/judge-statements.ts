import { keccak256Hex } from "../cryptography/canonical";
import {
  Endorsement,
  endorsementDigest,
  isDigestHex,
  PublicKeyring,
  verifyDigestHex,
} from "../cryptography/crypto";
import {
  AresConfig,
  digestConfig,
  IMigrationInvitation,
  validateAresConfig,
} from "../protocol/ares-cfg";
import { controllerAddress, migrationInstanceDigest } from "./judge-bindings";

/** Another signed proposal, not a digest asserted inside this proposal. */
export interface IConfigEndorsementWitness {
  readonly config: AresConfig;
  readonly cfgDigest: string;
  readonly configEndorsements: readonly Endorsement[];
}

export function matchesInvitation(
  cfg: AresConfig,
  invitation: IMigrationInvitation,
): boolean {
  return (
    cfg.migrationId === invitation.migrationId &&
    cfg.sourceLedgerId === invitation.sourceLedgerId &&
    cfg.targetLedgerId === invitation.targetLedgerId &&
    !!cfg.migratorAddress &&
    (invitation.migratorAddress === undefined ||
      cfg.migratorAddress === invitation.migratorAddress) &&
    (invitation.endorsementQuorumSize === undefined ||
      cfg.endorsementQuorumSize === invitation.endorsementQuorumSize) &&
    migrationInstanceDigest(cfg) === invitation.instanceDigest
  );
}

/** Verify P under *this proposal's* digest. Only then can another P for
 * the same invitation be compared with it, one signer at a time. */
export function configVoteSigners(
  witness: IConfigEndorsementWitness,
  invitation: IMigrationInvitation,
  keys: PublicKeyring,
): readonly string[] {
  try {
    const { config, cfgDigest, configEndorsements } = witness;
    validateAresConfig(config);
    if (
      cfgDigest !== digestConfig(config) ||
      !matchesInvitation(config, invitation) ||
      !Array.isArray(configEndorsements)
    )
      return [];
    const members = new Set(config.committee);
    // P binds a key, not the display name on the endorsement wrapper.
    const addresses = config.committee
      .filter((id) => Object.hasOwn(keys, id))
      .map((id) => controllerAddress(keys[id]));
    if (new Set(addresses).size !== addresses.length) return [];
    const message = endorsementDigest(cfgDigest, cfgDigest);
    return configEndorsements
      .filter(
        (e) =>
          e &&
          members.has(e.memberId) &&
          Object.hasOwn(keys, e.memberId) &&
          verifyDigestHex(message, e.signature, keys[e.memberId]),
      )
      .map((e) => e.memberId);
  } catch {
    return [];
  }
}

/** Supplement to a quorum endorsement: attests the round as well as the bytes. */
export type JudgeRoundMessage =
  | { readonly round: "cfg" | "c-star" | "d-star"; readonly digest: string }
  | {
      readonly round: "prepare";
      readonly cStar: string;
      readonly dStar: string;
    };

export type SignedRoundStatement = JudgeRoundMessage & {
  readonly memberId: string;
  readonly signature: Uint8Array;
};

/** Bare quorum endorsements do not sign a round; moving one between lists
 * cannot be evidence of equivocation. Statements belong to one cfg context;
 * independent configuration proposals instead carry their own endorsements. */
export function roundStatementDigest(
  migrationId: string,
  cfgDigest: string,
  memberId: string,
  message: JudgeRoundMessage,
): string {
  const { round } = message;
  return keccak256Hex({
    domain: "ares/round-statement",
    migrationId,
    cfgDigest,
    memberId,
    round,
    ...(message.round === "prepare"
      ? { cStar: message.cStar, dStar: message.dStar }
      : { digest: message.digest }),
  });
}

export function verifiedRoundStatements(
  statements: readonly SignedRoundStatement[],
  migrationId: string,
  cfgDigest: string,
  keyring: PublicKeyring,
  committee: ReadonlySet<string>,
): readonly SignedRoundStatement[] {
  return statements.filter((s) => {
    if (
      !s ||
      !committee.has(s.memberId) ||
      !Object.hasOwn(keyring, s.memberId)
    ) {
      return false;
    }
    if (s.round === "prepare") {
      if (!isDigestHex(s.cStar) || !isDigestHex(s.dStar)) return false;
    } else if (
      !["cfg", "c-star", "d-star"].includes(s.round) ||
      !isDigestHex(s.digest)
    ) {
      return false;
    }
    return verifyDigestHex(
      roundStatementDigest(migrationId, cfgDigest, s.memberId, s),
      s.signature,
      keyring[s.memberId],
    );
  });
}
