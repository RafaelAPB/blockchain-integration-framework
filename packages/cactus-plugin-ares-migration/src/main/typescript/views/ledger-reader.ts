/*
 * LedgerReader port and view artifacts (Definition: view; Algorithm 2 top).
 *
 * The protocol core depends only on this port; ledger-specific behavior is
 * encapsulated in connectors (paper Section: overview). The port is
 * intentionally narrow: extraction of a signed view at the cut-off height,
 * plus the public state-root commitment the source ledger publishes, against
 * which view acceptance (I3) is verified.
 *
 * Both source-side ports are asynchronous (a real ledger answers over a
 * network): extraction and the anchor's reads return promises and the run
 * awaits them. The acceptance checks below stay synchronous and pure.
 *
 * How a view proves its entries is the proof format of the configuration
 * ({@link ProofFormat}): by Merkle inclusion proofs against the state root
 * the source committed, or by the notary's signature over each entry. The
 * format decides which of the two acceptance verifies; the header
 * signature, the height, the state root the source committed and the view
 * root are checked alike under both.
 */

import {
  AresConfig,
  AresConfigError,
  ProofFormat,
  digestConfig,
  endorsedNotaryKey,
  proofFormatOf,
  validateApplicationScope,
  viewCheckOf,
} from "../protocol/ares-cfg";
import { policyForKey } from "../protocol/application-domain";
import {
  MerkleLevels,
  MerkleProof,
  MerkleTree,
  buildMerkleTree,
  merkleLeafHash,
  merkleRootOf,
  merkleValueHash,
  verifyMerkleValueHash,
} from "../cryptography/merkle";
import {
  PublicKeyring,
  isDigestHex,
  isPublicKey,
  notarizationDigest,
  verifyDigestHex,
} from "../cryptography/crypto";
import { canonicalJson, keccak256Hex } from "../cryptography/canonical";

/**
 * A notarization of one entry of a view, under the proof format
 * "notarization". The signed message is {@link notarizationDigest}: the
 * entry, the height and the state root of its view's header, the source
 * ledger, the run, and the signer's own identifier - so that the name of
 * the signer cannot be changed after the signing. The signer is the reader
 * of the designated notary member; the signature verifies under the public key the
 * run holds for that reader, not under any key the name stands for.
 */
export interface EntryNotarization {
  /** The identifier of the notary that signed, as its key pair names it. */
  readonly notaryId: string;
  readonly signature: Uint8Array;
}

/** One entry (k, v, pi_k) of a view. */
export interface ViewEntry {
  readonly key: string;
  /** Source value, or merkleValueHash(sourceValue) for a reference. */
  readonly value: string;
  /** Omitted only for legacy migrated values. */
  readonly kind?: "value" | "reference";
  /** Required for a reference, forbidden for a migrated value. */
  readonly pointer?: string;
  /**
   * Inclusion proof of (key, value) against the view's state root. Under
   * the proof format "notarization" the path is empty: the entry is proven
   * by `notarization` instead.
   */
  readonly proof: MerkleProof;
  /** The notary's signature over the entry (proof format "notarization"); absent under the other formats. */
  readonly notarization?: EntryNotarization;
}

/** An opaque source locator. The JSON tuple is unambiguous even when a
 * ledger id or local key contains delimiters. Verification never fetches it. */
function referencePointer(cfg: AresConfig, key: string): string {
  return `ares:state:${encodeURIComponent(canonicalJson([cfg.sourceLedgerId, cfg.cutoffHeight, key]))}`;
}

/** Project a scoped source cell under a validated cfg, BEFORE it enters a
 * BUNGEE State bin. Neither the reference nor its opening contains plaintext. */
export function entryForPolicy(
  cfg: AresConfig,
  key: string,
  sourceValue: string,
  proof: MerkleProof,
): ViewEntry {
  if (policyForKey(cfg, key) === "referenced") {
    return {
      kind: "reference",
      key,
      value: merkleValueHash(sourceValue),
      pointer: referencePointer(cfg, key),
      proof,
    };
  }
  return cfg.application === undefined
    ? { key, value: sourceValue, proof }
    : { kind: "value", key, value: sourceValue, proof };
}

/** The content authenticated by the signed view and c* (proof paths and
 * notarizations witness this content, and are not part of its identity). */
export function viewEntryContent(entry: ViewEntry) {
  return {
    key: entry.key,
    value: entry.value,
    ...(entry.kind === undefined ? {} : { kind: entry.kind }),
    ...(entry.pointer === undefined ? {} : { pointer: entry.pointer }),
  };
}

function viewCommitment(
  entries: readonly ViewEntry[],
  keepTree = false,
): {
  root: string;
  stateCandidate?: MerkleTree;
} {
  if (entries.every((entry) => entry.kind === undefined)) {
    if (!keepTree) {
      return { root: merkleRootOf(entries) };
    }
    const tree = buildMerkleTree(entries);
    return { root: tree.root, stateCandidate: tree };
  }
  // Distinguish the explicit-domain commitment even from a legacy source
  // whose plaintext happens to spell the canonical JSON of a reference.
  const root = merkleRootOf(
    entries.map((entry) => ({
      key: entry.key,
      value: canonicalJson(viewEntryContent(entry)),
    })),
  );
  return { root: keccak256Hex({ domain: "ares/typed-view", root }) };
}

export function viewEntriesRoot(entries: readonly ViewEntry[]): string {
  return viewCommitment(entries).root;
}

/** Unlike the content root, this also binds the witnesses. A holder may
 * relay the opening, but cannot substitute a bad proof under the signature. */
export function viewOpeningDigest(entries: readonly ViewEntry[]): string {
  return keccak256Hex({
    domain: "ares/view-opening/v1",
    entries: entries.map((entry) => ({
      ...viewEntryContent(entry),
      proof: entry.proof,
      ...(entry.notarization === undefined
        ? {}
        : {
            notarization: {
              notaryId: entry.notarization.notaryId,
              signature: Buffer.from(entry.notarization.signature).toString(
                "hex",
              ),
            },
          }),
    })),
  });
}

/** Independently of the source opening, check the endorsed policy and
 * canonical locator. Even a reader that can sign cannot redirect a key. */
export function entryMatchesPolicy(cfg: AresConfig, entry: ViewEntry): boolean {
  if (policyForKey(cfg, entry.key) === "referenced") {
    return (
      entry.kind === "reference" &&
      VALUE_HASH.test(entry.value) &&
      entry.pointer === referencePointer(cfg, entry.key)
    );
  }
  return (
    (entry.kind === "value" ||
      (entry.kind === undefined && cfg.application === undefined)) &&
    entry.pointer === undefined
  );
}

/**
 * View header hdr_i = (i, h*, S_root, Root(view_i)):
 * reader identity, cut-off height, source state root, and the Merkle root
 * committing the view's entries.
 */
export interface ViewHeader {
  /** Absent in legacy artifacts, which cannot authenticate a view of this run. */
  readonly cfgDigest?: string;
  readonly readerId: string;
  readonly height: number;
  readonly stateRoot: string;
  readonly viewRoot: string;
  readonly openingDigest?: string;
}

/** A signed view: header, the reader's signature over the header, and entries. */
export interface SignedView {
  readonly header: ViewHeader;
  readonly signature: Uint8Array;
  readonly entries: readonly ViewEntry[];
}

/** digest(hdr_i): the signed message of a view header. */
export function viewHeaderDigest(header: ViewHeader): string {
  return keccak256Hex(header);
}

/**
 * Port: a source-ledger reader r_i able to extract a signed view of the
 * state at a given height for a given scope (Algorithm 2, extractView), in
 * the proof format of the configuration: with Merkle inclusion proofs, or
 * notarized by the notary whose key pair the reader holds.
 */
export interface ILedgerReader {
  readonly readerId: string;
  readonly sourceLedgerId: string;
  /**
   * Waits for h+r, then extracts and signs the view at h. An extraction
   * round can shorten (never extend) the confirmation wait by supplying
   * its call deadline on the `performance.now()` clock.
   */
  extractView(cfg: AresConfig, deadline?: number): Promise<SignedView>;
}

/**
 * Port: the source side of a migration - the public commitment a source
 * ledger publishes for a height, and the burn-on-source step that closes a
 * committed migration.
 * Consolidation accepts a view only if its header state root is committed
 * by the source ledger (I3: "as committed on the source ledger").
 */
export interface ISourceLedgerAnchor {
  readonly ledgerId: string;
  /** State roots the source committed at `height`. */
  committedStateRootsAt(height: number): Promise<readonly string[]>;
  /** Root of the migrated namespace when the ledger publishes several
   * commitments. Unavailable when the anchor cannot select it independently. */
  canonicalStateRootAt?(height: number): Promise<string | null>;
  /**
   * Decommissioning (burn-on-source), the last step of Migration (Algorithm
   * 3): once the target has committed, the source freezes every namespace
   * of the migration scope so it refuses further writes to the migrated
   * state. Optional - a source that cannot be frozen leaves it out and the
   * run records that the source stayed live. Rejects when the source could
   * not be decommissioned.
   */
  decommission?(): Promise<SourceDecommission>;
}

/** One source namespace after decommissioning. */
export interface SourceNamespaceFreeze {
  /** The namespace (contract instance / chaincode) that was frozen. */
  readonly namespace: string;
  /** True when the source reports the namespace frozen ("MIGRATED"). */
  readonly frozen: boolean;
  /** Transaction that froze the namespace; null when none was needed. */
  readonly freezeTxId: string | null;
  /** True when a write attempted after the freeze was refused. */
  readonly furtherWriteRefused: boolean;
}

/**
 * Result of decommissioning the source at the end of a committed migration.
 * `complete` holds only when every namespace is frozen and refused the
 * post-freeze write; `failure` says why it does not.
 */
export interface SourceDecommission {
  readonly ledgerId: string;
  /** One entry per namespace of the migration scope, in deployment order. */
  readonly namespaces: readonly SourceNamespaceFreeze[];
  readonly complete: boolean;
  /** Why the source is not fully decommissioned; null when it is. */
  readonly failure: string | null;
}

/**
 * Closes the decommission record of a source from its namespace freezes:
 * `complete` once at least one namespace was addressed and every one is
 * frozen and refused the post-freeze write, `failure` naming those that are
 * not.
 */
export function sourceDecommissionOf(
  ledgerId: string,
  namespaces: readonly SourceNamespaceFreeze[],
): SourceDecommission {
  const notFrozen = namespaces.filter(
    (freeze) => !freeze.frozen || !freeze.furtherWriteRefused,
  );
  if (notFrozen.length > 0) {
    return {
      ledgerId,
      namespaces,
      complete: false,
      failure: `namespace(s) not frozen: ${notFrozen
        .map((freeze) => freeze.namespace)
        .join(", ")}`,
    };
  }
  if (namespaces.length === 0) {
    return {
      ledgerId,
      namespaces,
      complete: false,
      failure: "the source has no namespace in the migration scope",
    };
  }
  return { ledgerId, namespaces, complete: true, failure: null };
}

export type ViewRejectionReason =
  | "view-opening-mismatch"
  | "wrong-config"
  | "unknown-reader-key"
  | "invalid-signature"
  | "reader-outside-agreement"
  | "wrong-height"
  | "state-root-not-committed"
  | "view-root-mismatch"
  | "merkle-proof-failure"
  | "notarization-failure"
  | "key-outside-scope"
  | "entry-policy-mismatch"
  | "duplicate-reader-view"
  | "unequal-view"
  | "malformed-view";

export type ViewAcceptance =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason: ViewRejectionReason;
      readonly detail: string;
    };

/**
 * Intrinsic acceptance checks of Algorithm 2 (consolidation, first loop):
 *
 *  - view/header/entry/proof structure well-formed    -> malformed-view
 *  - Verify(sigma_i, hdr_i)                           -> invalid-signature
 *  - hdr_i.h != h*                                    -> wrong-height
 *  - hdr_i.S_root not committed by the source         -> state-root-not-committed
 *  - Root(view_i) does not recompute                  -> view-root-mismatch
 *  - VerifProofs(view_i, hdr_i.S_root) fails           -> merkle-proof-failure
 *  - entry key outside cfg.scope                      -> key-outside-scope
 *
 * The proof format of the configuration decides how the entries are proven
 * under that committed root (I3, height and root binding, holds
 * for every proof format):
 *
 *  - merkle: every entry proves its inclusion under the header's state root;
 *  - notarization: every entry carries the notary's signature over itself,
 *    under the height and the state root of the header, on the source
 *    ledger, in this run. An entry whose notarization is missing, does not
 *    verify under the notary's public key, or was signed for another entry,
 *    height, root, ledger or run   -> notarization-failure
 *
 * Every other check is the same under both formats: the notary vouches for
 * the values, not for which root the ledger committed.
 *
 * A second, different header of the same reader is the run's log's to
 * refuse (it keeps the first, and the second is evidence of equivocation):
 * acceptance judges one view on its own content.
 *
 * Fail-closed: the view is attacker-controlled input, so every structural
 * defect (missing fields, wrong types, non-hex roots, proof nodes that are
 * not an object naming a 32-byte sibling and its side, proof paths longer
 * than any tree of the protocol) yields a typed "malformed-view" rejection
 * instead of an exception or a long computation.
 */
/**
 * Authentication of a submitted view: its structure is well formed, and the
 * key the keyring holds for the reader it names signs its header. These are
 * the first three checks of acceptance on their own - all that the run's
 * log needs to accept a publication in a member's name.
 */
export function authenticateSignedView(
  view: SignedView,
  keyring: PublicKeyring,
): ViewAcceptance {
  const structure = validateSignedViewStructure(view);
  if (!structure.ok) {
    return {
      accepted: false,
      reason: "malformed-view",
      detail: structure.detail,
    };
  }
  const publicKey = keyring[view.header.readerId];
  if (publicKey === undefined) {
    return {
      accepted: false,
      reason: "unknown-reader-key",
      detail: `no public key for reader ${view.header.readerId}`,
    };
  }
  if (
    !verifyDigestHex(viewHeaderDigest(view.header), view.signature, publicKey)
  ) {
    return {
      accepted: false,
      reason: "invalid-signature",
      detail: `header signature by ${view.header.readerId} does not verify`,
    };
  }
  return { accepted: true };
}

/**
 * Whether the entries of a view can be verified in `proofFormat` with the
 * key given: the notarization format verifies them under the notary's
 * public key. A verification without a usable one is misconfigured, and is
 * refused here, typed: a key the verifier lacks must never reject a view,
 * and never blame the member that signed it for a notarization nobody
 * could check. The run refuses such a configuration in its own preflight,
 * with its own error; the judge refuses through here, before any view is
 * judged.
 */
export function assertProofVerifiable(
  proofFormat: ProofFormat,
  notaryPublicKey: Uint8Array | undefined,
): void {
  if (proofFormat === "notarization" && !isPublicKey(notaryPublicKey)) {
    throw new AresConfigError(
      "the proof format notarization verifies the entries of a view under the public key of the notary, and no usable one was given (the 33 or 65 bytes of a secp256k1 public key)",
    );
  }
}

/**
 * Acceptance of a signed view (Algorithm 2, and the proof format of
 * `cfg`, see the list of checks above). An optional `notaryPublicKey`
 * must agree with the endorsed notary; it cannot designate one.
 * Throws the typed {@link AresConfigError} when the format of `cfg` cannot
 * be verified here at all (see {@link assertProofVerifiable}).
 *
 * Under the Merkle format a view is proven in one of two ways, which accept
 * and refuse alike. A view that commits the whole state - its view root is
 * the state root the source committed, and no key appears twice in it - is
 * proven against the tree rebuilt over its entries, which is then the state
 * tree itself: every proof is compared with the levels of that tree
 * ({@link stateTreeOf}, {@link proofAgreesWithTree}). Any other view is
 * proven by walking every proof to the state root, a digest a level: a
 * verifier that holds no tree to compare with has no other way.
 */
/** Timed result of `verifyView`, splitting mandatory vs tunable (`"equal"`) checks (Part B, item 6). */
export interface VerifyViewTimedResult {
  readonly acceptance: ViewAcceptance;
  readonly mandatoryMs: number;
  readonly furtherCheckMs: number;
}

/**
 * Protocol 2 step 2.7 (`verifyView`): verifies a signed view against `cfg` and
 * the source ledger commitment (mandatory checks plus optional `viewCheck`).
 */
export function verifyView(
  view: SignedView,
  cfg: AresConfig,
  sourceCommitment: ISourceLedgerCommitmentView,
  keyring: PublicKeyring,
  notaryPublicKey?: Uint8Array,
  ownViewRoot?: string,
): ViewAcceptance {
  return verifyViewTimed(
    view,
    cfg,
    sourceCommitment,
    keyring,
    notaryPublicKey,
    ownViewRoot,
  ).acceptance;
}

/**
 * Timed variant of {@link verifyView}: measures the mandatory check and any
 * tunable check (`viewCheck === "equal"`) separately.
 */
export function verifyViewTimed(
  view: SignedView,
  cfg: AresConfig,
  sourceCommitment: ISourceLedgerCommitmentView,
  keyring: PublicKeyring,
  notaryPublicKey?: Uint8Array,
  ownViewRoot?: string,
): VerifyViewTimedResult {
  const t0 = performance.now();
  const doneMandatory = (
    acceptance: ViewAcceptance,
  ): VerifyViewTimedResult => ({
    acceptance,
    mandatoryMs: performance.now() - t0,
    furtherCheckMs: 0,
  });
  const proofFormat = proofFormatOf(cfg);
  const viewCheck = viewCheckOf(cfg);
  notaryPublicKey = endorsedNotaryKey(cfg, notaryPublicKey);
  assertProofVerifiable(proofFormat, notaryPublicKey);
  validateApplicationScope(cfg);
  const authentication = authenticateSignedView(view, keyring);
  if (!authentication.accepted) {
    return doneMandatory(authentication);
  }
  if (view.header.cfgDigest !== digestConfig(cfg)) {
    return doneMandatory({
      accepted: false,
      reason: "wrong-config",
      detail: "view header does not bind the agreed configuration",
    });
  }
  if (view.header.openingDigest !== undefined) {
    let matches = false;
    try {
      matches = viewOpeningDigest(view.entries) === view.header.openingDigest;
    } catch {
      // Witness bytes without a canonical encoding are not an opening.
    }
    if (!matches) {
      return doneMandatory({
        accepted: false,
        reason: "view-opening-mismatch",
        detail: "entries and proofs do not open the signed opening digest",
      });
    }
  }
  if (view.header.height !== cfg.cutoffHeight) {
    return doneMandatory({
      accepted: false,
      reason: "wrong-height",
      detail: `header height ${view.header.height} != cutoff ${cfg.cutoffHeight}`,
    });
  }
  // Reject duplicate keys within a single view before root/proof verification.
  const seenKeys = new Set<string>();
  for (const entry of view.entries) {
    if (seenKeys.has(entry.key)) {
      return doneMandatory({
        accepted: false,
        reason: "malformed-view",
        detail: `duplicate key ${entry.key} in view`,
      });
    }
    seenKeys.add(entry.key);
  }
  // The state root is the source's commitment under either format: the
  // notary vouches for the values, not for which root the ledger committed.
  // The same root can occur on different ledgers or at different heights.
  // An application locator must open against its own source coordinates.
  if (
    (cfg.application !== undefined &&
      (sourceCommitment.ledgerId !== cfg.sourceLedgerId ||
        sourceCommitment.height !== cfg.cutoffHeight)) ||
    !sourceCommitment.committedStateRoots.includes(view.header.stateRoot)
  ) {
    return doneMandatory({
      accepted: false,
      reason: "state-root-not-committed",
      detail: `state root ${view.header.stateRoot} is not committed by ${sourceCommitment.ledgerId} at height ${sourceCommitment.height}`,
    });
  }
  const rebuilt = viewCommitment(view.entries, proofFormat === "merkle");
  if (rebuilt.root !== view.header.viewRoot) {
    return doneMandatory({
      accepted: false,
      reason: "view-root-mismatch",
      detail: `entries do not recompute the header view root`,
    });
  }
  // Scope membership is checked once per entry: a set makes it a constant
  // time lookup instead of a scan of cfg.scope per entry.
  const scope = new Set(cfg.scope);
  // The proofs of the entries have a tree to be compared with only under
  // the Merkle format, and only for a view of the whole state.
  const stateTree =
    proofFormat === "merkle" && rebuilt.stateCandidate
      ? stateTreeOf(view, rebuilt.stateCandidate)
      : undefined;
  for (const entry of view.entries) {
    if (proofFormat === "merkle") {
      const proven =
        stateTree === undefined
          ? verifyEntryOpening(entry, view.header.stateRoot)
          : proofAgreesWithTree(entry, stateTree);
      if (!proven) {
        return doneMandatory({
          accepted: false,
          reason: "merkle-proof-failure",
          detail: `entry ${entry.key} fails inclusion proof against header state root`,
        });
      }
    } else {
      // assertProofVerifiable refused a run without a usable notary key
      // already: the test for one here only narrows the key to its bytes.
      if (
        notaryPublicKey === undefined ||
        !isNotarized(
          entry,
          view.header,
          sourceCommitment.ledgerId,
          cfg,
          notaryPublicKey,
        )
      ) {
        return doneMandatory({
          accepted: false,
          reason: "notarization-failure",
          detail: `entry ${entry.key} carries no notarization of the notary over itself, under the height and the state root of the header (${view.header.height}, ${view.header.stateRoot}) on ${sourceCommitment.ledgerId}`,
        });
      }
    }
    if (!scope.has(entry.key)) {
      return doneMandatory({
        accepted: false,
        reason: "key-outside-scope",
        detail: `entry key ${entry.key} is outside the migration scope`,
      });
    }
    if (!entryMatchesPolicy(cfg, entry)) {
      return doneMandatory({
        accepted: false,
        reason: "entry-policy-mismatch",
        detail: `entry ${entry.key} has the wrong kind or pointer for its domain`,
      });
    }
  }
  const t1 = performance.now();
  const mandatoryMs = t1 - t0;
  // Optional tunable check (Protocol 2 step 2.7): rejects without blame.
  if (viewCheck === "equal") {
    const equal =
      ownViewRoot !== undefined
        ? view.header.viewRoot === ownViewRoot
        : view.entries.length === cfg.scope.length;
    const furtherCheckMs = performance.now() - t1;
    if (!equal) {
      return {
        acceptance: {
          accepted: false,
          reason: "unequal-view",
          detail:
            ownViewRoot !== undefined
              ? `view root ${view.header.viewRoot} != own view root ${ownViewRoot}`
              : `view covers ${view.entries.length} of ${cfg.scope.length} scope keys under viewCheck="equal"`,
        },
        mandatoryMs,
        furtherCheckMs,
      };
    }
    return {
      acceptance: { accepted: true },
      mandatoryMs,
      furtherCheckMs,
    };
  }
  return {
    acceptance: { accepted: true },
    mandatoryMs,
    furtherCheckMs: 0,
  };
}

/** @deprecated Compatibility alias for {@link verifyView}. */
export const acceptSignedView = verifyView;

/**
 * Whether the entry carries the notary's signature over exactly what it
 * claims: its key and value, under the height and the state root of its
 * view's header, on the source ledger, in the run of `cfg`. Fail-closed:
 * a missing notarization, or one that verifies under nothing, is no
 * notarization.
 */
function isNotarized(
  entry: ViewEntry,
  header: ViewHeader,
  ledgerId: string,
  cfg: AresConfig,
  notaryPublicKey: Uint8Array,
): boolean {
  const notarization = entry.notarization;
  if (
    notarization === undefined ||
    notarization.notaryId !== cfg.notary?.memberId
  ) {
    return false;
  }
  return verifyDigestHex(
    notarizationDigest({
      cfgDigest: digestConfig(cfg),
      ledgerId,
      height: header.height,
      stateRoot: header.stateRoot,
      notaryId: notarization.notaryId,
      ...viewEntryContent(entry),
    }),
    notarization.signature,
    notaryPublicKey,
  );
}

/**
 * The most levels an inclusion proof may name. No tree of the protocol
 * comes near it, and a longer path is refused before a single hash of it
 * is computed.
 */
export const MAX_PROOF_PATH_LENGTH = 64;

const SIBLING_HASH = /^[0-9a-fA-F]{64}$/;
const VALUE_HASH = /^[0-9a-f]{64}$/;

export {
  AresExtractionError,
  assertCutOffConfirmed,
} from "./confirmation-wait";

/**
 * The subset of the source commitment that acceptance checks need. The
 * ledger is also the one a notarization is bound to.
 */
export interface ISourceLedgerCommitmentView {
  readonly ledgerId: string;
  readonly height: number;
  readonly committedStateRoots: readonly string[];
}

/** Result of the structural pre-check of a submitted view. */
export type ViewStructureCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly detail: string };

function isUint8ArrayValue(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

/**
 * Structural validation of an untrusted signed view: prevents CRASHES by
 * guaranteeing the shapes assumed by the cryptographic checks (digestable
 * header, 64-byte signature, iterable entries/proof paths, string keys and
 * values, and a notarization, where one is present, that names its notary
 * and carries a 64-byte signature). It deliberately does NOT pre-judge
 * value-level properties (hex digests, proof/key binding): those belong to
 * the semantic checks, which produce the finer-grained rejection reasons
 * (invalid-signature, state-root-not-committed, view-root-mismatch,
 * merkle-proof-failure, notarization-failure, ...).
 * Exported for reuse by the judge's evidence screening.
 * Whether a view must carry notarizations is not judged here - that is the
 * configuration's proof format - only that one it carries can be verified.
 */
export function validateSignedViewStructure(
  view: SignedView,
): ViewStructureCheck {
  if (view === null || typeof view !== "object") {
    return { ok: false, detail: "view is not an object" };
  }
  const header = (view as SignedView).header;
  if (header === null || typeof header !== "object") {
    return { ok: false, detail: "view.header is missing" };
  }
  if (typeof header.readerId !== "string" || header.readerId.length === 0) {
    return {
      ok: false,
      detail: "view.header.readerId must be a non-empty string",
    };
  }
  if (
    typeof header.height !== "number" ||
    !Number.isInteger(header.height) ||
    header.height < 0
  ) {
    return {
      ok: false,
      detail: "view.header.height must be a non-negative integer",
    };
  }
  if (
    typeof header.stateRoot !== "string" ||
    typeof header.viewRoot !== "string"
  ) {
    return {
      ok: false,
      detail: "view.header.stateRoot and viewRoot must be strings",
    };
  }
  if (
    header.openingDigest !== undefined &&
    !isDigestHex(header.openingDigest)
  ) {
    return { ok: false, detail: "view.header.openingDigest must be a digest" };
  }
  if (!isUint8ArrayValue(view.signature) || view.signature.length !== 64) {
    return { ok: false, detail: "view.signature must be a 64-byte signature" };
  }
  // The header digest must be computable: a hostile header carrying extra
  // non-JSON fields (bigint, cycles, non-finite numbers) is malformed too.
  try {
    viewHeaderDigest(header);
  } catch (error) {
    return {
      ok: false,
      detail: `view.header is not canonically digestible: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (!Array.isArray(view.entries)) {
    return { ok: false, detail: "view.entries must be an array" };
  }
  for (const entry of view.entries) {
    const shape = openingStructure(entry);
    if (!shape.ok) {
      return shape;
    }
    const notarization = entry.notarization;
    if (notarization !== undefined) {
      if (notarization === null || typeof notarization !== "object") {
        return {
          ok: false,
          detail: `notarization for ${entry.key} is not an object`,
        };
      }
      if (
        typeof notarization.notaryId !== "string" ||
        notarization.notaryId.length === 0
      ) {
        return {
          ok: false,
          detail: `notarization for ${entry.key} names no notary`,
        };
      }
      if (
        !isUint8ArrayValue(notarization.signature) ||
        notarization.signature.length !== 64
      ) {
        return {
          ok: false,
          detail: `notarization for ${entry.key} must carry a 64-byte signature`,
        };
      }
    }
  }
  return { ok: true };
}

function openingStructure(entry: ViewEntry): ViewStructureCheck {
  if (entry === null || typeof entry !== "object") {
    return { ok: false, detail: "view entry is not an object" };
  }
  if (typeof entry.key !== "string" || entry.key.length === 0) {
    return { ok: false, detail: "view entry key must be a non-empty string" };
  }
  if (typeof entry.value !== "string") {
    return {
      ok: false,
      detail: `view entry value for ${entry.key} must be a string`,
    };
  }
  if (
    (entry.kind !== undefined &&
      entry.kind !== "value" &&
      entry.kind !== "reference") ||
    (entry.kind === "reference"
      ? !VALUE_HASH.test(entry.value) ||
        typeof entry.pointer !== "string" ||
        !entry.pointer.length
      : entry.pointer !== undefined)
  ) {
    return {
      ok: false,
      detail: `invalid entry kind, commitment or pointer for ${entry.key}`,
    };
  }
  const proof = entry.proof;
  if (proof === null || typeof proof !== "object") {
    return {
      ok: false,
      detail: `inclusion proof for ${entry.key} is missing`,
    };
  }
  if (!Array.isArray(proof.path)) {
    return {
      ok: false,
      detail: `inclusion proof path for ${entry.key} must be an array`,
    };
  }
  // Read before anything walks the path: a hostile view must not buy
  // seconds of hashing.
  if (proof.path.length > MAX_PROOF_PATH_LENGTH) {
    return {
      ok: false,
      detail: `inclusion proof path for ${entry.key} names ${proof.path.length} levels, at most ${MAX_PROOF_PATH_LENGTH}`,
    };
  }
  for (const node of proof.path) {
    if (node === null || typeof node !== "object") {
      return {
        ok: false,
        detail: `inclusion proof node for ${entry.key} is not an object`,
      };
    }
    if (
      typeof node.siblingHash !== "string" ||
      !SIBLING_HASH.test(node.siblingHash)
    ) {
      return {
        ok: false,
        detail: `inclusion proof node for ${entry.key} names no 32-byte sibling hash`,
      };
    }
    if (typeof node.siblingOnLeft !== "boolean") {
      return {
        ok: false,
        detail: `inclusion proof node for ${entry.key} does not say on which side its sibling lies`,
      };
    }
  }
  return { ok: true };
}

/** Verify a source opening, not the authority of a pointer: the latter is
 * checked against cfg and authenticated in the signed view. Never trust a
 * proof's leafHash in place of recomputing it from the supplied entry. */
export function verifyEntryOpening(
  entry: ViewEntry,
  stateRoot: string,
): boolean {
  return (
    openingStructure(entry).ok &&
    verifyMerkleValueHash(
      entry.key,
      entry.kind === "reference" ? entry.value : merkleValueHash(entry.value),
      entry.proof,
      stateRoot,
    )
  );
}

/** A state tree to compare the proofs of a view with. */
interface StateTree {
  readonly levels: MerkleLevels;
  /** The position of the leaf of each key of the view, by key. */
  readonly leafOf: Readonly<Record<string, number>>;
}

/**
 * The state tree of a view that commits the whole state, for its proofs to
 * be compared with instead of walked: the levels of the tree rebuilt over
 * the entries of the view, and where the leaf of every key stands on the
 * leaf level. Such a view carries the state root for view root, so the tree
 * rebuilt over its entries - whose root is that root - is the tree the
 * source committed.
 *
 * No tree for any other view. One whose view root is not the state root is
 * a view of a scope smaller than the state. One where a key appears twice
 * has two leaves for one key, and a position names one of them: the proof
 * of either entry is walked from the entry it claims.
 */
function stateTreeOf(
  view: SignedView,
  rebuilt: MerkleTree,
): StateTree | undefined {
  if (view.header.viewRoot !== view.header.stateRoot) {
    return undefined;
  }
  // Without a prototype: a key named like a member of Object.prototype
  // (a plain "__proto__" in particular) has a leaf like any other.
  const leafOf: Record<string, number> = Object.create(null);
  for (const [index, key] of rebuilt.keys.entries()) {
    if (leafOf[key] !== undefined) {
      return undefined;
    }
    leafOf[key] = index;
  }
  return { levels: rebuilt.levels, leafOf };
}

/**
 * Whether the proof of an entry agrees with the levels of the state tree,
 * which is to say whether a walk of it from the leaf of the entry reaches
 * the root of that tree: it is bound to the key and the value of the entry
 * (the leaf hash is recomputed, as a proof cannot be transplanted between
 * entries), its path is as long as the levels below the root, and on every
 * level it names the node beside the position of the leaf, on the side that
 * node lies on. From its own leaf a path climbs through these nodes and
 * through no others, so what the walk accepts this accepts.
 *
 * The side is free where a node is paired with itself, the last of an odd
 * level: its sibling is the node itself, and the parent hashes that pair
 * alike whichever side is named, so the walk accepts the proof with either.
 */
function proofAgreesWithTree(entry: ViewEntry, stateTree: StateTree): boolean {
  const { proof } = entry;
  const leafHash = merkleLeafHash(entry.key, merkleValueHash(entry.value));
  if (proof.key !== entry.key || proof.leafHash !== leafHash) {
    return false;
  }
  const { levels, leafOf } = stateTree;
  if (proof.path.length !== levels.length - 1) {
    return false;
  }
  let index = leafOf[entry.key];
  for (let depth = 0; depth < proof.path.length; depth++) {
    const level = levels[depth];
    const beside =
      index % 2 === 0 ? Math.min(index + 1, level.length - 1) : index - 1;
    const node = proof.path[depth];
    if (node.siblingHash !== level[beside]) {
      return false;
    }
    if (
      node.siblingOnLeft !== beside < index &&
      level[beside] !== level[index]
    ) {
      return false;
    }
    index = Math.floor(index / 2);
  }
  return true;
}

/** Creates the commitment view handed to acceptance checks. */
export async function sourceCommitmentView(
  anchor: ISourceLedgerAnchor,
  height: number,
): Promise<ISourceLedgerCommitmentView> {
  return {
    ledgerId: anchor.ledgerId,
    height,
    committedStateRoots: await anchor.committedStateRootsAt(height),
  };
}

/**
 * Canonical processing order of views during consolidation: by readerId,
 * then by header digest. Deterministic, so every correct member (and the
 * judge) processes submissions in the same order (I4).
 */
export function canonicalViewOrder(
  views: readonly SignedView[],
): readonly SignedView[] {
  return [...views].sort((a, b) => {
    if (a.header.readerId !== b.header.readerId) {
      return a.header.readerId < b.header.readerId ? -1 : 1;
    }
    const digestA = viewHeaderDigest(a.header);
    const digestB = viewHeaderDigest(b.header);
    return digestA < digestB ? -1 : digestA > digestB ? 1 : 0;
  });
}
