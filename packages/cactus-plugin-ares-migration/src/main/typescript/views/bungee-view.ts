import {
  Snapshot,
  State,
} from "@hyperledger-cacti/cactus-plugin-bungee-hermes/view-model";
import {
  AresConfig,
  digestConfig,
  endorsedNotaryKey,
  proofFormatOf,
  validateAresConfig,
} from "../protocol/ares-cfg";
import {
  MemberKeyPair,
  notarizationDigest,
  signDigestHex,
  verifyDigestHex,
} from "../cryptography/crypto";
import {
  AresExtractionError,
  MAX_PROOF_PATH_LENGTH,
  SignedView,
  ViewEntry,
  assertProofVerifiable,
  entryMatchesPolicy,
  verifyEntryOpening,
  viewEntriesRoot,
  viewEntryContent,
  viewOpeningDigest,
  viewHeaderDigest,
} from "./ledger-reader";

/** BUNGEE timestamps are not block heights. The reader supplies the source
 * commitment and the height at which it actually obtained the snapshot. */
export interface IBungeeHeightSnapshot {
  readonly snapshot: Snapshot;
  readonly sourceLedgerId: string;
  readonly height: number;
  readonly stateRoot: string;
  readonly openingFor: (key: string) => Omit<ViewEntry, "key" | "value">;
}

/** Project the participant's BUNGEE state bins without mutating its history.
 * A BUNGEE view proof is not an inclusion proof against the source at h. */
export function signBungeeSnapshot(
  cfg: AresConfig,
  source: IBungeeHeightSnapshot,
  signer: MemberKeyPair,
  notaryPublicKey?: Uint8Array,
): SignedView {
  validateAresConfig(cfg);
  const { snapshot, sourceLedgerId, height, stateRoot } = source;
  const readerId = snapshot.getParticipant();
  if (
    readerId !== signer.memberId ||
    sourceLedgerId !== cfg.sourceLedgerId ||
    height !== cfg.cutoffHeight
  ) {
    throw new AresExtractionError(
      "BUNGEE snapshot participant, source or cut-off differs",
    );
  }
  const scope = new Set(cfg.scope);
  const format = proofFormatOf(cfg);
  notaryPublicKey = endorsedNotaryKey(cfg, notaryPublicKey);
  assertProofVerifiable(format, notaryPublicKey);
  const cfgDigest = digestConfig(cfg);
  const seen = new Set<string>();
  const entries: ViewEntry[] = [];
  for (const state of snapshot.getStateBins()) {
    const key = state.getId();
    if (!scope.has(key)) {
      continue;
    }
    const value = state.getValue();
    if (typeof value !== "string" || seen.has(key)) {
      throw new AresExtractionError(
        `missing or ambiguous BUNGEE state: ${key}`,
      );
    }
    seen.add(key);
    const { proof, kind, pointer, notarization } = source.openingFor(key);
    if (
      !proof ||
      !Array.isArray(proof.path) ||
      proof.path.length > MAX_PROOF_PATH_LENGTH
    ) {
      throw new AresExtractionError(`invalid cut-off proof path: ${key}`);
    }
    const entry: ViewEntry = {
      key,
      value,
      proof: {
        key: proof.key,
        leafHash: proof.leafHash,
        path: proof.path.map(({ siblingHash, siblingOnLeft }) => ({
          siblingHash,
          siblingOnLeft,
        })),
      },
      ...(kind === undefined ? {} : { kind }),
      ...(pointer === undefined ? {} : { pointer }),
      ...(notarization === undefined
        ? {}
        : {
            notarization: {
              notaryId: notarization.notaryId,
              signature: Uint8Array.from(notarization.signature),
            },
          }),
    };
    if (!entryMatchesPolicy(cfg, entry)) {
      throw new AresExtractionError(
        `BUNGEE state violates domain policy: ${key}`,
      );
    }
    const attestation = entry.notarization;
    const proven =
      format === "merkle"
        ? verifyEntryOpening(entry, stateRoot)
        : attestation !== undefined &&
          attestation.notaryId === cfg.notary?.memberId &&
          notaryPublicKey !== undefined &&
          verifyDigestHex(
            notarizationDigest({
              cfgDigest,
              ledgerId: sourceLedgerId,
              height,
              stateRoot,
              notaryId: attestation.notaryId,
              ...viewEntryContent(entry),
            }),
            attestation.signature,
            notaryPublicKey,
          );
    if (!proven) {
      throw new AresExtractionError(
        `BUNGEE state has no valid cut-off proof: ${key}`,
      );
    }
    entries.push(entry);
  }
  const header = {
    readerId,
    height,
    stateRoot,
    viewRoot: viewEntriesRoot(entries),
    openingDigest: viewOpeningDigest(entries),
    cfgDigest,
  };
  return {
    header,
    entries,
    signature: signDigestHex(viewHeaderDigest(header), signer.privateKey),
  };
}

/** Native KV readers have a value at h, not its transaction history. */
export function signLedgerSnapshot(
  cfg: AresConfig,
  readerId: string,
  sourceLedgerId: string,
  height: number,
  stateRoot: string,
  states: readonly ViewEntry[],
  signer: MemberKeyPair,
  notaryPublicKey?: Uint8Array,
): SignedView {
  const openings = new Map(states.map((entry) => [entry.key, entry]));
  const snapshot = new Snapshot(
    cfg.migrationId,
    readerId,
    states.map(({ key, value }) => new State(key, [value], [])),
  );
  return signBungeeSnapshot(
    cfg,
    {
      snapshot,
      height,
      stateRoot,
      sourceLedgerId,
      openingFor(key) {
        const opening = openings.get(key);
        if (!opening) {
          throw new AresExtractionError(`missing opening for ${key}`);
        }
        return opening;
      },
    },
    signer,
    notaryPublicKey,
  );
}
