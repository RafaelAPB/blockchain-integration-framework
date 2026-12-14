import {
  AresConfig,
  configuredGranularityOf,
  digestConfig,
} from "../protocol/ares-cfg";
import { policyForKey } from "../protocol/application-domain";
import { copyArtifact } from "./artifact-copy";
import { isDigestHex } from "../cryptography/crypto";
import { EscrowCommitRecord } from "../migration/escrow-rules";
import {
  digestOfEscrowLabel,
  IControllerActions,
} from "../migration/target-ledger";
import { planDepth } from "../migration/plan-digest";
import {
  SignedView,
  ViewEntry,
  verifyEntryOpening,
} from "../views/ledger-reader";
import { deliveredValueOf, targetKeyOf } from "../migration/plan";

export interface ISourceProof {
  readonly ledgerId: string;
  readonly height: number;
  readonly stateRoot: string;
  readonly entry: ViewEntry;
}

/** Supplied by the verifier, NOT deserialized from the bundle. Read the
 * authoritative source root at cutoff and the target at the commit (including
 * the deployment's run binding). A partial target read cannot prove absence. */
export interface IJudgeLedgerReads {
  readonly source: {
    readonly ledgerId: string;
    readonly height: number;
    readonly stateRoot: string;
  };
  readonly target: {
    readonly ledgerId: string;
    readonly cfgDigest: string;
    /** Independently identified deployment for a standalone post-commit read. */
    readonly migratorAddress?: string;
    /** Actual accepted controller keys, never a member-ID projection. */
    readonly rawCommit?: EscrowCommitRecord | null;
    readonly commit: EscrowCommitRecord | null;
    readonly state: Readonly<Record<string, string>>;
    readonly complete: boolean;
  };
}

type Pair = Pick<EscrowCommitRecord, "cStar" | "dStar">;
type BoundPair = Pair & { readonly members: readonly string[] };
type BoundCommit = BoundPair & { readonly receipt: EscrowCommitRecord };

export interface IBoundControllerActions {
  readonly prepares: readonly (BoundPair & {
    readonly leafCount: number;
    readonly depth: number;
  })[];
  readonly approvals: BoundPair | null;
  readonly commit: BoundCommit | null;
}

function samePair(a: Pair, b: Pair): boolean {
  return a.cStar === b.cStar && a.dStar === b.dStar;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function validReceipt(
  r: EscrowCommitRecord | null | undefined,
): r is EscrowCommitRecord {
  return (
    !!r &&
    !!digestOfEscrowLabel(r.cStar) &&
    !!digestOfEscrowLabel(r.dStar) &&
    Number.isSafeInteger(r.transactionCount) &&
    r.transactionCount > 0 &&
    Array.isArray(r.approvers) &&
    r.approvers.every((key) => typeof key === "string")
  );
}

function sameDelivery(a: EscrowCommitRecord, b: EscrowCommitRecord): boolean {
  return samePair(a, b) && a.transactionCount === b.transactionCount;
}

function bindControllers(
  cfg: AresConfig,
): (pair: Pair, keys: readonly string[]) => BoundPair | undefined {
  const bindings = new Map(
    cfg.targetKeyBindings?.map((b) => [b.targetKey, b.memberId]),
  );
  return (pair, keys) => {
    if (
      !digestOfEscrowLabel(pair.cStar) ||
      !digestOfEscrowLabel(pair.dStar) ||
      !Array.isArray(keys) ||
      new Set(keys).size !== keys.length
    )
      return undefined;
    const members: string[] = [];
    for (const key of keys) {
      const id = bindings.get(key);
      if (id === undefined) return undefined;
      members.push(id);
    }
    return { cStar: pair.cStar, dStar: pair.dStar, members };
  };
}

/** Some older ports return the same receipt projected to member IDs. That
 * projection can confirm consistency, never establish who actually acted. */
export function matchesControllerReceipt(
  observed: EscrowCommitRecord | null,
  committed: IBoundControllerActions["commit"],
): boolean {
  if (!observed || !committed) return observed === committed;
  return (
    sameDelivery(observed, committed.receipt) &&
    Array.isArray(observed.approvers) &&
    (sameList(observed.approvers, committed.receipt.approvers) ||
      sameList(observed.approvers, committed.members))
  );
}

/** Authenticate the delivery and its actors separately. A conflicting
 * deployment or receipt proves neither. A scoped target state can prove a
 * contradiction even when no trustworthy controller names are available. */
export function linkTargetCommit(
  cfg: AresConfig,
  cfgDigest: string,
  target: IJudgeLedgerReads["target"] | undefined,
  observation: IControllerActions | undefined,
  bindingsVerified: boolean,
  held: EscrowCommitRecord | null,
): { readonly attributed?: BoundCommit } | undefined {
  if (
    !target ||
    !validReceipt(target.commit) ||
    !cfg.migratorAddress ||
    target.cfgDigest !== cfgDigest ||
    target.ledgerId !== cfg.targetLedgerId ||
    (target.migratorAddress !== undefined &&
      target.migratorAddress !== cfg.migratorAddress) ||
    (observation &&
      (observation.ledgerId !== target.ledgerId ||
        observation.migratorAddress !== cfg.migratorAddress)) ||
    (held && !sameDelivery(held, target.commit))
  )
    return undefined;
  const stateCommit = target.commit;
  const standalone = target.rawCommit;
  const actionCommit = observation?.commit;
  if (
    standalone === null ||
    actionCommit === null ||
    (standalone !== undefined &&
      (!validReceipt(standalone) || !sameDelivery(standalone, stateCommit))) ||
    (actionCommit !== undefined &&
      (!validReceipt(actionCommit) ||
        !sameDelivery(actionCommit, stateCommit))) ||
    (standalone &&
      actionCommit &&
      !sameList(standalone.approvers, actionCommit.approvers))
  )
    return undefined;
  // A raw receipt needs its own deployment anchor. A legacy state read
  // without an address can instead be joined to the known action-log receipt.
  if (!target.migratorAddress && !actionCommit) return undefined;
  const raw = standalone ?? actionCommit;
  if (!raw) return {};
  if (raw.approvers.length !== stateCommit.approvers.length) return undefined;
  const vote = bindingsVerified
    ? bindControllers(cfg)(raw, raw.approvers)
    : undefined;
  if (vote && vote.members.length >= cfg.endorsementQuorumSize) {
    const attributed = { ...vote, receipt: raw };
    return matchesControllerReceipt(stateCommit, attributed)
      ? { attributed }
      : undefined;
  }
  return target.migratorAddress ||
    sameList(raw.approvers, stateCommit.approvers)
    ? {}
    : undefined;
}

/** Called only after independently verifying B1 and the endorsed cfg. */
export function resolveControllerActions(
  cfg: AresConfig,
  observation: IControllerActions | undefined,
  targetRead?: IJudgeLedgerReads["target"],
): IBoundControllerActions | undefined {
  if (
    !observation ||
    observation.ledgerId !== cfg.targetLedgerId ||
    observation.migratorAddress !== cfg.migratorAddress ||
    !Array.isArray(observation.prepares) ||
    (targetRead &&
      (targetRead.cfgDigest !== digestConfig(cfg) ||
        targetRead.ledgerId !== cfg.targetLedgerId ||
        (targetRead.migratorAddress !== undefined &&
          targetRead.migratorAddress !== cfg.migratorAddress)))
  )
    return undefined;
  const bound = bindControllers(cfg);
  const prepares = [];
  for (const p of observation.prepares) {
    if (
      !p ||
      !Number.isSafeInteger(p.leafCount) ||
      p.leafCount < 1 ||
      p.depth !== planDepth(p.leafCount)
    )
      return undefined;
    const vote = bound(p, p.controllers);
    if (!vote) return undefined;
    prepares.push({ ...vote, leafCount: p.leafCount, depth: p.depth });
  }
  const a = observation.approvals;
  const approvals = a ? bound(a, a.controllers) : null;
  if (approvals === undefined || a === undefined) return undefined;
  const r = observation.commit;
  if (r === null)
    return targetRead?.commit
      ? undefined
      : { prepares, approvals, commit: null };
  if (
    !validReceipt(r) ||
    (targetRead?.rawCommit !== undefined &&
      (!validReceipt(targetRead.rawCommit) ||
        !sameDelivery(r, targetRead.rawCommit) ||
        !sameList(r.approvers, targetRead.rawCommit.approvers)))
  )
    return undefined;
  const vote = bound(r, r.approvers);
  if (
    !vote ||
    vote.members.length < cfg.endorsementQuorumSize ||
    (approvals &&
      (!samePair(vote, approvals) ||
        !sameList(vote.members, approvals.members)))
  )
    return undefined;
  const commit = { ...vote, receipt: r };
  return targetRead && !matchesControllerReceipt(targetRead.commit, commit)
    ? undefined
    : { prepares, approvals, commit };
}

/** Retain independently verifiable cells at extraction, before closure or
 * mailbox retrieval. The root is a candidate until the verifier reads it. */
export function collectSourceProofs(
  cfg: AresConfig,
  view: SignedView,
  proofs: Map<string, ISourceProof>,
): void {
  const { header, entries } = view;
  if (header.height !== cfg.cutoffHeight || !isDigestHex(header.stateRoot))
    return;
  const scope = new Set(cfg.scope);
  for (const entry of entries) {
    if (
      !scope.has(entry.key) ||
      policyForKey(cfg, entry.key) !== "migrated" ||
      entry.kind === "reference"
    )
      continue;
    const id = JSON.stringify([
      header.height,
      header.stateRoot,
      entry.key,
      entry.value,
    ]);
    if (!proofs.has(id) && verifyEntryOpening(entry, header.stateRoot)) {
      proofs.set(id, {
        ledgerId: cfg.sourceLedgerId,
        height: header.height,
        stateRoot: header.stateRoot,
        entry: copyArtifact(entry),
      });
    }
  }
}

export function compareSourceProofs(
  cfg: AresConfig,
  proofs: readonly ISourceProof[],
  reads: IJudgeLedgerReads | undefined,
): { status: "clear" | "violation" | "unknown"; missing: boolean } {
  const unknown = { status: "unknown", missing: false } as const;
  if (
    !reads?.target?.commit ||
    reads.source?.ledgerId !== cfg.sourceLedgerId ||
    reads.source.height !== cfg.cutoffHeight ||
    !isDigestHex(reads.source.stateRoot) ||
    reads.target.ledgerId !== cfg.targetLedgerId ||
    reads.target.cfgDigest !== digestConfig(cfg) ||
    !reads.target.state ||
    typeof reads.target.state !== "object" ||
    Array.isArray(reads.target.state) ||
    typeof reads.target.complete !== "boolean"
  )
    return unknown;
  const keys = cfg.scope
    .filter((key) => policyForKey(cfg, key) === "migrated")
    .sort();
  const positions = new Map(keys.map((key, index) => [key, index]));
  const targetKeys = new Set(keys.map((key) => targetKeyOf(cfg, key)));
  const checked = new Set<string>();
  let mismatch = false;
  let missing = false;
  const granularity = configuredGranularityOf(cfg);
  if (granularity === "full") return unknown;
  for (const p of proofs) {
    if (
      !p ||
      p.ledgerId !== reads.source.ledgerId ||
      p.height !== reads.source.height ||
      p.stateRoot !== reads.source.stateRoot ||
      !p.entry ||
      typeof p.entry.value !== "string"
    )
      continue;
    const { entry } = p;
    const { key, value } = entry;
    const layer = positions.get(key);
    if (layer === undefined) continue;
    // Notarizations suffice for some view openings, never for a B5 witness.
    if (
      entry.kind === "reference" ||
      !verifyEntryOpening(entry, reads.source.stateRoot)
    )
      continue;
    const targetKey = targetKeyOf(cfg, key);
    if (!Object.hasOwn(reads.target.state, targetKey)) {
      // Packed-digest entries are only materialized after an individual claim.
      if (granularity !== "packed-digest" && reads.target.complete)
        missing = true;
      continue;
    }
    const expected =
      granularity === "packed-digest"
        ? value
        : deliveredValueOf({ layer, key: targetKey, value }, granularity);
    if (reads.target.state[targetKey] !== expected) mismatch = true;
    checked.add(key);
  }
  return {
    status:
      missing || mismatch
        ? "violation"
        : positions.size > 0 &&
            reads.target.complete &&
            reads.target.commit.transactionCount === keys.length &&
            targetKeys.size === keys.length &&
            Object.keys(reads.target.state).every((key) =>
              targetKeys.has(key),
            ) &&
            checked.size === positions.size
          ? "clear"
          : "unknown",
    missing,
  };
}
