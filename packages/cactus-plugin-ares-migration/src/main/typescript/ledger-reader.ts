/*
 * LedgerReader port and view artifacts (Definition: view; Algorithm 2 top).
 *
 * The protocol core depends only on this port; ledger-specific behavior is
 * encapsulated in connectors (paper Section: overview). The port is
 * intentionally narrow: extraction of a signed view at the cut-off height,
 * plus the public state-root commitment the source ledger publishes, against
 * which view acceptance (Invariant 2) is verified.
 *
 * Both source-side ports are asynchronous (a real ledger answers over a
 * network): extraction and the anchor's reads return promises and the run
 * awaits them. The acceptance checks below stay synchronous and pure.
 */

import { AresConfig } from "./ares-cfg";
import { MerkleProof, buildMerkleTree, verifyMerkleInclusion } from "./merkle";
import { PublicKeyring, verifyDigestHex } from "./crypto";
import { keccak256Hex } from "./canonical";

/** One entry (k, v, pi_k) of a view. */
export interface ViewEntry {
  readonly key: string;
  readonly value: string;
  /** Inclusion proof of (key, value) against the view's state root. */
  readonly proof: MerkleProof;
}

/**
 * View header hdr_i = (i, h*, S_root, Root(view_i)):
 * reader identity, cut-off height, source state root, and the Merkle root
 * committing the view's entries.
 */
export interface ViewHeader {
  readonly readerId: string;
  readonly height: number;
  readonly stateRoot: string;
  readonly viewRoot: string;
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
 * state at a given height for a given scope (Algorithm 2, extractView).
 */
export interface ILedgerReader {
  readonly readerId: string;
  readonly sourceLedgerId: string;
  /** Extracts and signs the view of `cfg.scope` at cfg.cutoffHeight. */
  extractView(cfg: AresConfig): Promise<SignedView>;
}

/**
 * Port: the source side of a migration - the public commitment a source
 * ledger publishes for a height, and the burn-on-source step that closes a
 * committed migration.
 * Consolidation accepts a view only if its header state root is committed
 * by the source ledger (Invariant 2: "as committed on the source ledger").
 */
export interface ISourceLedgerAnchor {
  readonly ledgerId: string;
  /** State roots the source committed at `height`. */
  committedStateRootsAt(height: number): Promise<readonly string[]>;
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
  | "unknown-reader-key"
  | "invalid-signature"
  | "reader-outside-agreement"
  | "wrong-height"
  | "state-root-not-committed"
  | "view-root-mismatch"
  | "merkle-proof-failure"
  | "key-outside-scope"
  | "duplicate-reader-view"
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

export function acceptSignedView(
  view: SignedView,
  cfg: AresConfig,
  sourceCommitment: ISourceLedgerCommitmentView,
  keyring: PublicKeyring,
): ViewAcceptance {
  const authentication = authenticateSignedView(view, keyring);
  if (!authentication.accepted) {
    return authentication;
  }
  if (view.header.height !== cfg.cutoffHeight) {
    return {
      accepted: false,
      reason: "wrong-height",
      detail: `header height ${view.header.height} != cutoff ${cfg.cutoffHeight}`,
    };
  }
  if (!sourceCommitment.committedStateRoots.includes(view.header.stateRoot)) {
    return {
      accepted: false,
      reason: "state-root-not-committed",
      detail: `state root ${view.header.stateRoot} is not committed by ${sourceCommitment.ledgerId} at height ${sourceCommitment.height}`,
    };
  }
  const recomputedViewRoot = buildMerkleTree(
    view.entries.map((entry) => ({ key: entry.key, value: entry.value })),
  ).root;
  if (recomputedViewRoot !== view.header.viewRoot) {
    return {
      accepted: false,
      reason: "view-root-mismatch",
      detail: `entries do not recompute the header view root`,
    };
  }
  // Scope membership is checked once per entry: a set makes it a constant
  // time lookup instead of a scan of cfg.scope per entry.
  const scope = new Set(cfg.scope);
  for (const entry of view.entries) {
    const proofOk = verifyInclusionAgainst(entry, view.header.stateRoot);
    if (!proofOk) {
      return {
        accepted: false,
        reason: "merkle-proof-failure",
        detail: `entry ${entry.key} fails inclusion proof against header state root`,
      };
    }
    if (!scope.has(entry.key)) {
      return {
        accepted: false,
        reason: "key-outside-scope",
        detail: `entry key ${entry.key} is outside the migration scope`,
      };
    }
  }
  return { accepted: true };
}

/**
 * The most levels an inclusion proof may name. No tree of the protocol
 * comes near it, and a longer path is refused before a single hash of it
 * is computed.
 */
export const MAX_PROOF_PATH_LENGTH = 64;

const SIBLING_HASH = /^[0-9a-fA-F]{64}$/;

/** Typed failure of an extraction attempted before its cut-off height is confirmed deep enough. */
export class AresExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresExtractionError";
  }
}

/**
 * Whether a reader may extract at the cut-off height: only once the source
 * lies `confirmationBufferDepth` blocks past it (a source with
 * probabilistic finality may still replace a recent height). Throws the
 * typed {@link AresExtractionError} otherwise; a reader never signs a view
 * of a height that is not confirmed.
 */
export function assertCutOffConfirmed(
  cfg: AresConfig,
  currentHeight: number,
): void {
  const blocksAbove = currentHeight - cfg.cutoffHeight;
  if (blocksAbove < cfg.confirmationBufferDepth) {
    throw new AresExtractionError(
      `the cut-off height ${cfg.cutoffHeight} has ${blocksAbove} block(s) above it, the configuration asks for a confirmation buffer of ${cfg.confirmationBufferDepth}`,
    );
  }
}

/** The subset of the source commitment that acceptance checks need. */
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
 * values). It deliberately does NOT pre-judge value-level properties (hex
 * digests, proof/key binding): those belong to the semantic checks, which
 * produce the finer-grained rejection reasons (invalid-signature,
 * state-root-not-committed, view-root-mismatch, merkle-proof-failure, ...).
 * Exported for reuse by the judge's evidence screening.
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
  }
  return { ok: true };
}

function verifyInclusionAgainst(entry: ViewEntry, stateRoot: string): boolean {
  return verifyMerkleInclusion(entry.key, entry.value, entry.proof, stateRoot);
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
 * judge) processes submissions in the same order (Invariant 3).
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
