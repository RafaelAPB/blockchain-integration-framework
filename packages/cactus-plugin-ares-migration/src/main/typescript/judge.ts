/*
 * Evidence bundle, judge, and the blame function (Definitions 6-8;
 * violation predicates A/S/C/F; Property: individual accountability).
 *
 * The evidence bundle E(sigma) is the set of all signed artifacts of a run:
 * view headers and views, the quorum-endorsed conflict decisions D, the
 * signature of the leader on the agreement record, the
 * endorsement lists P, P* and E_d, the checkpoints, the commit record the
 * writers submitted, and the commit record the escrow holds.
 *
 * A judge is any process that, given E(sigma) and the public keys of the
 * readers and members, re-executes the protocol's verification checks:
 * signature and quorum validity, Merkle-proof verification against S_root,
 * digest recomputation over the deterministic Merge and over the plan,
 * checkpoint consistency, and the escrow's record against the endorsed
 * pair. All checks are public computations (no secrets, no trusted
 * hardware). blame(): Set<memberId> is a pure function of the evidence.
 *
 * Hardened:
 *  - the bundle shape is validated up front; a structurally impossible
 *    bundle raises the typed {@link AresJudgeError} (never a raw TypeError);
 *  - structurally malformed views (attacker-controlled) are screened and
 *    treated as rejected artifacts with blame, never crash the re-verification;
 *    every published view is judged on its own content;
 *  - quorum counts are restricted to cfg.committee (Invariant 4): signatures
 *    from identities outside the migration committee never count; the
 *    endorsement of the configuration makes the agreement record, and every
 *    quorum after it is counted over the members of the record alone;
 *  - two distinct endorsed decision records for the same conflict are the
 *    Definition-8 inconsistent witness: only the members whose signatures
 *    verify over every one of them are blamed; a record resolves a conflict
 *    only with a quorum that re-verifies over its own digest;
 *  - d* is recomputed from V* and the configuration, and must be the digest
 *    E_d endorses (Invariant 4 binds migrating to both digests);
 *  - the commit record must carry exactly the distinct valid endorsers of
 *    c* and of d*, the endorsed pair, and the final checkpoint of the plan;
 *  - every approval the escrow recorded is attributed to a member by that
 *    member's signature over the approval; an approver without a valid
 *    endorsement of both digests is blamed, a name nobody signed is a
 *    finding against nobody (approval-unattributed); an approval, an
 *    endorsement or the agreement record itself that a member outside the
 *    agreement record signed is a finding against nobody too, and counts for
 *    nothing: the member agreed to no configuration of this run;
 *  - a committed run whose evidence lacks the escrow's record or the final
 *    state is not sound, complete or fair: missing evidence is not sound;
 *    what the state must hold for each entry is fixed by the migration
 *    granularity of the configuration (the value, its digest, or nothing
 *    until the user's claim);
 *  - checkpoints are exactly one per batch index, contiguous from the first
 *    batch (a batch is a layer at packed and a block of the plan tree at
 *    digest and packed digest), and each is the digest of the checkpoint
 *    before it and of its batch, back to c*; a duplicate fails integrity and
 *    is its signer's; a gap is missing evidence that no member signs, and is
 *    a finding against nobody;
 *  - a commit the escrow executed although its own rules refuse it is an
 *    escrow finding ({@link EscrowFinding}): reported against the escrow,
 *    never a blame output;
 *  - a legally aborted run (no commit) vacuously satisfies endorsement
 *    discipline, and Invariant 5 while it recorded no checkpoint: aborts are
 *    the protocol's evidence-producing fallback, not violations.
 */

import {
  AresConfig,
  MigrationGranularity,
  digestConfig,
  configuredGranularityOf,
  proofFormatOf,
  stageBatchSizeOf,
} from "./ares-cfg";
import { keccak256Hex } from "./canonical";
import {
  Endorsement,
  PublicKeyring,
  approvalDigest,
  endorsementDigest,
  evaluateEndorsements,
  isDigestHex,
  verifyDigestHex,
} from "./crypto";
import {
  ISourceLedgerCommitmentView,
  SignedView,
  ViewRejectionReason,
  acceptSignedView,
  assertProofVerifiable,
  canonicalViewOrder,
  validateSignedViewStructure,
  viewHeaderDigest,
} from "./ledger-reader";
import {
  Conflict,
  ConflictCandidate,
  DecisionRecord,
  decisionRecordDigest,
  detectConflicts,
} from "./conflict";
import { ConsolidatedView, MergeAbortedError, mergeViews } from "./merge";
import {
  AresPlanError,
  MigrationPlan,
  StagingUnit,
  buildPlanWithDigest,
  checkpointDigest,
  deliveredValueOf,
  stagingUnitsOf,
  targetKeyOf,
} from "./plan";
import { CommitRecord, digestOfEscrowLabel } from "./target-ledger";
import { agreementRecordDigest } from "./run-log";
import { EscrowCommitRecord, EscrowViolationName } from "./escrow-rules";

/** Trace events (Definition 6): one step of the run's trace sigma. */
export type TraceAction =
  | "accept"
  | "sign"
  | "adopt"
  | "prepare"
  | "approve"
  | "stage"
  | "commit"
  | "abort";

export interface TraceEvent {
  readonly proc: string;
  readonly act: TraceAction;
  readonly artifactDigest: string;
  readonly detail: string;
}

/**
 * A member's approval of the pair (c*, d*) on the escrow: its signature
 * over the approval digest of the run, made when it approved.
 */
export interface ApprovalRecord {
  readonly memberId: string;
  readonly signature: Uint8Array;
}

/** A view rejected during consolidation, with the recorded reason. */
export interface RejectedViewRecord {
  readonly view: SignedView;
  readonly reason: string;
  readonly detail: string;
}

/** A decision record together with its (attempted) Q_e endorsements. */
export interface EndorsedDecision {
  readonly record: DecisionRecord;
  readonly endorsements: readonly Endorsement[];
  /** True when consolidation accepted this decision into D. */
  readonly quorumMet: boolean;
}

/** One checkpoint entry (Invariant 5): the leader's record of the batches the escrow confirmed. */
export interface CheckpointRecord {
  /** The index of the batch the checkpoint closes, among the batches of the plan. */
  readonly index: number;
  /** The digest of that batch: the digest of its layer at packed, the root of its block at digest and packed digest. */
  readonly layerDigest: string;
  /**
   * The checkpoint of the batch: the digest of the checkpoint before it and
   * of the batch, back to c*. It commits to every batch confirmed so far,
   * in order.
   */
  readonly processedPrefixDigest: string;
  /** d*: the plan whose batches the checkpoint counts. */
  readonly dStar: string;
  readonly recordedBy: string;
  /** The recorder's signature over what the checkpoint commits to. */
  readonly signature: Uint8Array;
}

/** The agreement record as the evidence holds it: the member that signed it, and its signature. */
export interface AgreementSignature {
  /** The member that signed the agreement record: the first of the committee. */
  readonly leaderId: string;
  /** The signature, over digest(cfg) with the endorsements P on it. */
  readonly signature: Uint8Array;
}

/** The public commitment of the source ledger at the cut-off height. */
export interface SourceLedgerCommitment extends ISourceLedgerCommitmentView {}

/**
 * A commit the escrow executed although its own rules refuse it. It is a
 * finding against the escrow - the trusted component failed - and never a
 * blame output: no member signed it.
 */
export interface EscrowFinding {
  /** The violation of the escrow discipline (a name of escrow-rules.ts). */
  readonly violation: EscrowViolationName;
  readonly detail: string;
}

/**
 * An inconsistency of the evidence that no member's signature attributes
 * to a member: a finding against nobody (Theorem 3: the verifier names
 * faulty members only). It is also where the verifier reports what no
 * member's signature can stand for: a view, an endorsement or an approval
 * of a member outside the agreement record, and the members the evidence
 * records as absent from a round or still pending when it ended.
 */
export interface UnattributedFinding {
  readonly violation: string;
  readonly detail: string;
}

/** The rounds that call the members one after another, in committee order. */
export type AttendedRound = "extraction" | "prepare" | "approval";

/**
 * How a round ended. `quorum`: the quorum was complete, and the members not
 * yet called were not called. `members`: every member of the round was
 * called. `budget`: the round's budget ended it, with members not called.
 * `aborted`: the run aborted while the round was open.
 */
export type RoundEnding = "quorum" | "members" | "budget" | "aborted";

/**
 * A round of the run as it ended: who was absent and who was still pending.
 * The evidence says it of its own run: no member signs it, and nobody is
 * blamed for it. A member is absent when its call stayed silent until its
 * budget ended; pending when the round ended before it was called.
 */
export interface RoundAttendance {
  readonly round: AttendedRound;
  readonly ended: RoundEnding;
  /** The members whose call stayed silent, in committee order. */
  readonly absent: readonly string[];
  /** The members of the round not called when it ended, in committee order. */
  readonly pending: readonly string[];
}

/** The evidence bundle E(sigma) of a run (Definition 8). */
export interface EvidenceBundle {
  readonly config: AresConfig;
  readonly cfgDigest: string;
  /** How much of each migrated record the escrow stores: the migration granularity of the configuration. */
  readonly migrationGranularity: MigrationGranularity;
  /** P: configuration endorsements collected by Agreement. */
  readonly configEndorsements: readonly Endorsement[];
  /**
   * The leader's signature on the agreement record, (cfg, P); null when the
   * committee did not agree.
   */
  readonly agreement: AgreementSignature | null;
  readonly acceptedViews: readonly SignedView[];
  readonly rejectedViews: readonly RejectedViewRecord[];
  /** D: decisions that reached quorum and entered the merge. */
  readonly decisions: readonly EndorsedDecision[];
  /** Decisions that failed to reach quorum (abort witnesses). */
  readonly failedDecisions: readonly EndorsedDecision[];
  readonly consolidatedView: ConsolidatedView | null;
  readonly cStarDigest: string | null;
  /** P*: endorsements of c*. */
  readonly cStarEndorsements: readonly Endorsement[];
  /** d*, the endorsed plan digest; null until the plan is endorsed. */
  readonly dStarDigest: string | null;
  /** E_d: the endorsements of d*. */
  readonly dStarEndorsements: readonly Endorsement[];
  /** What the members signed when they approved (c*, d*) on the escrow. */
  readonly approvals: readonly ApprovalRecord[];
  readonly checkpoints: readonly CheckpointRecord[];
  /**
   * The commit record the writers submitted, (c*, E*, d*, E_d, final
   * checkpoint); null when the run did not commit.
   */
  readonly commitRecord: CommitRecord | null;
  /**
   * What the escrow recorded when it executed the commit, as the escrow
   * holds it; null when the escrow did not commit.
   */
  readonly escrowCommitRecord: EscrowCommitRecord | null;
  readonly sourceLedgerCommitment: SourceLedgerCommitment;
  /** Target state after the commit event (null when not committed). */
  readonly finalTargetState: Readonly<Record<string, string>> | null;
  /**
   * The rounds that call the members as they ended: who was absent and who
   * was still pending. A run fills it as its rounds end; an evidence of a
   * run that ended none carries none, and an older evidence carries none.
   */
  readonly attendance?: readonly RoundAttendance[];
  readonly trace: readonly TraceEvent[];
}

/** Violation predicates of Definition 7 (true = property holds). */
export interface ViolationPredicates {
  /** The run recorded the commit transaction on the target. */
  readonly committed: boolean;
  /** !A(σ): no agreement violation. */
  readonly agreement: boolean;
  /** !S(σ): no soundness violation. */
  readonly soundness: boolean;
  /** !C(σ): no completeness violation. */
  readonly completeness: boolean;
  /** !F(σ): no fairness violation. */
  readonly fairness: boolean;
  /** Invariant 5 holds for every checkpoint entry. */
  readonly checkpointIntegrity: boolean;
  /** Invariant 4 holds: every adopted artifact was Q_e-endorsed. */
  readonly endorsementDiscipline: boolean;
}

/** One blamed member and the signed evidence incriminating it. */
export interface BlameEntry {
  readonly memberId: string;
  readonly violations: readonly string[];
}

export interface JudgeReport {
  readonly predicates: ViolationPredicates;
  /** β(evidence): the set of blamed members (transferable evidence). */
  readonly blame: readonly BlameEntry[];
  /** Commits the escrow executed although its rules refuse them. */
  readonly escrowFindings: readonly EscrowFinding[];
  /** Inconsistencies of the evidence that no signature attributes to a member. */
  readonly unattributedFindings: readonly UnattributedFinding[];
  /**
   * The rounds of the evidence that the verifier could read, as the evidence
   * records them: who was absent and who was still pending when each ended.
   * None for an evidence that records none.
   */
  readonly attendance: readonly RoundAttendance[];
  readonly recompute: {
    /** True when Merge over the accepted views and D aborts. */
    readonly mergeAborted: boolean;
    readonly mergeAbortKind: string | null;
    readonly mergeAbortKeys: readonly string[];
    /** The reproducible c*; null when the merge aborts. */
    readonly expectedCDigest: string | null;
    readonly expectedView: ConsolidatedView | null;
    /**
     * The reproducible d*, root of the tree of the plan's transactions;
     * null when the view or the plan cannot be recomputed.
     */
    readonly expectedDStar: string | null;
    /** The number of the plan's transactions; null like the digest. */
    readonly expectedPlanSize: number | null;
    /** The checkpoint after the last layer of the plan; null like the digest. */
    readonly expectedFinalCheckpoint: string | null;
    readonly conflicts: readonly Conflict[];
  };
}

/**
 * Typed failure for a structurally impossible evidence bundle (missing or
 * non-array artifact collections, impossible commit/c* fields). The judge
 * fails closed with this error instead of leaking a raw TypeError.
 */
export class AresJudgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresJudgeError";
  }
}

/**
 * The labels the verifier blames a member under, one per violation. The
 * blame accumulator takes no other label, so this is the complete list of
 * what the verifier can name a member for.
 */
export const BLAME_LABELS = {
  agreementRecordNotSigned: "agreement-record-not-signed",
  agreementRecordNotSignedByLeader: "agreement-record-not-signed-by-leader",
  agreementRecordSignatureInvalid: "agreement-record-signature-invalid",
  approvalWithoutEndorsement: "approval-without-endorsement",
  checkpointBeyondPlan: "checkpoint-beyond-plan",
  checkpointNotSignedByLeader: "checkpoint-not-signed-by-leader",
  checkpointPlanMismatch: "checkpoint-plan-mismatch",
  checkpointLayerMismatch: "checkpoint-layer-mismatch",
  checkpointWithoutComputablePlan: "checkpoint-without-computable-plan",
  checkpointWithoutConsolidatedView: "checkpoint-without-consolidated-view",
  claimedEndorsementInvalidCstar: "claimed-endorsement-invalid-cstar",
  claimedQuorumDoesNotRecompute: "claimed-quorum-does-not-recompute",
  commitRecordMismatch: "commit-record-mismatch",
  doubleEndorsedConflictDecision: "double-endorsed-conflict-decision",
  duplicateCheckpoint: "duplicate-checkpoint",
  endorsedDecisionOutsideAcceptedViews:
    "endorsed-decision-outside-accepted-views",
  endorsedDecisionWrongConfig: "endorsed-decision-wrong-config",
  endorsedDigestMismatchCstar: "endorsed-digest-mismatch-cstar",
  endorsedNonRecomputableConfig: "endorsed-non-recomputable-config",
  endorsedUnreproducibleCstar: "endorsed-unreproducible-cstar",
  invalidCheckpoint: "invalid-checkpoint",
  invalidConfigEndorsement: "invalid-config-endorsement",
  invalidDecisionEndorsement: "invalid-decision-endorsement",
  malformedCheckpointRecord: "malformed-checkpoint-record",
  malformedDecisionRecord: "malformed-decision-record",
  malformedRejectedViewRecord: "malformed-rejected-view-record",
  memberEquivocation: "member-equivocation",
  planDigestMismatch: "plan-digest-mismatch",
  planEndorsementInvalid: "plan-endorsement-invalid",
} as const;

/** A label of {@link BLAME_LABELS}. */
export type BlameLabel = (typeof BLAME_LABELS)[keyof typeof BLAME_LABELS];

/** A view the verifier rejected, named under the reason of its rejection. */
export type ViewBlameLabel = `submitted-invalid-view:${ViewRejectionReason}`;

class BlameAccumulator {
  private readonly entries = new Map<string, string[]>();

  /** Records a violation against a member, once however many artifacts show it. */
  public blame(memberId: string, violation: BlameLabel | ViewBlameLabel): void {
    const existing = this.entries.get(memberId) ?? [];
    if (!existing.includes(violation)) {
      existing.push(violation);
    }
    this.entries.set(memberId, existing);
  }

  public snapshot(): readonly BlameEntry[] {
    return [...this.entries.entries()]
      .map(([memberId, violations]) => ({ memberId, violations }))
      .sort((a, b) =>
        a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0,
      );
  }
}

/**
 * Structural validation of the evidence bundle. Checks only what the
 * re-verification needs to not crash: collection shapes, digest fields,
 * per-artifact types. Malformed INDIVIDUAL artifacts (views, endorsements,
 * decision records) are not rejected here - the judge treats them as
 * rejected/blamed artifacts instead.
 */
function validateBundleShape(evidence: EvidenceBundle): void {
  if (evidence === null || typeof evidence !== "object") {
    throw new AresJudgeError("evidence bundle is not an object");
  }
  if (evidence.config === null || typeof evidence.config !== "object") {
    throw new AresJudgeError("evidence.config is missing");
  }
  if (
    !Array.isArray(evidence.config.committee) ||
    !Array.isArray(evidence.config.scope)
  ) {
    throw new AresJudgeError(
      "evidence.config must carry committee and scope arrays",
    );
  }
  if (!isDigestHex(evidence.cfgDigest)) {
    throw new AresJudgeError("evidence.cfgDigest must be a 32-byte hex string");
  }
  const arrayFields: ReadonlyArray<[unknown, string]> = [
    [evidence.configEndorsements, "configEndorsements"],
    [evidence.acceptedViews, "acceptedViews"],
    [evidence.rejectedViews, "rejectedViews"],
    [evidence.decisions, "decisions"],
    [evidence.failedDecisions, "failedDecisions"],
    [evidence.cStarEndorsements, "cStarEndorsements"],
    [evidence.dStarEndorsements, "dStarEndorsements"],
    [evidence.approvals, "approvals"],
    [evidence.checkpoints, "checkpoints"],
    [evidence.trace, "trace"],
  ];
  for (const [value, name] of arrayFields) {
    if (!Array.isArray(value)) {
      throw new AresJudgeError(`evidence.${name} must be an array`);
    }
  }
  if (
    evidence.attendance !== undefined &&
    !Array.isArray(evidence.attendance)
  ) {
    throw new AresJudgeError(
      "evidence.attendance must be an array when it is present",
    );
  }
  if (
    evidence.sourceLedgerCommitment === null ||
    typeof evidence.sourceLedgerCommitment !== "object" ||
    !Array.isArray(evidence.sourceLedgerCommitment.committedStateRoots)
  ) {
    throw new AresJudgeError(
      "evidence.sourceLedgerCommitment must carry a committedStateRoots array",
    );
  }
  for (const [value, name] of [
    [evidence.cStarDigest, "cStarDigest"],
    [evidence.dStarDigest, "dStarDigest"],
  ] as const) {
    if (value !== null && !isDigestHex(value)) {
      throw new AresJudgeError(
        `evidence.${name} must be null or a 32-byte hex string`,
      );
    }
  }
  if (
    evidence.consolidatedView !== null &&
    (typeof evidence.consolidatedView !== "object" ||
      !Array.isArray(evidence.consolidatedView.entries))
  ) {
    throw new AresJudgeError(
      "evidence.consolidatedView must be null or carry an entries array",
    );
  }
  const agreement = evidence.agreement;
  if (
    agreement !== null &&
    (typeof agreement !== "object" ||
      typeof agreement.leaderId !== "string" ||
      !(agreement.signature instanceof Uint8Array))
  ) {
    throw new AresJudgeError(
      "evidence.agreement must be null or carry the member that signed the agreement record and its signature",
    );
  }
  const record = evidence.commitRecord;
  if (
    record !== null &&
    (typeof record !== "object" ||
      typeof record.cStar !== "string" ||
      typeof record.dStar !== "string" ||
      !Array.isArray(record.cStarEndorsements) ||
      !Array.isArray(record.dStarEndorsements) ||
      typeof record.finalCheckpoint !== "string")
  ) {
    throw new AresJudgeError(
      "evidence.commitRecord must be null or carry labels, two endorsement lists and a final checkpoint",
    );
  }
  const held = evidence.escrowCommitRecord;
  if (
    held !== null &&
    (typeof held !== "object" ||
      typeof held.cStar !== "string" ||
      typeof held.dStar !== "string" ||
      !Array.isArray(held.approvers) ||
      held.approvers.some((approver) => typeof approver !== "string") ||
      typeof held.transactionCount !== "number")
  ) {
    throw new AresJudgeError(
      "evidence.escrowCommitRecord must be null or carry labels, approvers and a transaction count",
    );
  }
}

/**
 * The blame entry of an artifact that no key of the committee signs. A
 * signature that does not verify names whom anyone could have named:
 * blaming the member such an artifact names would accuse a correct member
 * on forged evidence (Theorem 3: the verifier names faulty members only).
 */
const NOBODY = "<unattributable>";

/** The member a signature over `digest` is attributable to, or nobody. */
function signedBy(
  memberId: unknown,
  digest: string,
  signature: unknown,
  keyring: PublicKeyring,
): string {
  if (typeof memberId !== "string" || !(signature instanceof Uint8Array)) {
    return NOBODY;
  }
  const publicKey = keyring[memberId];
  if (publicKey === undefined) {
    return NOBODY;
  }
  return verifyDigestHex(digest, signature, publicKey) ? memberId : NOBODY;
}

/**
 * The member an endorsement of `digest` is attributable to in the run of
 * the evidence, or nobody: it signs the endorsement message of that run.
 */
function endorsementSignedBy(
  endorsement: Endorsement,
  digest: string,
  evidence: EvidenceBundle,
  keyring: PublicKeyring,
): string {
  return signedBy(
    endorsement.memberId,
    endorsementDigest(evidence.cfgDigest, digest),
    endorsement.signature,
    keyring,
  );
}

/** What a checkpoint record commits to; what its recorder signs. */
export function checkpointRecordDigest(record: {
  readonly index: number;
  readonly layerDigest: string;
  readonly processedPrefixDigest: string;
  readonly dStar: string;
}): string {
  return keccak256Hex({
    index: record.index,
    layerDigest: record.layerDigest,
    processedPrefixDigest: record.processedPrefixDigest,
    dStar: record.dStar,
  });
}

function isEndorsementShape(value: unknown): value is Endorsement {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Endorsement).memberId === "string" &&
    (value as Endorsement).signature instanceof Uint8Array
  );
}

/**
 * The judge: re-executes every verification check of the protocol over the
 * evidence bundle and the public keys. Pure: reads its inputs only.
 * Throws {@link AresJudgeError} when the bundle shape is impossible.
 *
 * The views are re-verified in the proof format of the evidence's
 * configuration. Under "notarization" the entries verify under the notary's
 * public key, `notaryPublicKey` - the third input, after the keys of the
 * members and the readers. A format the package does not implement, or a
 * notarization without a usable key, is refused with the typed
 * {@link AresConfigError} before any view is judged: every view would fail
 * then, and blaming its signer would accuse members for what the judge
 * itself lacks.
 */
export function judgeReport(
  evidence: EvidenceBundle,
  keyring: PublicKeyring,
  notaryPublicKey?: Uint8Array,
): JudgeReport {
  validateBundleShape(evidence);
  const cfg: AresConfig = evidence.config;
  assertProofVerifiable(proofFormatOf(cfg), notaryPublicKey);
  // The batches the checkpoints are checked against are cut by the batch
  // size of the configuration: one that is not a power of two is refused
  // here, typed, before any checkpoint is judged.
  stageBatchSizeOf(cfg);

  const blame = new BlameAccumulator();
  const quorum = cfg.endorsementQuorumSize;
  const committee = new Set<string>(cfg.committee);
  // The leader is the first of the committee; nobody when the evidence
  // names none.
  const leader: string = cfg.committee[0] ?? NOBODY;
  const committed = evidence.commitRecord !== null;
  const unattributedFindings: UnattributedFinding[] = [];
  /** Records an inconsistency of the evidence that no signature attributes to a member. */
  const findAgainstNobody = (violation: string, detail: string): void => {
    if (
      !unattributedFindings.some(
        (finding) =>
          finding.violation === violation && finding.detail === detail,
      )
    ) {
      unattributedFindings.push({ violation, detail });
    }
  };

  // ---- Configuration binding (Invariant 1) --------------------------------
  const cfgDigestMatches = evidence.cfgDigest === digestConfig(cfg);
  if (!cfgDigestMatches) {
    // The bundle itself is inconsistent: every member that endorsed the
    // stated cfgDigest endorsed a digest that does not recompute.
    for (const endorsement of evidence.configEndorsements) {
      if (isEndorsementShape(endorsement)) {
        blame.blame(
          endorsementSignedBy(
            endorsement,
            evidence.cfgDigest,
            evidence,
            keyring,
          ),
          BLAME_LABELS.endorsedNonRecomputableConfig,
        );
      }
    }
  }

  // ---- Views: full re-verification of every submitted view ----------------
  // Structural screen first: a malformed artifact is rejected and blamed
  // WITHOUT entering digest recomputation, which it could crash.
  const allViews: SignedView[] = [...evidence.acceptedViews];
  for (const record of evidence.rejectedViews) {
    if (
      record !== null &&
      typeof record === "object" &&
      (record as RejectedViewRecord).view !== undefined
    ) {
      allViews.push((record as RejectedViewRecord).view);
    } else {
      blame.blame("<unattributable>", BLAME_LABELS.malformedRejectedViewRecord);
    }
  }
  const screenableViews: SignedView[] = [];
  for (const view of allViews) {
    const structure = validateSignedViewStructure(view);
    if (!structure.ok) {
      // Malformed entries under a header the reader's key signed are the
      // reader's; a view that cannot be read, or that no key signs, is
      // nobody's.
      blame.blame(
        viewSigner(view, keyring),
        "submitted-invalid-view:malformed-view",
      );
    } else {
      screenableViews.push(view);
    }
  }
  const signedHeaderDigestsByReader = new Map<string, Set<string>>();
  for (const view of canonicalViewOrder(screenableViews)) {
    // Every published view is judged on its own content, whatever else its
    // reader published: a second view of a reader is its equivocation
    // (flagged below), not a reason to skip its checks. The entries are
    // verified in the proof format of the configuration.
    const acceptance = acceptSignedView(
      view,
      cfg,
      evidence.sourceLedgerCommitment,
      keyring,
      notaryPublicKey,
    );
    if (!acceptance.accepted) {
      blame.blame(
        viewSigner(view, keyring),
        `submitted-invalid-view:${acceptance.reason}`,
      );
    }
    const signer = viewSigner(view, keyring);
    if (signer !== NOBODY) {
      const digests = signedHeaderDigestsByReader.get(signer) ?? new Set();
      digests.add(viewHeaderDigest(view.header));
      signedHeaderDigestsByReader.set(signer, digests);
    }
  }
  // Member equivocation: one member signing two distinct headers for the
  // same run, whoever the headers name. Only headers a key of the keyring
  // signs count: an unsigned or unreadable header is nobody's doing.
  for (const [readerId, digests] of signedHeaderDigestsByReader) {
    if (digests.size > 1) {
      blame.blame(readerId, BLAME_LABELS.memberEquivocation);
    }
  }

  // ---- Agreement endorsements P (Algorithm 1) -----------------------------
  const cfgEvaluation = evaluateEndorsements(
    evidence.cfgDigest,
    evidence.cfgDigest,
    evidence.configEndorsements.filter(isEndorsementShape),
    keyring,
    quorum,
    committee,
  );
  cfgEvaluation.invalid.forEach(() =>
    blame.blame(NOBODY, BLAME_LABELS.invalidConfigEndorsement),
  );
  // Endorsement discipline (Invariant 4) constrains ADOPTED artifacts. A run
  // that never reached commit adopted nothing: a quorum that never formed is
  // the legal abort fallback (Definition 7 quantifies A/S/C/F over committed
  // runs), so discipline is vacuously satisfied there.
  let endorsementDiscipline =
    cfgDigestMatches && (committed ? cfgEvaluation.quorumMet : true);
  /** !A(sigma): no agreement violation so far. */
  let agreement = true;
  // The leader signs the agreement record, (cfg, P), and publishes it once.
  // Without that signature the evidence holds endorsements, not an
  // agreement: a committed run cannot stand on it. A signature no key of the
  // committee verifies is nobody's doing; one that another member's key
  // verifies is that member's.
  const agreementSignature = evidence.agreement;
  /** Who signed the agreement record, as its signature shows; nobody when the evidence holds none or no key verifies. */
  let agreementSigner: string = NOBODY;
  if (agreementSignature === null) {
    if (committed) {
      blame.blame(NOBODY, BLAME_LABELS.agreementRecordNotSigned);
      agreement = false;
    }
  } else {
    agreementSigner = signedBy(
      agreementSignature.leaderId,
      agreementRecordDigest(evidence.cfgDigest, evidence.configEndorsements),
      agreementSignature.signature,
      keyring,
    );
    if (agreementSigner === NOBODY) {
      blame.blame(NOBODY, BLAME_LABELS.agreementRecordSignatureInvalid);
      agreement = false;
    } else if (agreementSigner !== leader) {
      blame.blame(
        agreementSigner,
        BLAME_LABELS.agreementRecordNotSignedByLeader,
      );
      agreement = false;
    }
  }
  // The members of the agreement record are the committee of the run: the
  // only ones whose views the log takes, and the ones every later quorum is
  // counted over.
  const agreedMembers = new Set(
    cfgEvaluation.valid.map((endorsement) => endorsement.memberId),
  );
  if (agreementSigner !== NOBODY && !agreedMembers.has(agreementSigner)) {
    // The run stood on an agreement record that a member outside the record
    // signed: that member agreed to no configuration of this run. Nobody is
    // accused: a member missing from the evidence proves nothing.
    findAgainstNobody(
      "leader-outside-agreement",
      `${agreementSigner} signed the agreement record, and is not in the agreement record`,
    );
    agreement = false;
  }
  /**
   * The endorsements of `digest` that can count: those of the members of
   * the agreement record. One that a member outside the record signed is
   * reported as a finding against nobody and left out: the member agreed to
   * no configuration of this run, so nothing it signs in it is evaluated,
   * counted or held against it. One that no key of its member verifies
   * stays where it was: it binds nobody, as any invalid endorsement does.
   */
  const endorsementsOfTheRecord = (
    endorsements: readonly Endorsement[],
    digest: string | null,
    of: string,
  ): readonly Endorsement[] => {
    const counted: Endorsement[] = [];
    for (const endorsement of endorsements) {
      if (
        !isEndorsementShape(endorsement) ||
        digest === null ||
        agreedMembers.has(endorsement.memberId) ||
        endorsementSignedBy(endorsement, digest, evidence, keyring) !==
          endorsement.memberId
      ) {
        counted.push(endorsement);
        continue;
      }
      findAgainstNobody(
        "endorser-outside-agreement",
        `${endorsement.memberId} is not in the agreement record, and its key signs an endorsement of ${of}`,
      );
    }
    return counted;
  };
  // A readable view that a key outside the record signs was published
  // outside the agreement: it is nobody's to blame (an endorsement missing
  // from the evidence proves nothing), and a view of the sort must never
  // have been merged.
  for (const view of screenableViews) {
    const signer = viewSigner(view, keyring);
    if (signer !== NOBODY && !agreedMembers.has(signer)) {
      findAgainstNobody(
        "reader-outside-agreement",
        `${signer} is not in the agreement record, and its key signs a view`,
      );
      if (evidence.acceptedViews.includes(view)) {
        agreement = false;
      }
    }
  }

  // ---- Decision records D (Invariant 3 + 4) -------------------------------
  const conflicts = detectConflicts(evidence.acceptedViews);
  const candidateValuesByKey = new Map<string, readonly ConflictCandidate[]>();
  for (const conflict of conflicts) {
    candidateValuesByKey.set(conflict.key, conflict.candidates);
  }
  /** The endorsements of a decision record that can count: those of the members of the agreement record. */
  const decisionEndorsementsOfTheRecord = (
    record: DecisionRecord,
    endorsements: readonly Endorsement[],
  ): readonly Endorsement[] =>
    endorsementsOfTheRecord(
      endorsements,
      safeDecisionRecordDigest(record),
      "a decision record",
    );
  // Definition 8: two distinct endorsed decision records for the same
  // conflict are a minimally inconsistent witness. The members at fault are
  // those whose signatures verify over EVERY distinct record: only they
  // provably endorsed two different decisions for one conflict. A member
  // that signed one record and not the other endorsed one decision, which
  // is its right; it is never blamed for a record it did not sign.
  const quorumMetDecisions = evidence.decisions
    .filter(isEndorsedDecisionShape)
    .filter((endorsed) => endorsed.quorumMet);
  const endorsersByRecord = new Map<string, Set<string>>();
  for (const endorsed of quorumMetDecisions) {
    const digest = safeDecisionRecordDigest(endorsed.record);
    const endorsers = endorsersByRecord.get(digest) ?? new Set<string>();
    for (const endorsement of evaluateEndorsements(
      evidence.cfgDigest,
      digest,
      decisionEndorsementsOfTheRecord(endorsed.record, endorsed.endorsements),
      keyring,
      quorum,
      agreedMembers,
    ).valid) {
      endorsers.add(endorsement.memberId);
    }
    endorsersByRecord.set(digest, endorsers);
  }
  const recordsByConflict = new Map<string, string[]>();
  for (const endorsed of quorumMetDecisions) {
    const digests = recordsByConflict.get(endorsed.record.conflictKey) ?? [];
    const digest = safeDecisionRecordDigest(endorsed.record);
    if (!digests.includes(digest)) {
      digests.push(digest);
    }
    recordsByConflict.set(endorsed.record.conflictKey, digests);
  }
  for (const digests of recordsByConflict.values()) {
    if (digests.length <= 1) {
      continue;
    }
    endorsementDiscipline = false;
    const [first, ...others] = digests;
    let doubleEndorsers = new Set<string>(
      endorsersByRecord.get(first ?? "") ?? [],
    );
    for (const digest of others) {
      const endorsers = endorsersByRecord.get(digest) ?? new Set<string>();
      doubleEndorsers = new Set(
        [...doubleEndorsers].filter((memberId) => endorsers.has(memberId)),
      );
    }
    for (const memberId of doubleEndorsers) {
      blame.blame(memberId, BLAME_LABELS.doubleEndorsedConflictDecision);
    }
  }
  // The records the merge may resolve a conflict with.
  const endorsedRecords: DecisionRecord[] = [];
  for (const endorsed of [...evidence.decisions, ...evidence.failedDecisions]) {
    if (!isEndorsedDecisionShape(endorsed)) {
      endorsementDiscipline = false;
      continue;
    }
    const record = endorsed.record;
    const recordShapeOk = isDecisionRecordShape(record);
    if (!recordShapeOk) {
      // A decision record that cannot even be digested is evidence tampering.
      endorsementDiscipline = false;
      for (const endorsement of endorsed.endorsements) {
        if (isEndorsementShape(endorsement)) {
          blame.blame(NOBODY, BLAME_LABELS.malformedDecisionRecord);
        }
      }
      continue;
    }
    const evaluation = evaluateEndorsements(
      evidence.cfgDigest,
      safeDecisionRecordDigest(record),
      decisionEndorsementsOfTheRecord(record, endorsed.endorsements),
      keyring,
      quorum,
      agreedMembers,
    );
    evaluation.invalid.forEach(() =>
      blame.blame(NOBODY, BLAME_LABELS.invalidDecisionEndorsement),
    );
    if (record.cfgDigest !== evidence.cfgDigest) {
      // Only a signature that verifies over the record itself binds a
      // member to a decision taken under another configuration.
      for (const endorsement of evaluation.valid) {
        blame.blame(
          endorsement.memberId,
          BLAME_LABELS.endorsedDecisionWrongConfig,
        );
      }
    }
    // A decision may only choose among candidates of the accepted views.
    const candidates = candidateValuesByKey.get(record.conflictKey) ?? [];
    const insideAcceptedViews = candidates.some(
      (candidate) =>
        candidate.readerId === record.chosenReaderId &&
        candidate.value === record.chosenValue,
    );
    if (!insideAcceptedViews) {
      for (const endorsement of evaluation.valid) {
        blame.blame(
          endorsement.memberId,
          BLAME_LABELS.endorsedDecisionOutsideAcceptedViews,
        );
      }
    }
    // A record resolves a conflict only with a quorum that re-verifies over
    // its own digest. One that claims a quorum the signatures do not back
    // is what its signers have to answer for.
    const carriesQuorum = endorsed.quorumMet && evaluation.quorumMet;
    if (endorsed.quorumMet && !evaluation.quorumMet) {
      for (const endorsement of evaluation.valid) {
        blame.blame(
          endorsement.memberId,
          BLAME_LABELS.claimedQuorumDoesNotRecompute,
        );
      }
      endorsementDiscipline = false;
    }
    if (evidence.decisions.includes(endorsed) && !carriesQuorum) {
      // A record the consolidation took into D without the quorum.
      endorsementDiscipline = false;
    }
    if (carriesQuorum) {
      endorsedRecords.push(record);
    }
  }

  // ---- Recompute the deterministic Merge (Invariant 3) --------------------
  let expectedView: ConsolidatedView | null = null;
  let mergeAborted = false;
  let mergeAbortKind: string | null = null;
  let mergeAbortKeys: readonly string[] = [];
  try {
    expectedView = mergeViews({
      acceptedViews: evidence.acceptedViews,
      cfg,
      decisions: endorsedRecords,
    });
  } catch (error) {
    if (error instanceof MergeAbortedError) {
      mergeAborted = true;
      mergeAbortKind = error.kind;
      mergeAbortKeys = error.keys;
    } else {
      throw error;
    }
  }
  const expectedCDigest = expectedView === null ? null : expectedView.digest;

  // ---- Recompute the plan and its digest d* (Invariant 4) ----------------
  // The plan is a deterministic function of V* and the configuration, and
  // d* the root of the tree of its transactions. Its batches, in staging
  // order, are what the checkpoints are checked against.
  let plan: MigrationPlan | null = null;
  let units: readonly StagingUnit[] = [];
  if (expectedView !== null) {
    try {
      plan = buildPlanWithDigest(expectedView, cfg);
      units = stagingUnitsOf(plan, cfg);
    } catch (error) {
      if (!(error instanceof AresPlanError)) {
        throw error;
      }
      // An uncomputable plan (e.g. an unimplemented granularity) is a
      // configuration failure, not member misbehavior: d* cannot be
      // recomputed, and Invariant 5 is checked against that below.
      plan = null;
      units = [];
    }
  }
  const expectedDStar =
    plan === null ? null : digestOfEscrowLabel(plan.tree.root);
  const expectedPlanSize = plan === null ? null : plan.tree.leafCount;
  // The checkpoints of the plan in staging order, each the digest of the one
  // before it and of its batch: what the checkpoints of the evidence must
  // equal. The chain starts at the c* the evidence states, the one the run
  // chained its checkpoints from. It is computed once: one hash a batch.
  const chainFrom = (cStarDigest: string): readonly string[] =>
    checkpointChainOf(units, cStarDigest);
  const checkpointChain =
    plan !== null && evidence.cStarDigest !== null
      ? chainFrom(evidence.cStarDigest)
      : null;
  // The plan's final checkpoint is the last link of the chain of the c* that
  // recomputes: the chain above whenever that c* is the one the evidence
  // states.
  const expectedFinalCheckpoint =
    plan === null || expectedCDigest === null
      ? null
      : checkpointChain !== null && evidence.cStarDigest === expectedCDigest
        ? checkpointChain[checkpointChain.length - 1]
        : chainFrom(expectedCDigest)[units.length];

  // ---- Endorsements of c* (Invariant 4) -----------------------------------
  // The member that drives Migration: it prepares the escrow and submits the
  // commit, so the commit record is its statement.
  const escrowFindings: EscrowFinding[] = [];
  const findAgainstEscrow = (
    violation: EscrowViolationName,
    detail: string,
  ): void => {
    escrowFindings.push({ violation, detail });
    // A commit the escrow had to refuse breaks agreement; it is the
    // escrow's doing, so no member is blamed for it.
    agreement = false;
  };
  /**
   * Checks one endorsement list the commit record carries against the
   * endorsers of its digest, the members of the agreement record. An entry
   * that does not verify names whom anyone could have named: it binds
   * nobody. One a member outside the record signed counts for nothing, here
   * as in the round. Returns false - and breaks endorsement discipline -
   * when the list is not exactly the distinct valid endorsers.
   */
  const carriesExactly = (
    carried: readonly Endorsement[],
    digest: string,
    of: string,
    endorsers: ReadonlySet<string>,
    violation: BlameLabel,
  ): boolean => {
    const validCarried = new Set<string>();
    let holds = true;
    for (const entry of carried) {
      const shaped = isEndorsementShape(entry);
      if (
        shaped &&
        !agreedMembers.has(entry.memberId) &&
        endorsementSignedBy(entry, digest, evidence, keyring) === entry.memberId
      ) {
        // The list is not exactly the endorsers': nobody signs the record,
        // so nobody is blamed for it.
        findAgainstNobody(
          "endorser-outside-agreement",
          `${entry.memberId} is not in the agreement record, and its key signs an endorsement of ${of}`,
        );
        holds = false;
        continue;
      }
      const validEntry =
        shaped &&
        !validCarried.has(entry.memberId) &&
        evaluateEndorsements(
          evidence.cfgDigest,
          digest,
          [entry],
          keyring,
          quorum,
          agreedMembers,
        ).valid.length === 1;
      if (validEntry) {
        validCarried.add(entry.memberId);
      } else {
        // An endorsement that does not verify over the digest names whom
        // anyone could have named.
        blame.blame(NOBODY, violation);
        holds = false;
      }
    }
    if (!sameMembers(validCarried, endorsers)) {
      holds = false;
    }
    if (!holds) {
      endorsementDiscipline = false;
    }
    return holds;
  };
  let validCStarEndorsers = new Set<string>();
  // The endorsements of c* that can count: those of the agreement record.
  const cStarOfTheRecord = endorsementsOfTheRecord(
    evidence.cStarEndorsements,
    evidence.cStarDigest,
    "c*",
  );
  // The members whose endorsement of the c* the evidence states verifies.
  // An approval is checked against it: a member approved the pair the
  // evidence names, and what it signed for that pair is what counts,
  // whatever the merge reproduces from the rest of the evidence.
  const statedCStarEndorsers = new Set(
    evidence.cStarDigest === null
      ? []
      : evaluateEndorsements(
          evidence.cfgDigest,
          evidence.cStarDigest,
          cStarOfTheRecord,
          keyring,
          quorum,
          agreedMembers,
        ).valid.map((endorsement) => endorsement.memberId),
  );
  if (expectedCDigest === null) {
    // The reproducible consolidation aborts. When it aborts because a
    // conflict stayed unresolved, a c* endorsement endorses a digest no
    // correct member produces, and its signers answer for it. For any other
    // abort (evidence without the views or the coverage to merge) nobody is
    // blamed: truncated evidence is not a member's doing.
    if (mergeAbortKind === "unresolved-conflict") {
      for (const endorsement of cStarOfTheRecord) {
        if (isEndorsementShape(endorsement)) {
          blame.blame(
            endorsementSignedBy(
              endorsement,
              evidence.cStarDigest ?? "",
              evidence,
              keyring,
            ),
            BLAME_LABELS.endorsedUnreproducibleCstar,
          );
        }
      }
    } else if (evidence.cStarEndorsements.length > 0) {
      findAgainstNobody(
        BLAME_LABELS.endorsedUnreproducibleCstar,
        `the merge aborts (${String(mergeAbortKind)}) while ${evidence.cStarEndorsements.length} endorsements of c* are recorded`,
      );
    }
    if (committed) {
      agreement = false;
      endorsementDiscipline = false;
    }
  } else {
    const cStarEvaluation = evaluateEndorsements(
      evidence.cfgDigest,
      expectedCDigest,
      cStarOfTheRecord,
      keyring,
      quorum,
      agreedMembers,
    );
    for (const endorsement of cStarEvaluation.invalid) {
      // An endorsement that verifies over the stated c*, a digest the merge
      // does not reproduce, binds its signer; one that verifies over nothing
      // binds nobody.
      blame.blame(
        endorsementSignedBy(
          endorsement,
          evidence.cStarDigest ?? "",
          evidence,
          keyring,
        ),
        BLAME_LABELS.endorsedDigestMismatchCstar,
      );
    }
    validCStarEndorsers = new Set(
      cStarEvaluation.valid.map((endorsement) => endorsement.memberId),
    );
    if (committed && !cStarEvaluation.quorumMet) {
      endorsementDiscipline = false;
      agreement = false;
    }
  }

  // ---- Endorsements of d* (Invariant 4) -----------------------------------
  // A member moves to migrating on Q_e signatures on d* as well as on c*,
  // and d* must be the digest of the plan that V* determines.
  const dStarEndorsed = evidence.dStarDigest;
  let validDStarEndorsers = new Set<string>();
  if (dStarEndorsed === null) {
    // No digest was endorsed: a d* endorsement endorses nothing.
    for (const endorsement of evidence.dStarEndorsements) {
      if (isEndorsementShape(endorsement)) {
        // The shape is what makes the endorsement an artifact; the invalid
        // signature makes it nobody's.
        blame.blame(NOBODY, BLAME_LABELS.planEndorsementInvalid);
      }
    }
    if (committed) {
      agreement = false;
      endorsementDiscipline = false;
    }
  } else {
    // The endorsements of d* that can count: those of the agreement record.
    const dStarOfTheRecord = endorsementsOfTheRecord(
      evidence.dStarEndorsements,
      dStarEndorsed,
      "d*",
    );
    const dStarEvaluation = evaluateEndorsements(
      evidence.cfgDigest,
      dStarEndorsed,
      dStarOfTheRecord,
      keyring,
      quorum,
      agreedMembers,
    );
    dStarEvaluation.invalid.forEach(() =>
      blame.blame(NOBODY, BLAME_LABELS.planEndorsementInvalid),
    );
    validDStarEndorsers = new Set(
      dStarEvaluation.valid.map((endorsement) => endorsement.memberId),
    );
    if (expectedDStar !== null && dStarEndorsed !== expectedDStar) {
      // The endorsed d* is not the digest of the plan that V* determines:
      // its valid endorsers signed for a plan that is not the view's.
      agreement = false;
      endorsementDiscipline = false;
      for (const memberId of validDStarEndorsers) {
        blame.blame(memberId, BLAME_LABELS.planDigestMismatch);
      }
    }
    if (committed && !dStarEvaluation.quorumMet) {
      endorsementDiscipline = false;
      agreement = false;
    }
  }

  // ---- Commit record vs. the endorsed pair and the escrow's record ---------
  let soundness = true;
  let completeness = true;
  let fairness = true;
  if (evidence.commitRecord !== null) {
    const record: CommitRecord = evidence.commitRecord;
    // Missing evidence is not sound: without the escrow's record and the
    // final state, nothing shows what the commit delivered.
    if (
      evidence.escrowCommitRecord === null ||
      evidence.finalTargetState === null
    ) {
      soundness = false;
      completeness = false;
      fairness = false;
    }
    // Invariant 4: the record carries E* and E_d - exactly the distinct
    // valid endorsers of the reproducible c*, and of the endorsed d*, among
    // the members of the agreement record. An entry of a list that does not
    // verify binds nobody; a list that is not exactly the endorsers' is a
    // record that misstates what was endorsed.
    if (expectedCDigest !== null) {
      agreement =
        carriesExactly(
          record.cStarEndorsements,
          expectedCDigest,
          "c*",
          validCStarEndorsers,
          BLAME_LABELS.claimedEndorsementInvalidCstar,
        ) && agreement;
    }
    if (dStarEndorsed !== null) {
      agreement =
        carriesExactly(
          record.dStarEndorsements,
          dStarEndorsed,
          "d*",
          validDStarEndorsers,
          BLAME_LABELS.planEndorsementInvalid,
        ) && agreement;
    }
    if (
      expectedCDigest === null ||
      digestOfEscrowLabel(record.cStar) !== expectedCDigest
    ) {
      // Committed a digest that the deterministic Merge cannot reproduce.
      agreement = false;
      completeness = expectedCDigest !== null;
    }

    // The record must name the endorsed pair and the plan's final checkpoint.
    const recordNamesEndorsedPair =
      evidence.cStarDigest !== null &&
      dStarEndorsed !== null &&
      digestOfEscrowLabel(record.cStar) === evidence.cStarDigest &&
      digestOfEscrowLabel(record.dStar) === dStarEndorsed;
    const checkpointExpected =
      expectedFinalCheckpoint ?? lastCheckpointDigest(evidence.checkpoints);

    // What the escrow holds must be the record the writers submitted: the
    // same labels, and the plan's number of transactions. And a commit may
    // only have executed on approvals the rules accept, each signed by the
    // member that gave it, the quorum of them among the members of the
    // agreement record.
    const held = evidence.escrowCommitRecord;
    let escrowHoldsTheRecord = false;
    if (held !== null) {
      escrowHoldsTheRecord =
        held.cStar === record.cStar &&
        held.dStar === record.dStar &&
        (expectedPlanSize === null ||
          held.transactionCount === expectedPlanSize);
      const recorded = new Set<string>();
      /** The approvals that count toward the quorum: a member of the agreement record, that its key signed. */
      let attributed = 0;
      for (const approver of held.approvers) {
        if (!committee.has(approver)) {
          findAgainstEscrow(
            "not-a-member",
            `${approver} approved the pair without being a member of the committee`,
          );
        } else if (recorded.has(approver)) {
          findAgainstEscrow(
            "already-approved",
            `${approver} is recorded twice among the approvals`,
          );
        } else {
          recorded.add(approver);
          if (!approvalIsSignedBy(evidence, approver, keyring)) {
            // A name in the approver list that no key signs as an approval
            // binds nobody: it is a finding, not a blame.
            findAgainstNobody(
              "approval-unattributed",
              `${approver} is recorded among the approvals, and no signature of ${approver} over the approval verifies`,
            );
            continue;
          }
          if (!agreedMembers.has(approver)) {
            // The approval is the member's own signed act on the escrow, but
            // the member is outside the agreement record: it agreed to no
            // configuration of this run, its approval counts for nothing,
            // and nobody is accused.
            findAgainstNobody(
              "approver-outside-agreement",
              `${approver} is recorded among the approvals, and is not in the agreement record`,
            );
            continue;
          }
          attributed += 1;
          if (
            !statedCStarEndorsers.has(approver) ||
            !validDStarEndorsers.has(approver)
          ) {
            // The approval is the member's own signed act on the escrow; an
            // endorsement it never gave is nobody else's to sign.
            blame.blame(approver, BLAME_LABELS.approvalWithoutEndorsement);
            endorsementDiscipline = false;
          }
        }
      }
      // Only an approval a member of the agreement record's key signed
      // counts toward the quorum.
      if (attributed < quorum) {
        findAgainstEscrow(
          "commit-without-quorum",
          `the escrow executed the commit on ${attributed} approvals of members of the agreement record that their keys signed, quorum ${quorum}`,
        );
      }
    }
    if (
      !recordNamesEndorsedPair ||
      (checkpointExpected !== null &&
        record.finalCheckpoint !== checkpointExpected) ||
      !escrowHoldsTheRecord
    ) {
      // The record is the writers' submission and the escrow's holding;
      // no member signs either, so the mismatch is nobody's to blame.
      blame.blame(NOBODY, BLAME_LABELS.commitRecordMismatch);
      agreement = false;
      endorsementDiscipline = false;
    }

    // The merge aborts on a view that lacks a scope key, so a recomputable
    // view covers the scope: completeness needs no check of its own here.
    if (expectedView !== null) {
      const targetState = evidence.finalTargetState;
      if (targetState !== null) {
        // Soundness: the target state equals the adopted view under the
        // identity map, as the migration granularity prescribes: under the
        // key id maps its key to, the value of the entry at packed and its
        // leaf digest at digest; at packed digest nothing until the user
        // claims the entry, and the value once it has.
        const granularity = configuredGranularityOf(cfg);
        if (granularity === "full") {
          // A level the package does not implement leaves the judge no
          // form to check the delivered state against: as missing evidence,
          // it is not sound, complete or fair.
          soundness = false;
          completeness = false;
          fairness = false;
        }
        for (const [layer, entry] of expectedView.entries.entries()) {
          if (granularity === "full") {
            break;
          }
          const key = targetKeyOf(cfg, entry.key);
          // Only an own entry of the delivered state counts: a key named
          // like a member of Object.prototype is never read off it.
          const migrated = Object.hasOwn(targetState, key)
            ? targetState[key]
            : undefined;
          const delivered = deliveredValueOf(
            { layer, key, value: entry.value },
            granularity,
          );
          const asPrescribed =
            granularity === "packed-digest"
              ? migrated === undefined || migrated === entry.value
              : migrated === delivered;
          if (!asPrescribed) {
            soundness = false;
          }
        }
        // Fairness: all-or-nothing under the identity map: no proper
        // non-empty subset of the scope may be the committed outcome. At
        // packed digest the claims of the users follow the run, so a subset
        // of them is no partial commit: that level is all-or-nothing by the
        // number of transactions the escrow records with its commit, which
        // is checked above.
        if (granularity !== "packed-digest") {
          const targetKeys = new Set(Object.keys(targetState));
          let missing = 0;
          for (const key of cfg.scope) {
            if (!targetKeys.has(targetKeyOf(cfg, key))) {
              missing += 1;
            }
          }
          if (missing > 0 && missing < cfg.scope.length) {
            fairness = false;
          }
        }
        // Soundness: nothing outside the scope may be committed. Scope
        // membership is checked once per target key: a set makes it a
        // constant time lookup instead of a scan of cfg.scope per key.
        const scope = new Set(cfg.scope.map((key) => targetKeyOf(cfg, key)));
        for (const key of Object.keys(targetState)) {
          if (!scope.has(key)) {
            soundness = false;
          }
        }
      }
    }
  }

  // ---- Checkpoints (Invariant 5) ------------------------------------------
  let checkpointIntegrity = true;
  const checkpoints = evidence.checkpoints.filter(isCheckpointShape);
  for (const record of evidence.checkpoints) {
    if (!isCheckpointShape(record)) {
      blame.blame("<unattributable>", BLAME_LABELS.malformedCheckpointRecord);
      checkpointIntegrity = false;
    }
  }
  // Exactly one checkpoint per batch index: a second one for an index is
  // its signer's, and fails integrity whoever signed the first.
  const indexes = new Set<number>();
  for (const record of checkpoints) {
    if (indexes.has(record.index)) {
      blame.blame(
        checkpointSigner(record, keyring),
        BLAME_LABELS.duplicateCheckpoint,
      );
      checkpointIntegrity = false;
    }
    indexes.add(record.index);
  }
  // The indexes are contiguous from the first batch: a gap is missing
  // evidence, and fails integrity.
  const sortedIndexes = [...indexes].sort((left, right) => left - right);
  if (sortedIndexes.some((index, position) => index !== position)) {
    checkpointIntegrity = false;
  }
  if (checkpointChain !== null) {
    // The plan recomputes and the evidence states a c*: the checkpoints have
    // a chain to be held to. A run that recorded no checkpoint and did not
    // commit never staged a batch: Invariant 5 quantifies over the
    // checkpoints of a run that did, and is vacuous for that one.
    const stagedAnything = checkpoints.length > 0 || committed;
    // The checkpoint a batch is checked through is the first recorded for
    // its index: a second one was named above as a duplicate. They are kept
    // by index, so that the pass over the batches stays linear.
    const firstByIndex = new Map<number, CheckpointRecord>();
    for (const record of checkpoints) {
      if (!firstByIndex.has(record.index)) {
        firstByIndex.set(record.index, record);
      }
    }
    /** The batches of the plan no checkpoint closes, in order. */
    const missing: number[] = [];
    /** The last batch of the plan that a checkpoint closes; none when no checkpoint does. */
    let lastRecorded = -1;
    for (const [position, batch] of units.entries()) {
      const record = firstByIndex.get(batch.index);
      if (record === undefined) {
        if (stagedAnything) {
          checkpointIntegrity = false;
        }
        missing.push(batch.index);
        continue;
      }
      lastRecorded = batch.index;
      // The link of the chain the batch closes: the digest of the checkpoint
      // before it and of the batch's own digest.
      const expectedCheckpoint = checkpointChain[position + 1];
      // A checkpoint names the batch it closes: the digest of its layer at
      // packed, the root of its block at digest and packed digest.
      if (record.layerDigest !== batch.digest) {
        blame.blame(
          checkpointSigner(record, keyring),
          BLAME_LABELS.checkpointLayerMismatch,
        );
        checkpointIntegrity = false;
      }
      if (record.processedPrefixDigest !== expectedCheckpoint) {
        blame.blame(
          checkpointSigner(record, keyring),
          BLAME_LABELS.invalidCheckpoint,
        );
        checkpointIntegrity = false;
      }
      // The checkpoint counts the batches of the plan the run endorsed.
      if (record.dStar !== evidence.dStarDigest) {
        blame.blame(
          checkpointSigner(record, keyring),
          BLAME_LABELS.checkpointPlanMismatch,
        );
        checkpointIntegrity = false;
      }
    }
    // The chain runs from the first batch with no link missing. A checkpoint
    // that does not start there, or that skips a batch before the last one
    // recorded, leaves a gap the chain cannot be followed across. The gap is
    // missing evidence, which no member signs: a finding against nobody. The
    // checkpoints after it are held to the chain the plan gives, as before it.
    const firstMissing = missing.find((index) => index < lastRecorded);
    if (firstMissing !== undefined) {
      checkpointIntegrity = false;
      findAgainstNobody(
        "checkpoint-gap",
        `no checkpoint closes batch ${firstMissing} while one closes batch ${lastRecorded} after it: the chain from c* is broken at that batch and cannot be followed across the gap`,
      );
    }
    const extraCheckpoints = checkpoints.filter(
      (checkpoint) => checkpoint.index >= units.length,
    );
    for (const record of extraCheckpoints) {
      blame.blame(
        checkpointSigner(record, keyring),
        BLAME_LABELS.checkpointBeyondPlan,
      );
      checkpointIntegrity = false;
    }
  } else if (checkpoints.length > 0) {
    // Without a recomputable plan there is nothing to check a checkpoint
    // against. An uncomputable plan (e.g. an unimplemented granularity)
    // is a configuration failure, not member misbehavior: Invariant 5 is
    // vacuous while no checkpoint was recorded, violated otherwise.
    const violation =
      expectedView !== null && evidence.cStarDigest !== null
        ? BLAME_LABELS.checkpointWithoutComputablePlan
        : BLAME_LABELS.checkpointWithoutConsolidatedView;
    for (const record of checkpoints) {
      blame.blame(checkpointSigner(record, keyring), violation);
    }
    checkpointIntegrity = false;
  }
  // A checkpoint is the leader's, whoever else's its content is right for:
  // one that no key of the committee signs, or that the key of another
  // member signs, fails under the name of its recorder, or nobody's.
  for (const record of checkpoints) {
    const signer = checkpointSigner(record, keyring);
    if (signer !== leader) {
      blame.blame(signer, BLAME_LABELS.checkpointNotSignedByLeader);
      checkpointIntegrity = false;
    }
  }
  // The evidence-bundle c* must equal the reproducible c* when present.
  if (
    evidence.cStarDigest !== null &&
    expectedCDigest !== null &&
    evidence.cStarDigest !== expectedCDigest
  ) {
    for (const endorsement of cStarOfTheRecord) {
      if (isEndorsementShape(endorsement)) {
        blame.blame(
          endorsementSignedBy(
            endorsement,
            evidence.cStarDigest ?? "",
            evidence,
            keyring,
          ),
          BLAME_LABELS.endorsedDigestMismatchCstar,
        );
      }
    }
    agreement = false;
  }

  // ---- The attendance of the rounds ----------------------------------------
  // Who was absent or still pending when a round ended is the run's own
  // record: no member signs it, and nobody is blamed for it. A member whose
  // call stayed silent may have crashed, and a member not called withheld
  // nothing; the evidence tells of neither, so each is a finding against
  // nobody, and the verdict counts the quorum over the record as it does
  // with or without them.
  for (const record of evidence.attendance ?? []) {
    if (!isRoundAttendanceShape(record)) {
      findAgainstNobody(
        "attendance-malformed",
        "the evidence carries a record of a round that cannot be read",
      );
      continue;
    }
    // How the round ended is part of what is said of a member left pending.
    const ending =
      record.ended === "quorum"
        ? "ended at its quorum"
        : record.ended === "budget"
          ? "ended on its budget"
          : record.ended === "aborted"
            ? "was ended by an abort"
            : "ended";
    for (const memberId of record.absent) {
      findAgainstNobody(
        "member-absent",
        `${memberId} was absent when the ${record.round} round ${ending}: its call stayed silent`,
      );
    }
    for (const memberId of record.pending) {
      findAgainstNobody(
        "member-pending",
        `${memberId} was still pending when the ${record.round} round ${ending}: it was not called`,
      );
    }
  }

  const predicates: ViolationPredicates = {
    committed,
    agreement,
    soundness,
    completeness,
    fairness,
    checkpointIntegrity,
    endorsementDiscipline,
  };

  return {
    predicates,
    blame: blame.snapshot(),
    escrowFindings,
    unattributedFindings,
    attendance: (evidence.attendance ?? []).filter(isRoundAttendanceShape),
    recompute: {
      mergeAborted,
      mergeAbortKind,
      mergeAbortKeys,
      expectedCDigest,
      expectedView,
      expectedDStar,
      expectedPlanSize,
      expectedFinalCheckpoint,
      conflicts,
    },
  };
}

/** Whether the view's header is signed by the key the keyring holds for its reader. */
/**
 * The member a view is attributable to: the member of the keyring whose key
 * signs its header, whoever the header names (a member that signs a header
 * in another's name forged it, and the signature is its own). Nobody when no
 * key of the keyring signs it, or when the view cannot be read: such a view
 * names whom anyone could have named.
 */
function viewSigner(view: SignedView, keyring: PublicKeyring): string {
  let digest: string;
  try {
    digest = viewHeaderDigest(view.header);
  } catch {
    return NOBODY;
  }
  if (!(view.signature instanceof Uint8Array)) {
    return NOBODY;
  }
  for (const [memberId, publicKey] of Object.entries(keyring)) {
    if (verifyDigestHex(digest, view.signature, publicKey)) {
      return memberId;
    }
  }
  return NOBODY;
}

/**
 * Whether the evidence holds the approval of the pair (c*, d*) by `memberId`:
 * a signature of its key over the approval digest of the run.
 */
function approvalIsSignedBy(
  evidence: EvidenceBundle,
  memberId: string,
  keyring: PublicKeyring,
): boolean {
  if (evidence.cStarDigest === null || evidence.dStarDigest === null) {
    return false;
  }
  const publicKey = keyring[memberId];
  if (publicKey === undefined) {
    return false;
  }
  const digest = approvalDigest(
    evidence.cfgDigest,
    evidence.cStarDigest,
    evidence.dStarDigest,
  );
  return evidence.approvals.some(
    (approval) =>
      approval !== null &&
      typeof approval === "object" &&
      approval.memberId === memberId &&
      approval.signature instanceof Uint8Array &&
      verifyDigestHex(digest, approval.signature, publicKey),
  );
}

/** The member a checkpoint record is attributable to, or nobody. */
function checkpointSigner(
  record: CheckpointRecord,
  keyring: PublicKeyring,
): string {
  return signedBy(
    record.recordedBy,
    checkpointRecordDigest(record),
    record.signature,
    keyring,
  );
}

function sameMembers(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  return (
    left.size === right.size &&
    [...left].every((memberId) => right.has(memberId))
  );
}

/** The digest of the last well-shaped checkpoint of the evidence; null when there is none. */
function lastCheckpointDigest(
  checkpoints: readonly CheckpointRecord[],
): string | null {
  for (let index = checkpoints.length - 1; index >= 0; index -= 1) {
    const record = checkpoints[index];
    if (record !== undefined && isCheckpointShape(record)) {
      return record.processedPrefixDigest;
    }
  }
  return null;
}

/**
 * The chain of the checkpoints of a plan over its batches in staging order:
 * c* alone before the first batch, then the checkpoint of each batch, the
 * digest of the link before it and of the batch's digest. The link at index
 * i + 1 is the checkpoint of the batch of index i, and the last is the
 * plan's final checkpoint, which is c* alone when the plan has no batch.
 * One hash a batch.
 */
function checkpointChainOf(
  units: readonly StagingUnit[],
  cStarDigest: string,
): readonly string[] {
  const chain: string[] = [cStarDigest];
  let previous = cStarDigest;
  for (const batch of units) {
    previous = checkpointDigest(previous, batch.digest);
    chain.push(previous);
  }
  return chain;
}

function isEndorsedDecisionShape(value: unknown): value is EndorsedDecision {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as EndorsedDecision).record === "object" &&
    Array.isArray((value as EndorsedDecision).endorsements) &&
    typeof (value as EndorsedDecision).quorumMet === "boolean"
  );
}

function isCheckpointShape(value: unknown): value is CheckpointRecord {
  const checkpoint = value as CheckpointRecord;
  return (
    checkpoint !== null &&
    typeof checkpoint === "object" &&
    typeof checkpoint.index === "number" &&
    typeof checkpoint.layerDigest === "string" &&
    typeof checkpoint.processedPrefixDigest === "string" &&
    typeof checkpoint.dStar === "string" &&
    typeof checkpoint.recordedBy === "string" &&
    checkpoint.signature instanceof Uint8Array
  );
}

function isDecisionRecordShape(value: unknown): value is DecisionRecord {
  const record = value as DecisionRecord;
  return (
    record !== null &&
    typeof record === "object" &&
    typeof record.conflictKey === "string" &&
    typeof record.chosenReaderId === "string" &&
    typeof record.chosenValue === "string" &&
    typeof record.cfgDigest === "string"
  );
}

/** The rounds a record of attendance can name. */
const ATTENDED_ROUNDS: ReadonlySet<string> = new Set<string>([
  "extraction",
  "prepare",
  "approval",
]);

/** The ways a record of attendance can say a round ended. */
const ROUND_ENDINGS: ReadonlySet<string> = new Set<string>([
  "quorum",
  "members",
  "budget",
  "aborted",
]);

/** Whether a record of a round can be read: a known round, a known ending, and two lists of names. */
function isRoundAttendanceShape(value: unknown): value is RoundAttendance {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const record = value as RoundAttendance;
  return (
    ATTENDED_ROUNDS.has(record.round) &&
    ROUND_ENDINGS.has(record.ended) &&
    Array.isArray(record.absent) &&
    Array.isArray(record.pending) &&
    [...record.absent, ...record.pending].every(
      (memberId) => typeof memberId === "string",
    )
  );
}

/**
 * digest(delta_kappa) for a shape-checked record; a record carrying extra
 * hostile fields that cannot be canonically digested maps to a stable
 * "undigestable" marker instead of crashing the judge (the record is
 * separately blamed as malformed through isDecisionRecordShape + shape
 * screening of its declared fields).
 */
function safeDecisionRecordDigest(record: DecisionRecord): string {
  try {
    return decisionRecordDigest(record);
  } catch (error) {
    if (error instanceof Error && error.name === "AresCanonicalizationError") {
      return "undigestable-decision-record";
    }
    throw error;
  }
}

/**
 * The blame function beta(evidence) -> Set<memberId>: pure function of the
 * evidence bundle and the public keys (Definition 8). The notary's public
 * key is read under the notarization proof format only (see
 * {@link judgeReport}).
 */
export function judgeBlame(
  evidence: EvidenceBundle,
  keyring: PublicKeyring,
  notaryPublicKey?: Uint8Array,
): Set<string> {
  // The set of blamed members: entries that are not members name nobody.
  return new Set(
    judgeReport(evidence, keyring, notaryPublicKey)
      .blame.map((entry) => entry.memberId)
      .filter((memberId) => memberId !== NOBODY),
  );
}

/**
 * The judge's boolean verdict: true when the run satisfies agreement,
 * soundness, completeness, fairness, checkpoint integrity and endorsement
 * discipline as recomputed from the evidence alone, and the escrow executed
 * no commit its rules refuse. The notary's public key is read under the
 * notarization proof format only (see {@link judgeReport}).
 */
export function judgeVerifies(
  evidence: EvidenceBundle,
  keyring: PublicKeyring,
  notaryPublicKey?: Uint8Array,
): boolean {
  const report = judgeReport(evidence, keyring, notaryPublicKey);
  const predicates = report.predicates;
  return (
    predicates.agreement &&
    predicates.soundness &&
    predicates.completeness &&
    predicates.fairness &&
    predicates.checkpointIntegrity &&
    predicates.endorsementDiscipline
  );
}
