/*
 * Live invariant self-check (the guardrail of scenario tests and fuzzing).
 *
 * {@link checkInvariants} re-validates every applicable paper invariant on a
 * (possibly mid-flight) run state. I2 (migrator binding) is checked before
 * signing in Agreement; I3 at view acceptance; I7 by the bounded calls
 * and signed terminal records. A static snapshot alone cannot prove a wait
 * was bounded.
 *
 *   - I1 (configuration binding): the bundle's cfgDigest recomputes
 *     from cfg and every quorum-endorsed decision in D is bound to it;
 *   - I6 (all-or-nothing delivery): activation is exactly-once,
 *     committed ⟺ commit record present, staged state never readable as
 *     final before the commit, a committed escrow was prepared with the
 *     endorsed pair and the size of the plan, by the quorum of distinct
 *     members that endorsed both digests, its approvals are distinct
 *     committee members, and it committed on the quorum of them;
 *   - I5 (endorsement binding): committed runs hold Q_e DISTINCT
 *     valid committee signatures over digest(cfg), over c* and over d*; no
 *     member is migrating or committed before both E* and E_d hold that
 *     quorum; every approval on the escrow comes from a member with a valid
 *     endorsement of both digests; and every endorsed decision's quorum
 *     re-verifies;
 *   - I4 (deterministic consolidation): Merge recomputed from the
 *     evidence's accepted views and D reproduces the recorded (view*, c*)
 *     exactly - or aborts when the run has no consolidated view;
 *   - the delivered state of a committed run is the consolidated view, each
 *     entry under the key the identity map maps its key to, in the form the
 *     migration granularity prescribes, as the escrow holds it and as the
 *     evidence carries it;
 *   - coherence of the per-member state machines and of the judge's
 *     violation predicates and escrow findings for the observed run outcome:
 *     on a committed run the judge's verdict is clean.
 *
 * It is designed to be called after every state transition in scenario tests
 * and after every fuzz iteration: any violation throws the typed
 * {@link AresInvariantViolationError} with ALL violated properties listed.
 *
 * The self-check is synchronous and pure. The escrow enters it as a plain
 * {@link EscrowSnapshot} (read off the target ledger beforehand), never as
 * the live ledger port.
 */

import {
  AresConfig,
  configuredGranularityOf,
  digestConfig,
} from "../protocol/ares-cfg";
import {
  Endorsement,
  PublicKeyring,
  evaluateEndorsements,
} from "../cryptography/crypto";
import { EvidenceBundle, judgeReport } from "./judge";
import { decisionRecordDigest } from "../views/conflict";
import {
  MergeAbortedError,
  mergeViews,
  migratedEntriesOf,
} from "../views/merge";
import { deliveredValueOf, targetKeyOf } from "../migration/plan";
import { EscrowSnapshot, escrowLabelOf } from "../migration/target-ledger";
import { MemberStateMachine, MemberPhase } from "../protocol/state-machine";

/** A live (or final) run state to self-check. */
export interface AresRunState {
  readonly config: AresConfig;
  readonly evidence: EvidenceBundle;
  /** The public keyring of the run (members + readers). */
  readonly pubKeyring: PublicKeyring;
  /**
   * The public key of the run's notary. Under the proof format
   * "notarization" the judge re-verifies the views with it, and the check
   * needs it as the run does; under the other formats it is read by nothing.
   */
  readonly notaryPublicKey?: Uint8Array;
  /** Optional escrow snapshot for the escrow-discipline checks. */
  readonly escrow?: EscrowSnapshot;
  /** Optional per-member state machines for the coherence checks. */
  readonly stateMachines?: readonly MemberStateMachine[];
}

/** Typed aggregate failure of the invariant self-check. */
export class AresInvariantViolationError extends Error {
  constructor(public readonly violations: readonly string[]) {
    super(
      `Ares invariant check failed (${violations.length} violation(s)): ${violations
        .map((violation) => `[${violation}]`)
        .join(" ")}`,
    );
    this.name = "AresInvariantViolationError";
  }
}

/**
 * Validates every applicable paper invariant on the given run state.
 * Throws {@link AresInvariantViolationError} listing all violations; returns
 * silently when the state is coherent.
 */
export function checkInvariants(runState: AresRunState): void {
  const violations: string[] = [];
  const { config: cfg, evidence, pubKeyring } = runState;
  const committee = new Set<string>(cfg.committee);
  const quorum = cfg.endorsementQuorumSize;
  const committed =
    evidence.commitRecord !== null || evidence.escrowCommitRecord !== null;

  // ---- I1: configuration binding ---------------------------------
  const recomputedCfgDigest = digestConfig(cfg);
  if (evidence.cfgDigest !== recomputedCfgDigest) {
    violations.push(
      `I1: evidence.cfgDigest ${evidence.cfgDigest} does not recompute from cfg (${recomputedCfgDigest})`,
    );
  }
  for (const endorsed of evidence.decisions) {
    if (endorsed.record.cfgDigest !== evidence.cfgDigest) {
      violations.push(
        `I1: quorum-endorsed decision for key ${endorsed.record.conflictKey} is bound to a foreign cfgDigest ${endorsed.record.cfgDigest}`,
      );
    }
  }

  // ---- I5: the endorsement lists ----------------------------------
  // The members with a valid endorsement of each digest; null when the run
  // has not reached that digest.
  const validEndorsersOf = (
    digest: string | null,
    endorsements: readonly Endorsement[],
  ): ReadonlySet<string> | null =>
    digest === null
      ? null
      : new Set(
          evaluateEndorsements(
            evidence.cfgDigest,
            digest,
            endorsements,
            pubKeyring,
            quorum,
            committee,
          ).valid.map((endorsement) => endorsement.memberId),
        );
  const cStarEndorsers = validEndorsersOf(
    evidence.cStarDigest,
    evidence.cStarEndorsements,
  );
  const dStarEndorsers = validEndorsersOf(
    evidence.dStarDigest,
    evidence.dStarEndorsements,
  );
  const hasQuorum = (endorsers: ReadonlySet<string> | null): boolean =>
    endorsers !== null && endorsers.size >= quorum;
  if (committed) {
    const cfgQuorumMet = evaluateEndorsements(
      evidence.cfgDigest,
      evidence.cfgDigest,
      evidence.configEndorsements,
      pubKeyring,
      quorum,
      committee,
    ).quorumMet;
    if (!cfgQuorumMet) {
      violations.push(
        "I5: committed run without a Q_e quorum of valid config endorsements",
      );
    }
    if (!hasQuorum(cStarEndorsers)) {
      violations.push(
        "I5: committed run without a Q_e quorum of valid c* endorsements",
      );
    }
    if (!hasQuorum(dStarEndorsers)) {
      violations.push(
        "I5: committed run without a Q_e quorum of valid d* endorsements",
      );
    }
  }
  for (const endorsed of [...evidence.decisions, ...evidence.failedDecisions]) {
    if (!endorsed.quorumMet) {
      continue;
    }
    const evaluation = evaluateEndorsements(
      evidence.cfgDigest,
      safeDecisionDigest(endorsed.record),
      endorsed.endorsements,
      pubKeyring,
      quorum,
      committee,
    );
    if (!evaluation.quorumMet) {
      violations.push(
        `I5: decision for key ${endorsed.record.conflictKey} claims quorum that does not re-verify`,
      );
    }
  }

  // ---- I6: all-or-nothing delivery ----------------------------------------
  const escrow = runState.escrow;
  if (escrow !== undefined) {
    const activations = escrow.activationCount;
    if (activations !== 0 && activations !== 1) {
      violations.push(
        `ESCROW: activation count must be exactly 0 or 1 (got ${activations})`,
      );
    }
    if (escrow.isCommitted !== committed) {
      violations.push(
        `ESCROW: committed flag (${escrow.isCommitted}) disagrees with the evidence commit record (${committed})`,
      );
    }
    if (escrow.isCommitted && activations !== 1) {
      violations.push(
        `ESCROW: committed escrow must have activated exactly once (got ${activations})`,
      );
    }
    if (escrow.isPrepared && escrow.isCommitted) {
      violations.push(
        "ESCROW: the escrow reports itself prepared and committed",
      );
    }
    // prepare records the endorsed pair and the size of the plan; a committed
    // escrow was prepared.
    const prepared = escrow.leafCount > 0;
    if (escrow.isPrepared && !prepared) {
      violations.push(
        "ESCROW: an prepared escrow holds the number of the plan's transactions",
      );
    }
    if (escrow.isCommitted && !prepared) {
      violations.push("ESCROW: committed escrow was never prepared");
    }
    if (!escrow.isCommitted && escrow.finalState !== null) {
      violations.push(
        "ESCROW: staged state is readable as final state before the commit",
      );
    }
    // Every staged leaf holds an entry at packed and digest; at packed digest
    // it holds a bit, and its entry is the claim of its user.
    if (escrow.migrationGranularity === "packed-digest") {
      if (escrow.stagedEntries.length > escrow.stagedCount) {
        violations.push(
          `ESCROW: the escrow holds ${escrow.stagedEntries.length} entries for ${escrow.stagedCount} staged leaves`,
        );
      }
    } else if (escrow.stagedCount !== escrow.stagedEntries.length) {
      violations.push(
        `ESCROW: staged count (${escrow.stagedCount}) disagrees with the staged transactions (${escrow.stagedEntries.length})`,
      );
    }
    if (prepared) {
      if (
        evidence.cStarDigest === null ||
        evidence.dStarDigest === null ||
        escrow.cStar !== escrowLabelOf(evidence.cStarDigest) ||
        escrow.dStar !== escrowLabelOf(evidence.dStarDigest)
      ) {
        violations.push(
          "ESCROW: the escrow is prepared with a pair that is not the endorsed (c*, d*)",
        );
      }
    }
    if (!escrow.isCommitted && escrow.commitRecord !== null) {
      violations.push(
        "ESCROW: the escrow holds a commit record without being committed",
      );
    }
    if (escrow.isCommitted) {
      const held = escrow.commitRecord;
      if (held === null) {
        violations.push("ESCROW: committed escrow holds no commit record");
      } else {
        if (held.cStar !== escrow.cStar || held.dStar !== escrow.dStar) {
          violations.push(
            "ESCROW: the commit record the escrow holds names a pair other than the one it is prepared with",
          );
        }
        if (held.transactionCount !== escrow.leafCount) {
          violations.push(
            `ESCROW: the commit record the escrow holds counts ${held.transactionCount} transactions, the plan has ${escrow.leafCount}`,
          );
        }
        if (!sameList(held.approvers, escrow.approvals)) {
          violations.push(
            "ESCROW: the approvers of the commit record the escrow holds differ from the approvals it records",
          );
        }
        if (
          evidence.escrowCommitRecord === null ||
          !sameCommitRecord(held, evidence.escrowCommitRecord)
        ) {
          violations.push(
            "ESCROW: the commit record the escrow holds differs from the one in the evidence",
          );
        }
      }
      if (escrow.approvals.length < quorum) {
        violations.push(
          `ESCROW: the escrow committed on ${escrow.approvals.length} approvals, quorum Q_e = ${quorum}`,
        );
      }
    }
    // Preparing is an act of the quorum: the prepares of the prepared tuple are
    // distinct members of the committee that validly endorsed both digests,
    // and they reach the quorum.
    if (new Set(escrow.preparers).size !== escrow.preparers.length) {
      violations.push("ESCROW: an prepare is recorded twice on the escrow");
    }
    for (const prepare of escrow.preparers) {
      if (!committee.has(prepare)) {
        violations.push(
          `I5: the escrow records an prepare of ${prepare}, who is not in cfg.committee`,
        );
      } else if (
        cStarEndorsers === null ||
        dStarEndorsers === null ||
        !cStarEndorsers.has(prepare) ||
        !dStarEndorsers.has(prepare)
      ) {
        violations.push(
          `I5: ${prepare} prepared the escrow with (c*, d*) without a valid endorsement of both digests`,
        );
      }
    }
    if (prepared && escrow.preparers.length < quorum) {
      violations.push(
        `ESCROW: the escrow is prepared on ${escrow.preparers.length} prepares, quorum Q_e = ${quorum}`,
      );
    }
    // I5 on the escrow: one approval per member, each from a member
    // of the committee that validly endorsed both digests.
    if (new Set(escrow.approvals).size !== escrow.approvals.length) {
      violations.push("ESCROW: an approval is recorded twice on the escrow");
    }
    for (const approver of escrow.approvals) {
      if (!committee.has(approver)) {
        violations.push(
          `I5: the escrow records an approval of ${approver}, who is not in cfg.committee`,
        );
      } else if (
        cStarEndorsers === null ||
        dStarEndorsers === null ||
        !cStarEndorsers.has(approver) ||
        !dStarEndorsers.has(approver)
      ) {
        violations.push(
          `I5: ${approver} approved (c*, d*) on the escrow without a valid endorsement of both digests`,
        );
      }
    }
  }

  // ---- I4: merge determinism inputs --------------------------------
  if (evidence.consolidatedView !== null && evidence.cStarDigest !== null) {
    if (evidence.consolidatedView.digest !== evidence.cStarDigest) {
      violations.push(
        "I4: recorded c* differs from the recorded consolidated view digest",
      );
    }
    try {
      const recomputed = mergeViews({
        acceptedViews: evidence.acceptedViews,
        cfg,
        decisions: evidence.decisions.map((endorsed) => endorsed.record),
      });
      if (recomputed.digest !== evidence.cStarDigest) {
        violations.push(
          "I4: deterministic Merge over the evidence does not reproduce the recorded c*",
        );
      }
    } catch (error) {
      if (error instanceof MergeAbortedError) {
        violations.push(
          `I4: deterministic Merge aborted over the recorded inputs (${error.kind})`,
        );
      } else {
        throw error;
      }
    }
  } else if (
    evidence.consolidatedView !== null ||
    evidence.cStarDigest !== null
  ) {
    violations.push(
      "I4: consolidated view and c* must be recorded together or not at all",
    );
  }

  // ---- The delivered state is the consolidated view ------------------------
  // Soundness and completeness of what the target holds: a
  // committed run delivered exactly view*, under the key the identity map
  // maps its key to, in the form the migration granularity prescribes: the
  // value at packed, its digest at digest, and at packed digest nothing
  // until the user claims the entry. Read off the escrow itself, and off
  // the state the evidence carries.
  if (committed && evidence.consolidatedView !== null) {
    const granularity = configuredGranularityOf(cfg);
    const expected = new Map<string, string>();
    for (const [layer, entry] of migratedEntriesOf(
      evidence.consolidatedView,
    ).entries()) {
      const key = targetKeyOf(cfg, entry.key);
      const value = deliveredValueOf(
        { layer, key, value: entry.value },
        granularity,
      );
      if (value !== undefined) {
        expected.set(key, value);
      }
    }
    if (evidence.finalTargetState === null) {
      violations.push("STATE: a committed run carries no delivered state");
    } else {
      violations.push(
        ...differences(
          expected,
          Object.entries(evidence.finalTargetState),
          "the delivered state the evidence carries",
        ),
      );
    }
    if (escrow !== undefined && escrow.isCommitted) {
      if (escrow.finalState === null) {
        violations.push("STATE: a committed escrow holds no final state");
      } else {
        violations.push(
          ...differences(
            expected,
            escrow.finalState,
            "the escrow's final state",
          ),
        );
      }
    }
  }

  // ---- State machine coherence ----------------------------------------------
  const machines = runState.stateMachines;
  if (machines !== undefined) {
    for (const machine of machines) {
      if (committed) {
        // Committed run: participants terminate in Committed; members that
        // never joined Agreement legitimately remain Idle.
        if (
          machine.phase !== MemberPhase.Committed &&
          machine.phase !== MemberPhase.Idle
        ) {
          violations.push(
            `SM: member ${machine.memberId} ended in ${machine.phase} on a committed run`,
          );
        }
      } else if (machine.phase === MemberPhase.Committed) {
        violations.push(
          `SM: member ${machine.memberId} is Committed on a non-committed run`,
        );
      }
    }
    // I5: a member moves to migrating only once it holds Q_e
    // signatures on both digests.
    const migrating = machines.some(
      (machine) =>
        machine.phase === MemberPhase.Migrating ||
        machine.phase === MemberPhase.Committed,
    );
    if (migrating) {
      if (!hasQuorum(cStarEndorsers)) {
        violations.push(
          "I5: a member is migrating without a Q_e quorum of valid c* endorsements",
        );
      }
      if (!hasQuorum(dStarEndorsers)) {
        violations.push(
          "I5: a member is migrating without a Q_e quorum of valid d* endorsements",
        );
      }
    }
  }

  // ---- Judge predicate coherence ---------------------------------------------
  const report = judgeReport(evidence, pubKeyring, runState.notaryPublicKey);
  if (!committed) {
    // Aborts are the legal evidence-producing fallback: A/S/C must hold.
    const predicates = report.predicates;
    if (
      !predicates.agreement ||
      !predicates.soundness ||
      !predicates.completeness
    ) {
      violations.push(
        "JUDGE: aborted run with a violation predicate set (A/S/C are defined over committed runs)",
      );
    }
  }
  if (committed) {
    // A committed run verifies: every predicate of the judge holds over it.
    const failed = Object.entries(report.predicates).filter(
      ([name, holds]) => name !== "committed" && !holds,
    );
    if (failed.length > 0) {
      violations.push(
        `JUDGE: the verdict over the committed run is not clean (${failed
          .map(([name]) => name)
          .join(", ")} failed)`,
      );
    }
  }
  if (report.escrowFindings.length > 0) {
    violations.push(
      `ESCROW: the judge found a commit the escrow executed against its rules (${report.escrowFindings
        .map((finding) => finding.violation)
        .join(", ")})`,
    );
  }

  if (violations.length > 0) {
    throw new AresInvariantViolationError(violations);
  }
}

/**
 * What a delivered state lacks of, or adds to, a consolidated view, one
 * violation per entry.
 */
function differences(
  expected: ReadonlyMap<string, string>,
  delivered: Iterable<readonly [string, string]>,
  what: string,
): readonly string[] {
  const held = new Map(delivered);
  const differences: string[] = [];
  for (const [key, value] of expected) {
    if (!held.has(key)) {
      differences.push(`STATE: ${what} lacks the entry of ${key}`);
    } else if (held.get(key) !== value) {
      differences.push(
        `STATE: ${what} holds another value than the consolidated view for ${key}`,
      );
    }
  }
  for (const key of held.keys()) {
    if (!expected.has(key)) {
      differences.push(
        `STATE: ${what} holds ${key}, which the consolidated view does not`,
      );
    }
  }
  return differences;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length && left.every((item, i) => item === right[i])
  );
}

function sameCommitRecord(
  left: NonNullable<EscrowSnapshot["commitRecord"]>,
  right: NonNullable<EscrowSnapshot["commitRecord"]>,
): boolean {
  return (
    left.cStar === right.cStar &&
    left.dStar === right.dStar &&
    left.transactionCount === right.transactionCount &&
    sameList(left.approvers, right.approvers)
  );
}

/**
 * digest(delta_kappa) for a record; a record that cannot be canonically
 * digested maps to a stable marker (the quorum check then fails closed).
 */
function safeDecisionDigest(
  record: Parameters<typeof decisionRecordDigest>[0],
): string {
  try {
    return decisionRecordDigest(record);
  } catch (error) {
    if (error instanceof Error && error.name === "AresCanonicalizationError") {
      return "undigestable-decision-record";
    }
    throw error;
  }
}
