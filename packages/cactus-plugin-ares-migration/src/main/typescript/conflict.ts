/*
 * Conflict detection and quorum-endorsed decision records (Algorithm 2
 * bottom; Invariant 3 restated form: conflicts are resolved only through
 * the set D of quorum-endorsed decisions).
 */

import { SignedView, viewHeaderDigest } from "./ledger-reader";
import { keccak256Hex } from "./canonical";

/** One candidate value for a conflicting key, as reported by a reader. */
export interface ConflictCandidate {
  readonly readerId: string;
  readonly value: string;
}

/** A conflict kappa: one key with two or more distinct accepted candidates. */
export interface Conflict {
  readonly key: string;
  readonly candidates: readonly ConflictCandidate[];
}

/**
 * Detects conflicts among the accepted views. Deterministic: views are
 * processed in canonical order (sorted by readerId, ties broken by header
 * digest so even same-reader artifacts cannot make the result
 * arrival-order-dependent), candidates keep canonical first-occurrence
 * order, and conflicts are sorted by key. The result is a pure function of
 * the view SET (Invariant 3).
 */
export function detectConflicts(
  acceptedViews: readonly SignedView[],
): readonly Conflict[] {
  const ordered = sortViewsCanonically(acceptedViews);
  const candidatesByKey = new Map<string, ConflictCandidate[]>();
  for (const view of ordered) {
    for (const entry of view.entries) {
      const candidates = candidatesByKey.get(entry.key) ?? [];
      // Distinct values only: identical values reported by several readers
      // are not a conflict.
      if (!candidates.some((candidate) => candidate.value === entry.value)) {
        candidates.push({
          readerId: view.header.readerId,
          value: entry.value,
        });
      }
      candidatesByKey.set(entry.key, candidates);
    }
  }
  const conflicts: Conflict[] = [];
  for (const [key, candidates] of candidatesByKey) {
    if (candidates.length > 1) {
      conflicts.push({ key, candidates });
    }
  }
  conflicts.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return conflicts;
}

/**
 * Canonical order of views for candidate collection: by readerId, ties
 * broken by header digest (byte-identical for byte-identical headers), so
 * the ordering is a function of the view multiset, never of arrival order.
 */
export function sortViewsCanonically(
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

/**
 * A decision record delta_kappa resolving one conflict: which reader's
 * candidate value is chosen. The record embeds digest(cfg), making every
 * endorsement of it config-bound (Invariant 1) and run-specific.
 */
export interface DecisionRecord {
  readonly conflictKey: string;
  readonly chosenReaderId: string;
  readonly chosenValue: string;
  readonly cfgDigest: string;
}

/** digest(delta_kappa): the message members sign to endorse a decision. */
export function decisionRecordDigest(record: DecisionRecord): string {
  return keccak256Hex(record);
}

/**
 * Default deterministic proposal for a conflict: the candidate of the
 * lexicographically smallest readerId. The paper is explicit that the
 * invariants rely on the endorsement, not on the proposer (Section:
 * consolidation) - any proposer policy is safe because a proposal only takes
 * effect once a Q_e quorum has endorsed its decision record.
 */
export function defaultDecisionProposal(
  conflict: Conflict,
  cfgDigest: string,
): DecisionRecord {
  const ordered = [...conflict.candidates].sort((a, b) =>
    a.readerId < b.readerId ? -1 : a.readerId > b.readerId ? 1 : 0,
  );
  const chosen = ordered[0];
  if (chosen === undefined) {
    throw new Error(
      `defaultDecisionProposal: conflict on ${conflict.key} has no candidates`,
    );
  }
  return {
    conflictKey: conflict.key,
    chosenReaderId: chosen.readerId,
    chosenValue: chosen.value,
    cfgDigest,
  };
}
