/*
 * Deterministic consolidation: Merge(views, scope, cfg, D) (I4).
 *
 * Merge is a deterministic function of the accepted views, the migration
 * configuration, and the SET D of quorum-endorsed conflict decisions:
 *  - it outputs only entries of accepted views,
 *  - it selects among conflicting candidates only through records of D,
 *  - any conflict not resolved by a record of D forces an abort,
 *  - every scope key must be covered or the merge aborts identifying the
 *    uncovered keys (completeness check, Proposition: completeness).
 */

import {
  AresConfig,
  digestConfig,
  validateApplicationScope,
} from "../protocol/ares-cfg";
import { scopeDomain } from "../protocol/application-domain";
import { DecisionRecord, sortViewsCanonically } from "./conflict";
import {
  SignedView,
  ViewEntry,
  entryMatchesPolicy,
  viewEntryContent,
} from "./ledger-reader";
import { keccak256Hex } from "../cryptography/canonical";

/** Why the merge refused to produce a consolidated view. */
export type MergeAbortKind =
  | "unresolved-conflict"
  | "decision-outside-candidates"
  | "decision-wrong-config"
  | "conflicting-decisions"
  | "entry-policy-mismatch"
  | "incomplete-coverage";

/** Error signalling that consolidation must abort (Algorithm 2). */
export class MergeAbortedError extends Error {
  constructor(
    public readonly kind: MergeAbortKind,
    public readonly keys: readonly string[],
    detail: string,
    public readonly uncoveredDomains: readonly string[] = [],
  ) {
    super(`${kind}: ${detail} (keys: ${keys.join(", ")})`);
    this.name = "MergeAbortedError";
  }
}

/** The consolidated view view* and its commitment c* = digest(view*). */
export interface ConsolidatedView {
  /** Entries sorted by key; each copied from an accepted view. */
  readonly entries: readonly ViewEntry[];
  /** c* = digest(view*) over the canonical serialization of the entries. */
  readonly digest: string;
}

/** Recomputes c* = digest(view*) from the consolidated view entries. */
export function consolidatedViewDigest(entries: readonly ViewEntry[]): string {
  return keccak256Hex(entries.map(viewEntryContent));
}

/** Source order is retained; references have no transaction or layer. */
export function migratedEntriesOf(
  view: ConsolidatedView,
): readonly ViewEntry[] {
  return view.entries.filter((entry) => entry.kind !== "reference");
}

export interface MergeViewsInput {
  readonly acceptedViews: readonly SignedView[];
  readonly cfg: AresConfig;
  /** The quorum-endorsed decision records D (endorsements pre-validated). */
  readonly decisions: readonly DecisionRecord[];
}

interface Candidate {
  readonly readerId: string;
  readonly entry: ViewEntry;
}

/**
 * Merge (Algorithm 2, consolidateView): deterministic given its inputs.
 * Throws {@link MergeAbortedError} when a conflict has no endorsed decision,
 * a decision is not bound to this run's digest(cfg), D carries two distinct
 * records for the same conflict, or the scope is not covered.
 *
 * Hardened: views are processed in canonical order (readerId,
 * header digest) so the output is a function of the view SET, not of the
 * arrival order; D is validated to bind THIS configuration (I1) and
 * to contain at most one distinct record per conflict, whichever input order
 * the caller uses.
 */
export function mergeViews(input: MergeViewsInput): ConsolidatedView {
  const { cfg } = input;
  validateApplicationScope(cfg);
  const ordered = sortViewsCanonically(input.acceptedViews);

  const candidatesByKey = new Map<string, Candidate[]>();
  for (const view of ordered) {
    for (const entry of view.entries) {
      if (!entryMatchesPolicy(cfg, entry)) {
        throw new MergeAbortedError(
          "entry-policy-mismatch",
          [entry.key],
          "entry kind or pointer violates the endorsed domain policy",
        );
      }
      const candidates = candidatesByKey.get(entry.key) ?? [];
      if (!candidates.some((c) => c.entry.value === entry.value)) {
        candidates.push({ readerId: view.header.readerId, entry });
      }
      candidatesByKey.set(entry.key, candidates);
    }
  }

  // D validation: a decision is only usable for THIS run when it is bound to
  // digest(cfg) (I1), and at most ONE distinct record may exist per
  // conflict (two endorsed records for one conflict are an inconsistent D:
  // Definition 8, minimally inconsistent witness).
  const cfgDigest = digestConfig(cfg);
  const decisionsByKey = new Map<string, DecisionRecord>();
  for (const record of input.decisions) {
    if (record.cfgDigest !== cfgDigest) {
      throw new MergeAbortedError(
        "decision-wrong-config",
        [record.conflictKey],
        `decision record for key ${record.conflictKey} is bound to cfgDigest ${record.cfgDigest}, not this run's ${cfgDigest}`,
      );
    }
    const existing = decisionsByKey.get(record.conflictKey);
    if (existing === undefined) {
      decisionsByKey.set(record.conflictKey, record);
    } else if (!decisionRecordsEqual(existing, record)) {
      throw new MergeAbortedError(
        "conflicting-decisions",
        [record.conflictKey],
        `two distinct decision records for the same conflict cannot coexist in D`,
      );
    }
  }

  const chosen: ViewEntry[] = [];
  const uncovered: string[] = [];
  for (const key of [...cfg.scope].sort()) {
    const candidates = candidatesByKey.get(key) ?? [];
    if (candidates.length === 0) {
      uncovered.push(key);
      continue;
    }
    if (candidates.length === 1) {
      chosen.push(candidates[0].entry);
      continue;
    }
    // Conflict: only a record of D may resolve it.
    const decision = decisionsByKey.get(key);
    if (decision === undefined) {
      throw new MergeAbortedError(
        "unresolved-conflict",
        [key],
        `conflicting candidates from readers ${candidates
          .map((c) => c.readerId)
          .join(", ")} and no endorsed decision in D`,
      );
    }
    const matching = candidates.find(
      (candidate) =>
        candidate.readerId === decision.chosenReaderId &&
        candidate.entry.value === decision.chosenValue,
    );
    if (matching === undefined) {
      throw new MergeAbortedError(
        "decision-outside-candidates",
        [key],
        `endorsed decision chooses (${decision.chosenReaderId}, "${decision.chosenValue}") which is not a candidate of the accepted views`,
      );
    }
    chosen.push(matching.entry);
  }

  // Every declared domain needs coverage, even one for which the declared
  // scope enumerated no keys. Missing one key also leaves its domain incomplete.
  const scopedDomains = new Set(cfg.scope.map((key) => scopeDomain(cfg, key)));
  const uncoveredDomains = [
    ...new Set([
      ...uncovered.map((key) => scopeDomain(cfg, key)),
      ...(cfg.application?.domains ?? []).filter(
        (domain) => !scopedDomains.has(domain),
      ),
    ]),
  ].sort();
  if (uncoveredDomains.length > 0) {
    throw new MergeAbortedError(
      "incomplete-coverage",
      uncovered,
      `scope not covered; uncovered domains: ${uncoveredDomains.join(", ")}`,
      uncoveredDomains,
    );
  }

  const entries = [...chosen].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  return { entries, digest: consolidatedViewDigest(entries) };
}

/**
 * Step 2.9 inclusion check (`V_i <= V*`): returns the keys of `ownView`
 * that are missing from `viewStar` or hold an unendorsed altered value/kind/pointer.
 * Keys resolved by a quorum-endorsed conflict `DecisionRecord` in `decisions`
 * must match that decision's `chosenValue`.
 */
export function missingOwnViewKeys(
  viewStar: ConsolidatedView,
  ownView: Pick<SignedView, "entries">,
  decisions: readonly DecisionRecord[] = [],
): readonly string[] {
  const byKey = new Map<string, ViewEntry>();
  for (const entry of viewStar.entries) {
    byKey.set(entry.key, entry);
  }
  const decided = new Map<string, DecisionRecord>();
  for (const d of decisions) {
    decided.set(d.conflictKey, d);
  }
  const missing: string[] = [];
  for (const entry of ownView.entries) {
    const consolidated = byKey.get(entry.key);
    if (consolidated === undefined) {
      missing.push(entry.key);
      continue;
    }
    const decision = decided.get(entry.key);
    if (decision !== undefined) {
      if (consolidated.value !== decision.chosenValue) {
        missing.push(entry.key);
      }
      continue;
    }
    if (
      consolidated.value !== entry.value ||
      (consolidated.kind ?? "migrated") !== (entry.kind ?? "migrated") ||
      (consolidated.pointer ?? undefined) !== (entry.pointer ?? undefined)
    ) {
      missing.push(entry.key);
    }
  }
  return missing;
}

/** Byte-equality of two decision records (same conflict resolved the same way). */
function decisionRecordsEqual(a: DecisionRecord, b: DecisionRecord): boolean {
  return (
    a.conflictKey === b.conflictKey &&
    a.chosenReaderId === b.chosenReaderId &&
    a.chosenValue === b.chosenValue &&
    a.cfgDigest === b.cfgDigest
  );
}
