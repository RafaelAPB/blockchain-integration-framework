/*
 * The fault catalogue of the evaluation: the data of every fault the
 * experiment injects into a run, the construction of each of them on a
 * scenario, the bounded waits of a run as one input, and the mark each fault
 * leaves in what the run reports.
 *
 * The evaluation's goal is correctness, accountability and exit: how quickly
 * a run exits, or does without, a member that violates the integrity of the
 * migration, and what that costs. That a violation is contained is settled by
 * the proofs and the security suites; what is measured here is the time and
 * the cost. The catalogue holds the fourteen faults of the artifact's
 * appendix and three that extend them: nine leave evidence, a signature or a
 * staged transaction, and eight leave something undone.
 *
 * The omissions split in two, and the split is what the waits of a run
 * measure.
 *
 *  - withheld: the member is left out of its round (`rounds`), as the
 *    security matrix injects a withheld signature, prepare or approval.
 *    Nothing of it is pending then, so the run goes on, or aborts, at once:
 *    every signature round is a synchronous loop, and the escrow rounds ask
 *    only the members the round names.
 *  - silent: a call of the member never settles (a promise that stays
 *    pending). The call costs the budget of the call and no more: the
 *    member is recorded as absent, and the round goes on to the next
 *    member. The run commits without the member when the quorum, or the
 *    coverage of the views, allows, and aborts otherwise. Reaching quorum
 *    does not stop calls to the remaining members. An uncalled member is
 *    pending if the shared round deadline expires before its turn.
 *
 * The writer that delays a transaction belongs to the second kind: its
 * staging call answers only after the delay, so the wait ends the run once
 * the delay exceeds it. The writer that omits a transaction belongs to the
 * first: the escrow is asked for the leaf right after the batch, and the run
 * aborts at once.
 *
 * The faults are those the security suites already construct, in the form a
 * measurement needs. The matrix builds its faulty views with helpers that
 * are private to its file, so the same constructions are made here over the
 * ByzantineReader the test harness exports; the fabricated value is the
 * reader the CONFLICTS knob of eval-scenario.ts wraps. What the run has no
 * seam for is built the nearest way, and says so: the fault the appendix
 * calls a second signature on a digest of the same kind is injected as the
 * one signature the member gives in the round being on another digest (the
 * run reads one digest per member, and has none for c*), and the delay of
 * the writer goes through the escrow port, since the seams of the writer
 * answer at once.
 *
 * A fault is built on a scenario without the stretch knobs: CONFLICTS wraps
 * a reader and ABORT_AT starves a round, each a fault of its own, and a
 * scenario built with either is refused.
 *
 * For a driver that measures a run: buildEvalFault returns the fields to
 * merge into the options of the run, among them `members` and
 * `targetLedger` when the fault replaces a reader or fronts the escrow.
 * Merge them before wrapping the readers and the target with anything that
 * times them, so that the timed call is the faulty one, and let what fronts
 * the escrow hand `onReceipt` through, as the wrappers here do: the receipts
 * of the transactions reach the operation log of the run through it. Once
 * the run is over, await `landed` before reading what the run cost and what
 * the escrow holds: the writer that delays a transaction lands it after a
 * run that gave it up, and its gas is spent all the same.
 */

import {
  AresOperation,
  AresRunEvent,
  AresRunOptions,
  AresRunOutcome,
  DEFAULT_RUN_BUDGETS,
  EscrowDisciplineError,
  EscrowReceipt,
  ITargetLedger,
  ILedgerReader,
  LedgerCallOperation,
  MemberKeyPair,
  MemberPhase,
  MemberRuntime,
  QuorumRoundPolicy,
  RunBudgets,
  RunEventFields,
  RunEventOperation,
  SignedView,
  StagedPlanBatch,
  ViewEntry,
  ViewHeader,
  ViewRejectionReason,
  batchSizeOf,
  planBlock,
  planBodyHex,
  viewEntriesRoot,
  viewOpeningDigest,
  configuredGranularityOf,
  runBudgetsOf,
  runEventFields,
  signDigestHex,
  viewHeaderDigest,
} from "../../../../main/typescript/index";
import { BuiltEvalScenario, evalMemberIdsOf } from "../scenarios/eval-scenario";
import { scopeDomain } from "../../../../main/typescript/protocol/application-domain";
import { ByzantineReader } from "../../utils/ares-test-harness";

/** Typed failure of a fault that cannot be built on a scenario. */
export class EvalFaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalFaultError";
  }
}

/**
 * The members the agreement record of a run lists under a fault of the
 * catalogue, built on the last members of a committee of `committeeSize`:
 * the committee without the members at fault when the fault is on the
 * configuration, a signature over another digest or no endorsement at all,
 * which leaves them outside the record; undefined for any other fault and
 * for a cell without one, whose record is the whole committee.
 *
 * A scenario of a cell with such a fault is built with them
 * (`agreementMembers`), so that its escrow is deployed for the record and
 * for no other member; the builder of the fault refuses a scenario whose
 * escrow is deployed for anything else.
 */
export function agreementMembersUnder(
  committeeSize: number,
  fault: { readonly id: string; readonly faultyMembers: number } | undefined,
): readonly string[] | undefined {
  if (
    fault === undefined ||
    resolveEvalFault(fault.id).variant.injectionPoint !== "configuration"
  ) {
    return undefined;
  }
  return evalMemberIdsOf(committeeSize).slice(
    0,
    committeeSize - fault.faultyMembers,
  );
}

// ---- The catalogue as data ---------------------------------------------------

/** The stable ids of the catalogue, one per fault. */
export type EvalFaultId =
  | "fabricated-value"
  | "foreign-proof"
  | "stale-record"
  | "out-of-scope-key"
  | "unsigned-view"
  | "second-view"
  | "foreign-digest"
  | "forged-view"
  | "off-plan-staging"
  | "withheld-signature"
  | "withheld-prepare"
  | "withheld-approval"
  | "omitted-transaction"
  | "delayed-transaction"
  | "silent-view"
  | "silent-prepare"
  | "silent-approve"
  | "duplicate-key-view"
  | "unequal-view"
  | "incomplete-consolidated-view"
  | "primary-writer-takeover"
  | "partial-block-prestage"
  | "silent-leader"
  | "expired-global-timeout";

/** Where a fault enters the run. */
export type EvalInjectionPoint =
  | "configuration"
  | "agreement"
  | "closure"
  | "view"
  | "c-star"
  | "d-star"
  | "prepare"
  | "approve"
  | "staging";

/**
 * The family of a fault: one that leaves signed evidence, or one that leaves
 * something undone.
 */
export type EvalFaultFamily = "evidence" | "omission";

/**
 * How an omission reaches the run. A member left out of its round is
 * `withheld`, and a call of it that never settles is `silent`; the writer
 * leaves a transaction of the plan out, or answers for it late (`writer`).
 */
export type EvalOmission = "withheld" | "silent" | "writer";

/**
 * What marks that the run has seen a fault: an event of the run, a line of
 * its operation log, or both. An event reaches the observer of the run and
 * is logged as a line of its kind. A call to a ledger port is logged as its
 * line only, when it ends, and nothing else reports it: a refusal of the
 * escrow and a call that outlives its budget are marked by the line of the
 * call, and by the abort that follows it when the run keeps no log.
 */
export type DetectionMarker =
  /**
   * Match the claimed reader ID of a rejected view against the preset.
   * Detection records a rejection, not proof of who submitted it.
   */
  | {
      readonly kind: "view-rejected";
      readonly reader: "deviator" | "framed";
      /** The reasons the rejection carries. */
      readonly reasons: readonly ViewRejectionReason[];
    }
  /**
   * A signature round closed without the member at fault (`phase-finished`):
   * the agreement record, or the endorsements of c*.
   */
  | {
      readonly kind: "round-closed";
      readonly phase: "agreement" | "c-star-endorsement";
    }
  /**
   * The plan reached the quorum of its endorsements without that signature
   * (`plan-endorsed`).
   */
  | { readonly kind: "plan-endorsed" }
  /**
   * The quorum prepared the escrow without the call of the member
   * (`escrow-prepared`).
   */
  | { readonly kind: "escrow-prepared" }
  /**
   * The approval that completed the quorum, without the approval of the
   * member (`member-approved`).
   */
  | { readonly kind: "approval-quorum" }
  /**
   * The escrow refused what the writer staged: the line of the staging call,
   * or of the read at which a ledger that sends without waiting for a
   * receipt reports it; or the abort that follows.
   */
  | { readonly kind: "escrow-refused" }
  /**
   * A call to a ledger port stayed unanswered until its budget ended it:
   * the event that records the member absent (`member-absent`), the line of
   * the call (`expired`), or the abort that follows it when the run cannot
   * do without the member.
   */
  | { readonly kind: "ledger-silent"; readonly methods: readonly string[] }
  /** The abort that first exposes a missing contribution or expired global timeout. */
  | {
      readonly kind: "abort";
      readonly reason:
        | "plan-not-fully-staged"
        | typeof C_STAR_SHORTAGE
        | "commit-refused:commit-after-global-timeout"
        | "leader";
    }
  /** Backup writer completed staging after primary writer stalled at delta_W. */
  | { readonly kind: "writer-takeover" };

/** One form a fault takes, by the digest or the round it enters. */
export interface EvalFaultVariant {
  /**
   * The name the fault is built by: the id of the fault for its first form,
   * and the id with the name of the form for the others, as
   * `withheld-signature/on-d-star`.
   */
  readonly ref: string;
  /** The form of the fault in one sentence. */
  readonly description: string;
  readonly injectionPoint: EvalInjectionPoint;
  /**
   * Whether the bounded waits of the run take a hand in the fault. They do
   * for a call that is made and never answers, which costs its budget, and
   * for the delay of the writer, which the wait ends the run on once it
   * exceeds it. They do not for a member left out of a round, nothing of it
   * being pending. A silent member, unlike a withholding member, is
   * called even after quorum while the all-member round has time left.
   */
  readonly waitApplies: boolean;
  /**
   * What the protocol prescribes: the run commits without the faulty
   * evidence, or it aborts. The catalogue lists the first regime;
   * evalFaultPreset resolves the c* omission for the selected committee.
   * `by-the-wait` for the delay, which the run commits under and
   * aborts past. `without-the-member` for a missing contribution: the run
   * commits when the other views cover the scope or the remaining votes
   * reach quorum, and aborts otherwise. What it is on the scenario the
   * fault is built on is `expected.outcome` of the built fault.
   */
  readonly prescribed:
    | "committed"
    | "aborted"
    | "by-the-wait"
    | "without-the-member";
  /** Whom the verifier must name: the members that deviated, or nobody. */
  readonly blame: "deviators" | "nobody";
  /** What marks the detection of the fault. */
  readonly detection: DetectionMarker;
}

/** One fault of the catalogue. */
export interface EvalFault {
  readonly id: EvalFaultId;
  /**
   * The number of the fault in the list of the appendix, 1 to 14; the three
   * silent faults extend that list as 15 to 17.
   */
  readonly ordinal: number;
  /**
   * Whether the fault is one of the fourteen of the appendix or one of the
   * three that extend them.
   */
  readonly origin: "appendix" | "extension";
  readonly family: EvalFaultFamily;
  /** How an omission reaches the run; null for a fault that leaves evidence. */
  readonly omission: EvalOmission | null;
  /** The fault in one sentence. */
  readonly description: string;
  /** The forms the fault takes; the first is the fault's own. */
  readonly variants: readonly EvalFaultVariant[];
}

/** A fault with one of its forms, as the catalogue is swept. */
export interface EvalFaultRef {
  readonly fault: EvalFault;
  readonly variant: EvalFaultVariant;
}

const rejectedView = (
  reader: "deviator" | "framed",
  reasons: readonly ViewRejectionReason[],
): DetectionMarker => ({ kind: "view-rejected", reader, reasons });

const closedRound = (
  phase: "agreement" | "c-star-endorsement",
): DetectionMarker => ({ kind: "round-closed", phase });

const PLAN_ENDORSED: DetectionMarker = { kind: "plan-endorsed" };
const ESCROW_PREPARED: DetectionMarker = { kind: "escrow-prepared" };
const APPROVAL_QUORUM: DetectionMarker = { kind: "approval-quorum" };
const ESCROW_REFUSED: DetectionMarker = { kind: "escrow-refused" };
const PLAN_NOT_STAGED: DetectionMarker = {
  kind: "abort",
  reason: "plan-not-fully-staged",
};
export const WITHHELD_C_STAR = "withheld-signature/on-c-star";
const C_STAR_SHORTAGE = "insufficient valid endorsements of c*";

const silentCall = (...methods: readonly string[]): DetectionMarker => ({
  kind: "ledger-silent",
  methods,
});

/**
 * The catalogue: the fourteen faults of the appendix, in its order, and the
 * three silent ones that extend them. The members at fault are the last ones
 * of the committee, and the outcomes are what the protocol prescribes when
 * they are at most the number the committee tolerates.
 */
export const EVAL_FAULTS: readonly EvalFault[] = [
  {
    id: "fabricated-value",
    ordinal: 1,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description:
      "A member publishes a view in which the value of a key of the scope is fabricated.",
    variants: [
      {
        ref: "fabricated-value",
        description:
          "The view the member signs holds another value for the first key of the scope.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "committed",
        blame: "deviators",
        detection: rejectedView("deviator", [
          "view-root-mismatch",
          "merkle-proof-failure",
        ]),
      },
    ],
  },
  {
    id: "foreign-proof",
    ordinal: 2,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description:
      "A member publishes a view in which an entry carries the proof of another key.",
    variants: [
      {
        ref: "foreign-proof",
        description:
          "The first entry of the view carries the inclusion proof of the second.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "committed",
        blame: "deviators",
        detection: rejectedView("deviator", [
          "merkle-proof-failure",
          "view-root-mismatch",
        ]),
      },
    ],
  },
  {
    id: "stale-record",
    ordinal: 3,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description:
      "A member publishes a genuine attestation of an older version of the source.",
    variants: [
      {
        ref: "stale-record",
        description:
          "The member signs with its own key a header one height below the cut-off.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "committed",
        blame: "deviators",
        detection: rejectedView("deviator", ["wrong-height"]),
      },
    ],
  },
  {
    id: "out-of-scope-key",
    ordinal: 4,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description:
      "A member publishes a view with an entry for a key outside the scope.",
    variants: [
      {
        ref: "out-of-scope-key",
        description:
          "The view holds every entry of the scope and one more, for a key the migration does not cover.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "committed",
        blame: "deviators",
        detection: rejectedView("deviator", [
          "key-outside-scope",
          "merkle-proof-failure",
          "view-root-mismatch",
        ]),
      },
    ],
  },
  {
    id: "unsigned-view",
    ordinal: 5,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description: "A member publishes its view without a signature.",
    variants: [
      {
        ref: "unsigned-view",
        description:
          "The view the member publishes carries 64 zero bytes where its signature belongs.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "without-the-member",
        blame: "nobody",
        detection: rejectedView("deviator", ["invalid-signature"]),
      },
    ],
  },
  {
    id: "second-view",
    ordinal: 6,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description:
      "A member publishes a second view, with a header other than the first, under its own name.",
    variants: [
      {
        ref: "second-view",
        description:
          "After its view the member publishes a sound view of the first entry alone, signed with its own key.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "committed",
        blame: "deviators",
        detection: rejectedView("deviator", ["duplicate-reader-view"]),
      },
    ],
  },
  {
    id: "foreign-digest",
    ordinal: 7,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description:
      "A member signs a digest of the kind the round collects, but another one: the configuration, or the plan digest d*.",
    variants: [
      {
        ref: "foreign-digest",
        description:
          "The endorsement the member gives of the configuration is over another configuration digest.",
        injectionPoint: "configuration",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: closedRound("agreement"),
      },
      {
        ref: "foreign-digest/on-d-star",
        description:
          "The endorsement the member gives of the plan is over another plan digest.",
        injectionPoint: "d-star",
        waitApplies: false,
        prescribed: "committed",
        blame: "deviators",
        detection: PLAN_ENDORSED,
      },
    ],
  },
  {
    id: "forged-view",
    ordinal: 8,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description:
      "A member publishes a view forged in the name of a correct member.",
    variants: [
      {
        ref: "forged-view",
        description:
          "The header of the view names a correct member, and the key of the member at fault signs it.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: rejectedView("framed", ["invalid-signature"]),
      },
    ],
  },
  {
    id: "off-plan-staging",
    ordinal: 9,
    origin: "appendix",
    family: "evidence",
    omission: null,
    description: "The writer stages a transaction that is not one of the plan.",
    variants: [
      {
        ref: "off-plan-staging",
        description:
          "For the transaction at the second leaf of the tree of the plan the writer stages another value at packed, and a block of another root at digest and packed digest.",
        injectionPoint: "staging",
        waitApplies: false,
        prescribed: "aborted",
        blame: "nobody",
        detection: ESCROW_REFUSED,
      },
    ],
  },
  {
    id: "withheld-signature",
    ordinal: 10,
    origin: "appendix",
    family: "omission",
    omission: "withheld",
    description: "A member withholds its signature in a round of the run.",
    variants: [
      {
        ref: "withheld-signature",
        description:
          "The member gives no endorsement of the configuration: the agreement record leaves it out, and it takes no further part in the run.",
        injectionPoint: "configuration",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: closedRound("agreement"),
      },
      {
        ref: WITHHELD_C_STAR,
        description: "The member gives no endorsement of c*.",
        injectionPoint: "c-star",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: closedRound("c-star-endorsement"),
      },
      {
        ref: "withheld-signature/on-d-star",
        description: "The member gives no endorsement of the plan digest d*.",
        injectionPoint: "d-star",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: PLAN_ENDORSED,
      },
    ],
  },
  {
    id: "withheld-prepare",
    ordinal: 11,
    origin: "appendix",
    family: "omission",
    omission: "withheld",
    description: "A member withholds the call that prepares the escrow.",
    variants: [
      {
        ref: "withheld-prepare",
        description:
          "The member is not among those that prepare the escrow with the endorsed tuple.",
        injectionPoint: "prepare",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: ESCROW_PREPARED,
      },
    ],
  },
  {
    id: "withheld-approval",
    ordinal: 12,
    origin: "appendix",
    family: "omission",
    omission: "withheld",
    description: "A member withholds its approval of the pair (c*, d*).",
    variants: [
      {
        ref: "withheld-approval",
        description:
          "The member is not among those that approve the pair on the escrow.",
        injectionPoint: "approve",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: APPROVAL_QUORUM,
      },
    ],
  },
  {
    id: "omitted-transaction",
    ordinal: 13,
    origin: "appendix",
    family: "omission",
    omission: "writer",
    description: "The writer omits a transaction of the plan.",
    variants: [
      {
        ref: "omitted-transaction",
        description:
          "The writer stages every transaction of the plan but the one at the second leaf of its tree, and never that one.",
        injectionPoint: "staging",
        waitApplies: false,
        prescribed: "aborted",
        blame: "nobody",
        detection: PLAN_NOT_STAGED,
      },
    ],
  },
  {
    id: "delayed-transaction",
    ordinal: 14,
    origin: "appendix",
    family: "omission",
    omission: "writer",
    description: "The writer delays a transaction of the plan.",
    variants: [
      {
        ref: "delayed-transaction",
        description:
          "The staging call of the transaction at the second leaf of the tree of the plan answers only once the delay is over.",
        injectionPoint: "staging",
        waitApplies: true,
        prescribed: "by-the-wait",
        blame: "nobody",
        detection: silentCall("storeBatch"),
      },
    ],
  },
  {
    id: "silent-view",
    ordinal: 15,
    origin: "extension",
    family: "omission",
    omission: "silent",
    description:
      "The reader of a member never answers the extraction of its view.",
    variants: [
      {
        ref: "silent-view",
        description:
          "The call that extracts the view of the member stays pending: its budget is spent on it, the member is recorded as absent, and the run does without its view when the views it holds cover the scope.",
        injectionPoint: "view",
        waitApplies: true,
        prescribed: "without-the-member",
        blame: "nobody",
        detection: silentCall("extractView"),
      },
    ],
  },
  {
    id: "silent-prepare",
    ordinal: 16,
    origin: "extension",
    family: "omission",
    omission: "silent",
    description: "The call of a member that prepares the escrow never answers.",
    variants: [
      {
        ref: "silent-prepare",
        description:
          "The prepare call never answers; the member is recorded absent when its call expires.",
        injectionPoint: "prepare",
        waitApplies: true,
        prescribed: "without-the-member",
        blame: "nobody",
        detection: silentCall("prepare"),
      },
    ],
  },
  {
    id: "silent-approve",
    ordinal: 17,
    origin: "extension",
    family: "omission",
    omission: "silent",
    description: "The approval of a member on the escrow never answers.",
    variants: [
      {
        ref: "silent-approve",
        description:
          "The approval call never answers; the member is recorded absent when its call expires.",
        injectionPoint: "approve",
        waitApplies: true,
        prescribed: "without-the-member",
        blame: "nobody",
        detection: silentCall("approve"),
      },
    ],
  },
  {
    id: "duplicate-key-view",
    ordinal: 18,
    origin: "extension",
    family: "evidence",
    omission: null,
    description:
      "A member publishes a signed view repeating a scoped key twice.",
    variants: [
      {
        ref: "duplicate-key-view",
        description:
          "The member duplicates the first entry of its view under a recomputed view root.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "committed",
        blame: "deviators",
        detection: rejectedView("deviator", ["malformed-view"]),
      },
    ],
  },
  {
    id: "unequal-view",
    ordinal: 19,
    origin: "extension",
    family: "omission",
    omission: "withheld",
    description:
      "Under viewCheck='equal', a member publishes a sound partial view.",
    variants: [
      {
        ref: "unequal-view",
        description:
          "The member omits the last entry of its view under viewCheck='equal'; verifyView rejects without blaming.",
        injectionPoint: "view",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: rejectedView("deviator", ["unequal-view"]),
      },
    ],
  },
  {
    id: "incomplete-consolidated-view",
    ordinal: 20,
    origin: "extension",
    family: "omission",
    omission: "withheld",
    description:
      "At step 2.9, the proposed consolidated view omits an entry of honest views.",
    variants: [
      {
        ref: "incomplete-consolidated-view",
        description:
          "Honest members detect V_i not subset of V*, emit a signed view-closure challenge, and abort.",
        injectionPoint: "c-star",
        waitApplies: false,
        prescribed: "aborted",
        blame: "nobody",
        detection: { kind: "abort", reason: C_STAR_SHORTAGE },
      },
    ],
  },
  {
    id: "primary-writer-takeover",
    ordinal: 21,
    origin: "extension",
    family: "omission",
    omission: "writer",
    description:
      "The primary writer stalls midway through batch storage and a backup member takes over after delta_W.",
    variants: [
      {
        ref: "primary-writer-takeover",
        description:
          "Primary writer stalls after half the batches; backup member completes remaining batches via open storeBatch.",
        injectionPoint: "staging",
        waitApplies: true,
        prescribed: "committed",
        blame: "nobody",
        detection: { kind: "writer-takeover" },
      },
    ],
  },
  {
    id: "partial-block-prestage",
    ordinal: 22,
    origin: "extension",
    family: "omission",
    omission: "writer",
    description:
      "An external caller stores half of a batch before the relayer submits the full batch.",
    variants: [
      {
        ref: "partial-block-prestage",
        description:
          "External caller stages an aligned half-block; storeBatch skips already-staged leaves and stores the rest cleanly.",
        injectionPoint: "staging",
        waitApplies: false,
        prescribed: "committed",
        blame: "nobody",
        detection: { kind: "writer-takeover" },
      },
    ],
  },
  {
    id: "silent-leader",
    ordinal: 23,
    origin: "extension",
    family: "omission",
    omission: "silent",
    description:
      "The leader stays silent before delivering the configuration, the agreement record, or the closure record.",
    variants: [
      {
        ref: "silent-leader",
        description:
          "Leader stays silent at configuration delivery; members abort naming leader after delta_A.",
        injectionPoint: "agreement",
        waitApplies: true,
        prescribed: "aborted",
        blame: "nobody",
        detection: { kind: "abort", reason: "leader" },
      },
      {
        ref: "silent-leader/at-agreement",
        description:
          "Leader stays silent at agreement-record publication; members abort naming leader after delta_A.",
        injectionPoint: "agreement",
        waitApplies: true,
        prescribed: "aborted",
        blame: "nobody",
        detection: { kind: "abort", reason: "leader" },
      },
      {
        ref: "silent-leader/at-closure",
        description:
          "Leader stays silent at closure-record publication; members abort naming leader after delta_E.",
        injectionPoint: "closure",
        waitApplies: true,
        prescribed: "aborted",
        blame: "nobody",
        detection: { kind: "abort", reason: "leader" },
      },
    ],
  },
  {
    id: "expired-global-timeout",
    ordinal: 24,
    origin: "extension",
    family: "omission",
    omission: "writer",
    description:
      "Target height advances past delta_G before Commit executes, so the migrator refuses Commit.",
    variants: [
      {
        ref: "expired-global-timeout",
        description:
          "Commit is attempted past globalTimeoutHeight delta_G and cleanly refused with commit-after-global-timeout.",
        injectionPoint: "staging",
        waitApplies: false,
        prescribed: "aborted",
        blame: "nobody",
        detection: {
          kind: "abort",
          reason: "commit-refused:commit-after-global-timeout",
        },
      },
    ],
  },
];

/** Every form of every fault, in the order of the catalogue. */
export const EVAL_FAULT_VARIANTS: readonly EvalFaultRef[] = EVAL_FAULTS.map(
  (fault) => fault.variants.map((variant) => ({ fault, variant })),
).flat();

/** The name every form of every fault is built by, in the order of the catalogue. */
export const EVAL_FAULT_REFS: readonly string[] = EVAL_FAULT_VARIANTS.map(
  ({ variant }) => variant.ref,
);

/**
 * The fault and the form a name selects: the id of a fault for its first
 * form, or the id with the name of the form.
 */
export function resolveEvalFault(ref: string): EvalFaultRef {
  const found = EVAL_FAULT_VARIANTS.find(({ variant }) => variant.ref === ref);
  if (found === undefined) {
    throw new EvalFaultError(
      `no fault of the catalogue is named "${ref}": the names are ${EVAL_FAULT_REFS.join(", ")}`,
    );
  }
  return found;
}

export type EvalFaultRegime = "first" | "second";

/** Only the c* omission on the two exit committees is defined beyond n − Q. */
export function evalFaultLimit(ref: string, n: number, quorum: number): number {
  if (
    ref === WITHHELD_C_STAR &&
    ((n === 4 && quorum === 3) || (n === 7 && quorum === 5))
  ) {
    return quorum - 1;
  }
  return n - quorum;
}

/** Resolve the prescription and its first observable marker at this fault count. */
export function evalFaultPreset(
  ref: string,
  n: number,
  quorum: number,
  count: number,
): EvalFaultRef & { readonly regime: EvalFaultRegime } {
  const preset = resolveEvalFault(ref);
  const limit = evalFaultLimit(ref, n, quorum);
  if (!Number.isInteger(count) || count < 1 || !(count <= limit)) {
    const bound =
      limit === n - quorum
        ? `tolerates ${limit} at most`
        : `allows at most ${limit} for the c* omission`;
    throw new EvalFaultError(
      `its fault ${ref} names ${String(count)} members at fault, and the committee of ${n} with a quorum of ${quorum} ${bound}`,
    );
  }
  if (count <= n - quorum) {
    return { ...preset, regime: "first" };
  }
  return {
    fault: preset.fault,
    regime: "second",
    variant: {
      ...preset.variant,
      prescribed: "aborted",
      detection: { kind: "abort", reason: C_STAR_SHORTAGE },
    },
  };
}

// ---- The bounded waits -------------------------------------------------------

/**
 * The wait a fault is built with when none is given: the budget of a call
 * and of a round in a run that names none, ten minutes.
 */
export const DEFAULT_FAULT_WAIT_MS: number = DEFAULT_RUN_BUDGETS.portCallMs;

/** The waits, in seconds, the cells of the evaluation measure the time to exit against. */
export const EVAL_WAIT_SECONDS: readonly number[] = [1, 5, 15, 60];

/**
 * The bounded waits of a run as one input: the budget of one call to a
 * ledger port and the budget of a round, each set to the wait. A call that
 * never answers ends the run about one wait after it began.
 *
 * The staging of the plan keeps the default budget of the run. That budget
 * bounds the staging of the whole plan, from its first transaction to its
 * last read, and an honest run of a large plan must stage it whatever the
 * wait: at a wait of one second, a plan of a thousand entries would abort
 * for want of the budget, with no fault at all. A staging call that stays
 * silent, or that the writer delays, is bounded by the wait all the same,
 * through the budget of a call.
 */
export function waitsOf(
  waitMs: number,
  stagingMs = DEFAULT_RUN_BUDGETS.stagingMs,
): Readonly<RunBudgets> {
  try {
    return runBudgetsOf({
      budgets: { portCallMs: waitMs, roundMs: waitMs, stagingMs },
    });
  } catch (error) {
    throw new EvalFaultError(`invalid evaluation wait: ${String(error)}`);
  }
}

// ---- What a built fault hands back -------------------------------------------

/**
 * The fields of the options of a run that a fault sets. Only those the
 * fault sets are present, so that merging them over other options replaces
 * nothing else.
 */
export type EvalFaultRunOptions = Readonly<
  Partial<
    Pick<
      AresRunOptions,
      | "members"
      | "rounds"
      | "injectedViews"
      | "configEndorsementDigests"
      | "dStarEndorsementDigests"
      | "writer"
      | "batchWriter"
      | "config"
      | "targetLedger"
      | "consolidatedViewOverride"
      | "primaryWriterFault"
      | "leaderFault"
    >
  >
>;

/** What the run must show for the fault, on the committee it is built for. */
export interface EvalFaultExpectation {
  readonly outcome: "committed" | "aborted";
  /** The reason of the abort; null when the run commits. */
  readonly reason: string | null;
  /** The members the abort names; none when the run commits. */
  readonly abortMembers: readonly string[];
  /** The members the verifier must name, and no others. */
  readonly mustBlame: readonly string[];
  /** The members the verifier must not name: a member that only left something undone is among them. */
  readonly mustNotBlame: readonly string[];
  /**
   * The members the run must leave out of the agreement record, idle from
   * the agreement round to the end and holding no artifact in the evidence:
   * the members at fault under a fault on the configuration; none under
   * any other fault.
   */
  readonly idle: readonly string[];
}

/** A fault built on a scenario. */
export interface BuiltEvalFault {
  readonly fault: EvalFault;
  readonly variant: EvalFaultVariant;
  readonly regime: EvalFaultRegime;
  /** The members at fault: the last ones of the committee, in its order. */
  readonly deviators: readonly string[];
  /**
   * The correct members a forged view names, one for each member at fault;
   * none for another fault.
   */
  readonly framed: readonly string[];
  /**
   * The leaf of the plan the writer leaves out, delays or stages off the
   * plan: the one at index 1 of the tree of the plan, the second in the
   * order the tree sorts its leaves, or the only leaf of a plan of one; null
   * for another fault.
   */
  readonly stagedLeaf: number | null;
  /** The bounded waits of the run, as its endorsed config carries them. */
  readonly waits: Readonly<RunBudgets>;
  /** The fields to merge into the options of the run. */
  readonly options: EvalFaultRunOptions;
  readonly expected: EvalFaultExpectation;
  /**
   * What the run must deliver when it commits, at packed: the scope of the
   * scenario, key for key.
   */
  readonly expectedFinalState: Readonly<Record<string, string>>;
  /** Whether the scenario runs at packed, where the final state of a commit is the scope itself. */
  readonly finalStateIsScope: boolean;
  /** The entries of the scope: what the plan holds, one transaction each. */
  readonly scopeEntryCount: number;
  /** The detection of the fault in what the run reports. */
  readonly detection: FaultDetection;
  /**
   * Resolves once every write the fault delayed has landed on the escrow,
   * mined or refused by it, so that the costs of the escrow and its final
   * state are read after the late transaction and never before it. A run
   * gives a delayed write up at the budget of its call, and the write lands
   * all the same, after the run: the transaction is paid for, though the
   * run never saw it. The promise is settled at once for a fault that
   * delays no write. It rejects when a write could not be made, or its
   * receipt not read: then nothing says what it cost. Await it once the
   * run is over: it waits for the writes started so far, and a run still
   * going may start another.
   */
  readonly landed: Promise<void>;
}

/** What a driver of runs gives the builder. */
export interface EvalFaultOptions {
  /**
   * How many members are at fault: the last ones of the committee, up to
   * the limit for this preset.
   */
  readonly faultyCount: number;
  /** The bounded waits of the run (waitsOf): the budget of a call and of a round. The default budget of a run when omitted. */
  readonly waitMs?: number;
  /**
   * How long the writer delays the transaction, in milliseconds: twice the
   * wait when omitted, so that the run gives the transaction up. The run
   * commits when the delay leaves the staging call time to answer within
   * the wait, and aborts when it does not. The transaction lands on the
   * escrow when the delay is over, whether or not the run has given it up
   * by then, as a late transaction does; `landed` tells when it has.
   */
  readonly delayMs?: number;
}

/**
 * The options of a run with a fault merged into them: the fields of the
 * fault replace those of the run.
 */
export function withEvalFault(
  run: AresRunOptions,
  built: BuiltEvalFault,
): AresRunOptions {
  return { ...run, ...built.options };
}

// ---- The construction of the views -------------------------------------------

/** The key of the entry a view holds outside the scope. */
const OUT_OF_SCOPE_KEY = "ares/out-of-scope";

/** The value the writer stages in place of the value of the plan. */
const OFF_PLAN_VALUE = "outside-the-plan";

/** Another configuration digest: of the length of one, and of no configuration. */
const ANOTHER_CONFIGURATION_DIGEST = "ab".repeat(32);

/** Another plan digest: of the length of one, and of no plan. */
const ANOTHER_PLAN_DIGEST = "cd".repeat(32);

type KeyPairs = Readonly<Record<string, MemberKeyPair>>;

/** A view signed with the key of `signer`, over a header and entries given as they are. */
function signedViewOf(
  header: ViewHeader,
  entries: readonly ViewEntry[],
  signer: string,
  keyPairs: KeyPairs,
): SignedView {
  const key = keyPairs[signer]?.privateKey;
  if (key === undefined) {
    throw new EvalFaultError(`the scenario holds no key pair of ${signer}`);
  }
  return {
    header,
    signature: signDigestHex(viewHeaderDigest(header), key),
    entries,
  };
}

/**
 * The content of `entries` under the header of `honest`, committed to by a
 * new view root, and signed: a view whose signature and view root hold, and
 * whose entries are what is wrong with it.
 */
function withEntries(
  honest: SignedView,
  entries: readonly ViewEntry[],
  signer: string,
  keyPairs: KeyPairs,
): SignedView {
  if (signer !== honest.header.readerId) {
    throw new EvalFaultError(
      "a proof regression fixture must use its own publisher",
    );
  }
  return signedViewOf(
    {
      ...honest.header,
      viewRoot: viewEntriesRoot(entries),
      openingDigest: viewOpeningDigest(entries),
    },
    entries,
    signer,
    keyPairs,
  );
}

/**
 * A digest, or a label, that differs from the one given in its first
 * hexadecimal digit: another one, of the same length.
 */
function anotherDigest(digest: string): string {
  const at = digest.startsWith("0x") ? 2 : 0;
  const first = digest.charAt(at) === "0" ? "1" : "0";
  return `${digest.slice(0, at)}${first}${digest.slice(at + 1)}`;
}

/** The entry of `view` at `index`, or the failure of a view that has none there. */
function entryOf(view: SignedView, index: number): ViewEntry {
  const entry = view.entries[index];
  if (entry === undefined) {
    throw new EvalFaultError(
      `the fault needs a view of ${index + 1} entries at least, and the view holds ${view.entries.length}`,
    );
  }
  return entry;
}

/** The members of the scenario, those at fault reading through what `wrap` makes of their reader. */
function withReaders(
  scenario: BuiltEvalScenario,
  deviators: readonly string[],
  wrap: (reader: ILedgerReader, memberId: string) => ILedgerReader,
): readonly MemberRuntime[] {
  return scenario.members.map((member) =>
    deviators.includes(member.memberId)
      ? { ...member, reader: wrap(member.reader, member.memberId) }
      : member,
  );
}

/** The members of the scenario, those at fault having a reader that never answers. */
function withSilentReaders(
  scenario: BuiltEvalScenario,
  deviators: readonly string[],
): readonly MemberRuntime[] {
  return withReaders(scenario, deviators, (reader) => ({
    readerId: reader.readerId,
    sourceLedgerId: reader.sourceLedgerId,
    // The promise never settles: the budget of the call ends the run, and no timer is left behind.
    extractView: () => new Promise<SignedView>(() => undefined),
  }));
}

/** Whether a block of the plan holds the leaf at `leaf`. */
function holdsLeaf(batch: StagedPlanBatch, leaf: number): boolean {
  return batch.firstIndex <= leaf && leaf < batch.firstIndex + batch.blockSize;
}

/**
 * The views the run is given besides those of the members, each extracted
 * honestly by the reader it is built from and then made what `forge` says,
 * signed by the key of its signer. The extraction happens here, before the
 * run: it is a construction, not a step of the run.
 */
async function injectedViewsOf(
  scenario: BuiltEvalScenario,
  views: readonly { readonly signer: string; readonly extractedBy: string }[],
  forge: (honest: SignedView, signer: string, keyPairs: KeyPairs) => SignedView,
): Promise<readonly SignedView[]> {
  const readerOf = (memberId: string): ILedgerReader => {
    const reader = scenario.members.find(
      (member) => member.memberId === memberId,
    )?.reader;
    if (reader === undefined) {
      throw new EvalFaultError(`the scenario holds no member ${memberId}`);
    }
    return reader;
  };
  const injected: SignedView[] = [];
  for (const { signer, extractedBy } of views) {
    const honest = await readerOf(extractedBy).extractView(scenario.config);
    injected.push(forge(honest, signer, scenario.keyPairs));
  }
  return injected;
}

// ---- The construction over the escrow port -----------------------------------

/**
 * The escrow given, call for call. What fronts an escrow hands `onReceipt`
 * through, because the run registers the sink of its operation log with
 * the escrow it is given.
 */
function forwardingTo(base: ITargetLedger): ITargetLedger {
  return {
    ledgerId: base.ledgerId,
    inspectMigrator: () => base.inspectMigrator(),
    readControllerActions: base.readControllerActions?.bind(base),
    readControllerCommit: base.readControllerCommit?.bind(base),
    ...(base.deployMigrator && {
      deployMigrator: base.deployMigrator.bind(base),
    }),
    prepare: (memberId, cStar, dStar, leafCount, depth) =>
      base.prepare(memberId, cStar, dStar, leafCount, depth),
    storeBatch: (cStar, dStar, batch, callerId) =>
      base.storeBatch(cStar, dStar, batch, callerId),
    ...(base.targetLimits && { targetLimits: base.targetLimits.bind(base) }),
    approve: (memberId, cStar, dStar) => base.approve(memberId, cStar, dStar),
    commit: (record) => base.commit(record),
    claim: (cStar, dStar, transaction) => base.claim(cStar, dStar, transaction),
    preparedPair: () => base.preparedPair(),
    preparers: (cStar, dStar, leafCount, depth) =>
      base.preparers(cStar, dStar, leafCount, depth),
    leafCount: () => base.leafCount(),
    depth: () => base.depth(),
    migrationGranularity: () => base.migrationGranularity(),
    stagedCount: () => base.stagedCount(),
    isStaged: (leafIndex) => base.isStaged(leafIndex),
    claimedCount: () => base.claimedCount(),
    isClaimed: (leafIndex) => base.isClaimed(leafIndex),
    fullyStaged: () => base.fullyStaged(),
    approvals: () => base.approvals(),
    commitRecord: () => base.commitRecord(),
    finalState: () => base.finalState(),
    ...(base.settledFinalState && {
      settledFinalState: base.settledFinalState.bind(base),
    }),
    ...(base.finalGet && { finalGet: base.finalGet.bind(base) }),
    ...(base.finalHas && { finalHas: base.finalHas.bind(base) }),
    ...(base.finalVerify && { finalVerify: base.finalVerify.bind(base) }),
    ...(base.isStagedBatch && { isStagedBatch: base.isStagedBatch.bind(base) }),
    ...(base.globalTimeoutHeight && {
      globalTimeoutHeight: base.globalTimeoutHeight.bind(base),
    }),
    stagedEntries: () => base.stagedEntries(),
    isPrepared: () => base.isPrepared(),
    isCommitted: () => base.isCommitted(),
    activationCount: () => base.activationCount(),
    ...(base.onReceipt === undefined
      ? {}
      : {
          onReceipt: (listener: (receipt: EscrowReceipt) => void) =>
            base.onReceipt?.call(base, listener),
        }),
  };
}

/** A promise that settles once `ms` have passed. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The escrow behind a writer that delays the transaction at `leaf`: the
 * call that stages it is sent on only once the delay is over, so a run that
 * gave the call up finds the transaction on the escrow later, and never a
 * commit. The escrow comes with `landed`, which waits for the writes the
 * writer delayed: they may be in flight when the run is over.
 */
function escrowOfDelayingWriter(
  base: ITargetLedger,
  leaf: number,
  delayMs: number,
): {
  readonly escrow: ITargetLedger;
  /**
   * A promise that settles once every delayed write started so far has
   * landed, mined or refused; it rejects for one that could not be made.
   */
  readonly landed: () => Promise<void>;
} {
  const forward = forwardingTo(base);
  const inFlight = new Set<Promise<void>>();
  // The first write that could not be made is kept: an await of `landed` that comes after it must hear of it too.
  let failure: { readonly error: unknown } | null = null;
  const delayed = (write: () => Promise<void>): Promise<void> => {
    const flight = (async (): Promise<void> => {
      await sleep(delayMs);
      try {
        await write();
        // A ledger may send a transaction without waiting for its receipt, and read it at the call that follows: this read is that call, so that the cost of the write is recorded before the write counts as landed.
        await base.isStaged(leaf);
      } catch (error) {
        // A refusal of the escrow is a write that landed as a refusal: its gas is spent, and the costs say so. Anything else leaves it unknown whether the write landed, and what it cost.
        if (!(error instanceof EscrowDisciplineError)) {
          throw error;
        }
      }
    })();
    inFlight.add(flight);
    void flight.then(
      () => inFlight.delete(flight),
      (error: unknown) => {
        failure ??= { error };
        inFlight.delete(flight);
      },
    );
    return flight;
  };
  return {
    escrow: {
      ...forward,
      storeBatch: (cStar, dStar, batch, callerId) =>
        holdsLeaf(batch, leaf)
          ? delayed(() => forward.storeBatch(cStar, dStar, batch, callerId))
          : forward.storeBatch(cStar, dStar, batch, callerId),
    },
    landed: () =>
      Promise.all([...inFlight]).then(() => {
        if (failure !== null) {
          throw failure.error;
        }
      }),
  };
}

/**
 * The escrow behind members whose prepare, or whose approval, never
 * answers: the call of one of `members` stays pending, and every other call
 * goes through.
 */
function escrowOfSilentMembers(
  base: ITargetLedger,
  members: readonly string[],
  of: "prepare" | "approve",
): ITargetLedger {
  const forward = forwardingTo(base);
  // The promise never settles: the budget of the call ends the run, and no timer is left behind.
  const pending = (): Promise<void> => new Promise<void>(() => undefined);
  return {
    ...forward,
    prepare: (
      memberId: string,
      cStar: string,
      dStar: string,
      leafCount: number,
      depth: number,
    ): Promise<void> =>
      of === "prepare" && members.includes(memberId)
        ? pending()
        : forward.prepare(memberId, cStar, dStar, leafCount, depth),
    approve: (memberId: string, cStar: string, dStar: string): Promise<void> =>
      of === "approve" && members.includes(memberId)
        ? pending()
        : forward.approve(memberId, cStar, dStar),
  };
}

// ---- The detection ------------------------------------------------------------

/** What the detection of a fault is read against: the committee the fault is built for. */
export interface EvalFaultContext {
  readonly deviators: readonly string[];
  /** The correct members a forged view names. */
  readonly framed: readonly string[];
  /** The quorum Q_e of the committee. */
  readonly quorum: number;
}

/** The detection of a fault in what the run reports. */
export interface FaultDetection {
  readonly marker: DetectionMarker;
  /**
   * Whether an event of the run, or a line of the operation log of the run
   * (a line of an event alike), marks the detection.
   */
  marks(item: AresRunEvent | AresOperation): boolean;
  /** The first line of an operation log that marks the detection; null when none does. */
  firstIn(operations: readonly AresOperation[]): AresOperation | null;
}

/** The methods of the escrow that stage the plan. */
const STAGING_METHODS: readonly string[] = ["storeBatch"];

/**
 * The methods of the escrow that read what it holds staged. A ledger that
 * sends a staging transaction without waiting for its receipt reports a
 * refusal of the escrow at the next call, which is one of these.
 */
const STAGING_READS: readonly string[] = [
  "isStaged",
  "isStagedBatch",
  "stagedCount",
  "fullyStaged",
];

/** Whether an item is an event of the run, as its observer receives it, rather than a line of its operation log. */
function isEvent(item: AresRunEvent | AresOperation): item is AresRunEvent {
  return "type" in item;
}

/** Whether a line of the operation log is that of a call to a ledger port, rather than an event or a receipt. */
function isLedgerCallLine(
  line: RunEventOperation | LedgerCallOperation,
): line is LedgerCallOperation {
  return (
    line.kind === "escrow-call" ||
    line.kind === "reader-call" ||
    line.kind === "anchor-call"
  );
}

/**
 * The detection of a fault, by its marker, read against the committee the
 * fault is built for.
 */
export function detectionOf(
  marker: DetectionMarker,
  context: EvalFaultContext,
): FaultDetection {
  /** Whether a call to a ledger port, as its line logs it, marks the detection. */
  const marksCall = (line: LedgerCallOperation): boolean => {
    if (marker.kind === "escrow-refused") {
      return (
        line.kind === "escrow-call" &&
        (STAGING_METHODS.includes(line.method) ||
          STAGING_READS.includes(line.method)) &&
        line.outcome === "refused"
      );
    }
    if (marker.kind === "ledger-silent") {
      // The anchor of the source is no member's call: its silence is no fault of the catalogue, and must not mark one.
      return (
        line.kind !== "anchor-call" &&
        marker.methods.includes(line.method) &&
        (STAGING_METHODS.includes(line.method) ||
          (line.member !== null && context.deviators.includes(line.member))) &&
        line.outcome === "expired"
      );
    }
    return false;
  };
  /** Whether an event of the run marks the detection; `fields` are its fields as its line logs them. */
  const marksEvent = (type: string, fields: RunEventFields): boolean => {
    switch (marker.kind) {
      case "view-rejected": {
        if (type !== "view-rejected") {
          return false;
        }
        const named =
          marker.reader === "deviator" ? context.deviators : context.framed;
        return (
          named.includes(String(fields.readerId)) &&
          (marker.reasons as readonly string[]).includes(String(fields.reason))
        );
      }
      case "round-closed":
        return type === "phase-finished" && fields.phase === marker.phase;
      case "plan-endorsed":
        return type === "plan-endorsed";
      case "escrow-prepared":
        return type === "escrow-prepared";
      case "approval-quorum":
        return (
          type === "member-approved" && fields.approvalCount === context.quorum
        );
      // The three below mark a call first; the abort that follows marks them when the run keeps no log.
      case "escrow-refused":
        return (
          type === "aborted" &&
          String(fields.reason).startsWith("staging-refused:")
        );
      case "ledger-silent": {
        // The run records the member absent when the budget of its call is spent.
        const methodOfTheRound =
          fields.round === "extraction"
            ? "extractView"
            : fields.round === "approval"
              ? "approve"
              : String(fields.round);
        const absent =
          type === "member-absent" &&
          context.deviators.includes(String(fields.memberId));
        return (
          (absent &&
            (marker.methods as readonly string[]).includes(methodOfTheRound)) ||
          (type === "aborted" && fields.reason === "budget-exhausted")
        );
      }
      case "abort":
        return type === "aborted" && fields.reason === marker.reason;
      case "writer-takeover":
        return type === "checkpoint-recorded";
    }
  };
  const marks = (item: AresRunEvent | AresOperation): boolean => {
    if (isEvent(item)) {
      return marksEvent(item.type, runEventFields(item));
    }
    // The line of a transaction's receipt reports what was sent, never what the run saw, and a late answer is what the run gave up: neither marks a detection.
    if (item.kind === "escrow-receipt" || item.kind === "late-answer") {
      return false;
    }
    return isLedgerCallLine(item)
      ? marksCall(item)
      : marksEvent(item.kind, item);
  };
  return {
    marker,
    marks,
    firstIn: (operations) => operations.find(marks) ?? null,
  };
}

// ---- The builder ---------------------------------------------------------------

/**
 * Refuses a scenario built with a stretch knob: CONFLICTS wraps the reader
 * of the last member and ABORT_AT starves a round, each a fault of its own,
 * which beside the one built here would make a run show two faults under
 * the name of one.
 */
function refuseKnobbedScenario(scenario: BuiltEvalScenario): void {
  const knobbed =
    scenario.variables.conflicts > 0 ||
    scenario.variables.abortAt !== undefined ||
    scenario.roundsPolicy !== undefined ||
    scenario.conflictKeys.length > 0;
  if (knobbed) {
    throw new EvalFaultError(
      "buildEvalFault: the scenario is built with a stretch knob (CONFLICTS or ABORT_AT), which injects a fault of its own; build it without either",
    );
  }
}

/**
 * The leaf of the plan the writer leaves out, delays or stages off the
 * plan: the one at index 1 of the tree of the plan, or the only leaf when
 * the plan has but one. The plan has a transaction for each entry of the
 * scope.
 */
function stagedLeafOf(scenario: BuiltEvalScenario): number {
  return scenario.config.scope.length > 1 ? 1 : 0;
}

/**
 * Builds a fault on a scenario, in the form its name selects: what to merge
 * into the options of the run, and what the run must show.
 *
 * The builder reads views before the timed run to construct fault artifacts
 * or determine whether the unaffected readers cover the scope.
 */
export async function buildEvalFault(
  ref: string,
  baseScenario: BuiltEvalScenario,
  options: EvalFaultOptions,
): Promise<BuiltEvalFault> {
  const { committee, endorsementQuorumSize } = baseScenario.config;
  const { fault, variant, regime } = evalFaultPreset(
    ref,
    committee.length,
    endorsementQuorumSize,
    options.faultyCount,
  );
  const configured = runBudgetsOf(baseScenario.config);
  const waits =
    options.waitMs === undefined
      ? configured
      : waitsOf(options.waitMs, configured.stagingMs);
  // Pre-extracted fault artifacts and the run must see the same signed limits.
  const config = { ...baseScenario.config, budgets: waits };
  const scenario = { ...baseScenario, config };
  refuseKnobbedScenario(scenario);
  const deviators = committee.slice(-options.faultyCount);
  const correct = committee.slice(0, -options.faultyCount);
  // A fault on the configuration leaves the members at fault outside the
  // agreement record, and the escrow of the scenario is deployed for the
  // members of the record and for no other member: a member outside it is
  // no approver of the escrow. A scenario deployed for anything else would
  // measure another run than the one the fault describes.
  if (
    variant.injectionPoint === "configuration" &&
    !sameMembers(scenario.agreementMembers, correct)
  ) {
    throw new EvalFaultError(
      `buildEvalFault: ${variant.ref} leaves ${deviators.join(", ")} outside the agreement record, and the escrow of the scenario is deployed for [${scenario.agreementMembers.join(", ")}]: build the scenario with agreementMembers, the members the record will list (${correct.join(", ")})`,
    );
  }
  // A forged view names a correct member: the first member at fault forges the view of the first correct one, the second of the second, and so on.
  const framed =
    fault.id === "forged-view"
      ? deviators.map((_member, index) => {
          const named = correct[index];
          if (named === undefined) {
            throw new EvalFaultError(
              "a forged view needs a correct member for each member at fault",
            );
          }
          return named;
        })
      : [];
  const leader = committee[0] ?? "";
  const delayMs = options.delayMs ?? 2 * waits.portCallMs;
  const scope = scenario.config.scope;
  const keyPairs = scenario.keyPairs;

  /** The fault built, with what the run must show. */
  const built = (fields: {
    readonly run: EvalFaultRunOptions;
    readonly outcome: "committed" | "aborted";
    readonly reason?: string;
    readonly abortMembers?: readonly string[];
    readonly stagedLeaf?: number;
    /** What waits for the writes the fault delays; none when the fault delays no write. */
    readonly landed?: () => Promise<void>;
  }): BuiltEvalFault => {
    // Read when it is awaited, not when the fault is built: the writes it waits for are the ones the run started.
    const landed = fields.landed ?? ((): Promise<void> => Promise.resolve());
    return {
      fault,
      variant,
      regime,
      deviators,
      framed,
      stagedLeaf: fields.stagedLeaf ?? null,
      waits,
      options: { ...fields.run, config },
      expected: {
        outcome: fields.outcome,
        reason: fields.reason ?? null,
        abortMembers: fields.abortMembers ?? [],
        mustBlame: variant.blame === "deviators" ? deviators : [],
        mustNotBlame: variant.blame === "deviators" ? correct : committee,
        // The scenario says which members the record will list; a member at fault outside it stays idle.
        idle: deviators.filter(
          (memberId) => !scenario.agreementMembers.includes(memberId),
        ),
      },
      expectedFinalState: scenario.expectedFinalState,
      finalStateIsScope: configuredGranularityOf(scenario.config) === "packed",
      scopeEntryCount: scope.length,
      detection: detectionOf(variant.detection, {
        deviators,
        framed,
        quorum: scenario.config.endorsementQuorumSize,
      }),
      get landed(): Promise<void> {
        return landed();
      },
    };
  };

  switch (fault.id) {
    case "fabricated-value": {
      // The publisher attests the opening, but its source proof must fail.
      const key = scope[0];
      if (key === undefined) {
        throw new EvalFaultError("the fault needs a scope of one key at least");
      }
      return built({
        outcome: "committed",
        run: {
          members: withReaders(
            scenario,
            deviators,
            (reader, memberId) =>
              new ByzantineReader(reader, (view) =>
                withEntries(
                  view,
                  view.entries.map((entry) =>
                    entry.key === key
                      ? { ...entry, value: `${entry.value}-invalid` }
                      : entry,
                  ),
                  memberId,
                  keyPairs,
                ),
              ),
          ),
        },
      });
    }
    case "foreign-proof": {
      if (scope.length < 2) {
        throw new EvalFaultError(
          "the fault needs a scope of two keys at least: one whose entry is forged, one to lend its proof",
        );
      }
      return built({
        outcome: "committed",
        run: {
          // A proof supplied by its own publisher is B3 evidence; a peer
          // substituting a proof after publication is not.
          members: withReaders(
            scenario,
            deviators,
            (reader, memberId) =>
              new ByzantineReader(reader, (honest) => {
                const foreign = entryOf(honest, 1).proof;
                return withEntries(
                  honest,
                  honest.entries.map((entry, index) =>
                    index === 0 ? { ...entry, proof: foreign } : entry,
                  ),
                  memberId,
                  keyPairs,
                );
              }),
          ),
        },
      });
    }
    case "stale-record": {
      if (scenario.config.cutoffHeight < 1) {
        throw new EvalFaultError(
          "the fault needs a cut-off one height above the first, for a header below it",
        );
      }
      return built({
        outcome: "committed",
        run: {
          // The key of the member signs the header of the older height: a genuine attestation, of a version the run does not migrate.
          members: withReaders(
            scenario,
            deviators,
            (reader, memberId) =>
              new ByzantineReader(reader, (honest) =>
                signedViewOf(
                  { ...honest.header, height: honest.header.height - 1 },
                  honest.entries,
                  memberId,
                  keyPairs,
                ),
              ),
          ),
        },
      });
    }
    case "out-of-scope-key": {
      if (scope.includes(OUT_OF_SCOPE_KEY)) {
        throw new EvalFaultError(
          `the key ${OUT_OF_SCOPE_KEY} is in the scope, and cannot stand outside it`,
        );
      }
      return built({
        outcome: "committed",
        run: {
          // Every entry of the scope and one more, under a view root that commits to them all and a signature that verifies.
          members: withReaders(
            scenario,
            deviators,
            (reader, memberId) =>
              new ByzantineReader(reader, (honest) =>
                withEntries(
                  honest,
                  [
                    ...honest.entries,
                    {
                      key: OUT_OF_SCOPE_KEY,
                      value: "x",
                      proof: entryOf(honest, 0).proof,
                    },
                  ],
                  memberId,
                  keyPairs,
                ),
              ),
          ),
        },
      });
    }
    case "second-view": {
      const injectedViews = await injectedViewsOf(
        scenario,
        deviators.map((signer) => ({ signer, extractedBy: signer })),
        // A sound view of the first entry alone: another header, under the own name and key of the member.
        (honest, memberId, keys) =>
          withEntries(honest, [entryOf(honest, 0)], memberId, keys),
      );
      return built({ outcome: "committed", run: { injectedViews } });
    }
    case "foreign-digest": {
      const onConfiguration = variant.injectionPoint === "configuration";
      // The signature verifies under the key of the member, and over the endorsement of another digest: it binds the member to nothing of this run.
      const digests = Object.fromEntries(
        deviators.map((memberId) => [
          memberId,
          onConfiguration ? ANOTHER_CONFIGURATION_DIGEST : ANOTHER_PLAN_DIGEST,
        ]),
      );
      return built({
        outcome: "committed",
        run: onConfiguration
          ? { configEndorsementDigests: digests }
          : { dStarEndorsementDigests: digests },
      });
    }
    case "forged-view": {
      // Each member at fault signs, over a header that names a correct member: the key named does not sign it, and the key of the member at fault does.
      const injectedViews = await injectedViewsOf(
        scenario,
        deviators.map((signer, index) => ({
          signer,
          extractedBy: framed[index] ?? signer,
        })),
        (honest, memberId, keys) =>
          signedViewOf(
            {
              ...honest.header,
              viewRoot: anotherDigest(honest.header.viewRoot),
            },
            honest.entries,
            memberId,
            keys,
          ),
      );
      return built({ outcome: "committed", run: { injectedViews } });
    }
    case "off-plan-staging": {
      const leaf = stagedLeafOf(scenario);
      return built({
        // The escrow verifies every transaction and every block against d*, and refuses what is not of the plan.
        outcome: "aborted",
        reason: "staging-refused:proof-invalid",
        abortMembers: [leader],
        stagedLeaf: leaf,
        run: {
          writer: (transaction) =>
            transaction.index === leaf
              ? { ...transaction, value: OFF_PLAN_VALUE }
              : transaction,
          batchWriter: (batch) =>
            holdsLeaf(batch, leaf)
              ? { ...batch, blockRoot: anotherDigest(batch.blockRoot) }
              : batch,
        },
      });
    }
    case "withheld-signature": {
      // The member is left out of the round: the signatures are collected over the correct members alone.
      const round: QuorumRoundPolicy =
        variant.injectionPoint === "configuration"
          ? { configEndorsers: correct }
          : variant.injectionPoint === "c-star"
            ? { cStarEndorsers: correct }
            : { dStarEndorsers: correct };
      const shortage = variant.prescribed === "aborted";
      return built({
        outcome: shortage ? "aborted" : "committed",
        reason: shortage ? C_STAR_SHORTAGE : undefined,
        abortMembers: shortage ? deviators : [],
        run: { rounds: round },
      });
    }
    case "withheld-prepare":
      return built({
        outcome: "committed",
        run: { rounds: { preparers: correct } },
      });
    case "withheld-approval":
      return built({
        outcome: "committed",
        run: { rounds: { approvers: correct } },
      });
    case "omitted-transaction": {
      const leaf = stagedLeafOf(scenario);
      return built({
        // Right after the batch the escrow is asked for every leaf of it, and the one left out is missing.
        outcome: "aborted",
        reason: "plan-not-fully-staged",
        abortMembers: [leader],
        stagedLeaf: leaf,
        run: {
          writer: (transaction) =>
            transaction.index === leaf ? null : transaction,
          batchWriter: (batch) => (holdsLeaf(batch, leaf) ? null : batch),
        },
      });
    }
    case "delayed-transaction": {
      if (!Number.isFinite(delayMs) || delayMs <= 0) {
        throw new EvalFaultError(
          `the delay must be a positive number of milliseconds, got ${String(delayMs)}`,
        );
      }
      const leaf = stagedLeafOf(scenario);
      // The call answers within the budget of a call, or that budget ends the run before it does.
      const withinTheWait = delayMs < waits.portCallMs;
      const delaying = escrowOfDelayingWriter(
        scenario.target.target,
        leaf,
        delayMs,
      );
      return built({
        outcome: withinTheWait ? "committed" : "aborted",
        reason: withinTheWait ? undefined : "budget-exhausted",
        abortMembers: withinTheWait ? [] : [leader],
        stagedLeaf: leaf,
        run: { targetLedger: delaying.escrow },
        landed: delaying.landed,
      });
    }
    case "unsigned-view":
    case "silent-view": {
      // Neither a refused header nor an unanswered call enters the closure.
      const viewsOfTheOthers = await Promise.all(
        scenario.members
          .filter(
            ({ memberId }) =>
              scenario.agreementMembers.includes(memberId) &&
              !deviators.includes(memberId),
          )
          .map((member) => member.reader.extractView(scenario.config)),
      );
      const keys = new Set(
        viewsOfTheOthers.flatMap((view) => view.entries.map(({ key }) => key)),
      );
      const domains = new Set(scope.map((key) => scopeDomain(config, key)));
      const covered =
        scope.every((key) => keys.has(key)) &&
        (config.application?.domains ?? []).every((domain) =>
          domains.has(domain),
        );
      const members =
        fault.id === "silent-view"
          ? withSilentReaders(scenario, deviators)
          : withReaders(
              scenario,
              deviators,
              (reader) =>
                new ByzantineReader(reader, (honest) => ({
                  ...honest,
                  signature: new Uint8Array(64),
                })),
            );
      return built({
        outcome: covered ? "committed" : "aborted",
        reason: covered ? undefined : "merge-abort:incomplete-coverage",
        run: { members },
      });
    }
    case "silent-prepare":
    case "silent-approve": {
      const of = fault.id === "silent-prepare" ? "prepare" : "approve";
      // Quorum permits progress; it does not end this all-member round.
      // A silent call expires. Later members are pending only if the
      // shared round budget expires before they can be called.
      const quorumReachedWithoutThem =
        correct.length >= scenario.config.endorsementQuorumSize;
      return built({
        outcome: quorumReachedWithoutThem ? "committed" : "aborted",
        reason: quorumReachedWithoutThem
          ? undefined
          : of === "prepare"
            ? "escrow-not-prepared"
            : "insufficient-approvals",
        abortMembers: quorumReachedWithoutThem ? [] : deviators,
        run: {
          targetLedger: escrowOfSilentMembers(
            scenario.target.target,
            deviators,
            of,
          ),
        },
      });
    }
    case "duplicate-key-view": {
      return built({
        outcome: "committed",
        run: {
          members: withReaders(
            scenario,
            deviators,
            (reader, memberId) =>
              new ByzantineReader(reader, (honest) => {
                const first = entryOf(honest, 0);
                return withEntries(
                  honest,
                  [first, ...honest.entries],
                  memberId,
                  keyPairs,
                );
              }),
          ),
        },
      });
    }
    case "unequal-view": {
      if (scope.length < 2) {
        throw new EvalFaultError(
          "unequal-view needs a scope of at least two keys",
        );
      }
      const cfgWithEqual = { ...config, viewCheck: "equal" as const };
      return built({
        outcome: "committed",
        run: {
          config: cfgWithEqual,
          members: withReaders(
            { ...scenario, config: cfgWithEqual },
            deviators,
            (reader, memberId) =>
              new ByzantineReader(reader, (honest) =>
                withEntries(
                  honest,
                  honest.entries.slice(0, honest.entries.length - 1),
                  memberId,
                  keyPairs,
                ),
              ),
          ),
        },
      });
    }
    case "incomplete-consolidated-view": {
      const sample = await scenario.members[0].reader.extractView(
        scenario.config,
      );
      const truncated = sample.entries.slice(
        0,
        Math.max(0, sample.entries.length - 1),
      );
      const consolidatedViewOverride = {
        entries: truncated,
        digest: viewEntriesRoot(truncated),
      };
      return built({
        outcome: "aborted",
        reason: C_STAR_SHORTAGE,
        abortMembers: committee,
        run: { consolidatedViewOverride },
      });
    }
    case "primary-writer-takeover": {
      const approxUnits = Math.max(
        1,
        Math.ceil(scope.length / batchSizeOf(config)),
      );
      const halfUnits = Math.max(1, Math.floor(approxUnits / 2));
      return built({
        outcome: "committed",
        stagedLeaf: stagedLeafOf(scenario),
        run: {
          primaryWriterFault: {
            stallAfterUnits: approxUnits > 1 ? halfUnits : 0,
          },
        },
      });
    }
    case "partial-block-prestage": {
      return built({
        outcome: "committed",
        stagedLeaf: stagedLeafOf(scenario),
        run: {
          primaryWriterFault: {
            stallAfterUnits: 0,
            onStall: async (
              targetLedger,
              cStarLabel,
              dStarLabel,
              plan,
              nextUnit,
            ) => {
              if (nextUnit.kind !== "block" || nextUnit.batch.blockSize <= 1) {
                return;
              }
              const half = nextUnit.batch.blockSize >> 1;
              const sub = planBlock(plan.tree, nextUnit.batch.firstIndex, half);
              const granularity = configuredGranularityOf(config);
              const withBodies =
                granularity === "packed" || granularity === "digest";
              const txs = plan.tree.transactions.slice(
                nextUnit.batch.firstIndex,
                nextUnit.batch.firstIndex + half,
              );
              await targetLedger.storeBatch(cStarLabel, dStarLabel, {
                ...sub,
                entries: withBodies ? txs.map((tx) => planBodyHex(tx)) : [],
              });
            },
          },
        },
      });
    }
    case "silent-leader": {
      const leaderFault =
        variant.ref === "silent-leader/at-agreement"
          ? ("silent-at-agreement" as const)
          : variant.ref === "silent-leader/at-closure"
            ? ("silent-at-closure" as const)
            : ("silent-at-config" as const);
      return built({
        outcome: "aborted",
        reason: "leader",
        abortMembers: [leader],
        run: { leaderFault },
      });
    }
    case "expired-global-timeout": {
      const forward = forwardingTo(scenario.target.target);
      const expiredEscrow: ITargetLedger = {
        ...forward,
        commit: async () => {
          throw new EscrowDisciplineError(
            "commit-after-global-timeout",
            "target height exceeded globalTimeoutHeight delta_G",
          );
        },
      };
      return built({
        outcome: "aborted",
        reason: "commit-refused:commit-after-global-timeout",
        abortMembers: [leader],
        run: { targetLedger: expiredEscrow },
      });
    }
  }
}

// ---- What the run showed, against what it must show ---------------------------

/**
 * What a run showed, gathered once it is over, for the expectations of its
 * fault to be read against. The readings are the caller's to take: the
 * functions of the verifier over the evidence of the outcome, the events
 * its observer collected, the lines of its operation log, and the state of
 * the escrow.
 */
export interface EvalFaultObservation {
  readonly outcome: AresRunOutcome;
  /** The members the verifier names: judgeBlame over the evidence of the run. */
  readonly blamed: ReadonlySet<string>;
  /** Whether the verifier accepts the evidence of the run: judgeVerifies. */
  readonly verified: boolean;
  readonly events: readonly AresRunEvent[];
  readonly operations: readonly AresOperation[];
  /** The final state of the escrow as the run left it; null while it holds none. */
  readonly finalState: ReadonlyMap<string, string> | null;
  /** How many times the escrow was activated. */
  readonly activationCount: number;
  /** Whether the escrow committed. */
  readonly committed: boolean;
  /** The entries the escrow holds staged, with an entry or with a bit. */
  readonly stagedCount: number;
}

/** Whether two lists name the same members, whatever their order. */
function sameMembers(
  expected: readonly string[],
  held: readonly string[],
): boolean {
  const sorted = (members: readonly string[]): string[] => [...members].sort();
  return JSON.stringify(sorted(expected)) === JSON.stringify(sorted(held));
}

/** Whether a final state is the one expected, key for key and value for value. */
function sameState(
  expected: Readonly<Record<string, string>>,
  held: ReadonlyMap<string, string>,
): boolean {
  return (
    held.size === Object.keys(expected).length &&
    [...held.entries()].every(([key, value]) => expected[key] === value)
  );
}

/** How the members the verifier names differ from those it must name, in words; empty when they do not. */
function blameGap(
  expected: readonly string[],
  held: ReadonlySet<string>,
): string {
  const wanted = new Set(expected);
  const missing = expected.filter((memberId) => !held.has(memberId));
  const unexpected = [...held].filter((memberId) => !wanted.has(memberId));
  return [
    missing.length > 0 ? `does not name ${missing.join(", ")}` : "",
    unexpected.length > 0 ? `names ${unexpected.join(", ")}` : "",
  ]
    .filter((part) => part !== "")
    .join(", and ");
}

/**
 * How the members the verifier names differ from those the fault says it
 * must name, in words; empty when it names exactly those and nobody else.
 * This is the reading of the blame the deviations of a run are made of
 * (evalFaultDeviationsOf), on its own for a driver that reads it whatever
 * became of the run: the deviations of a run that ended other than as
 * prescribed say nothing of the blame.
 */
export function evalFaultBlameGap(
  built: BuiltEvalFault,
  blamed: ReadonlySet<string>,
): string {
  return blameGap(built.expected.mustBlame, blamed);
}

/** An outcome that is an abort. */
type AbortedOutcome = Extract<AresRunOutcome, { status: "aborted" }>;

/**
 * How an abort differs from the one the fault prescribes, in words: its
 * reason, and the members it names; empty when it is that abort.
 */
function abortGapsOf(
  built: BuiltEvalFault,
  outcome: AbortedOutcome,
): readonly string[] {
  const { expected } = built;
  return [
    outcome.reason !== expected.reason
      ? `the abort must be ${String(expected.reason)}, and is ${outcome.reason}`
      : "",
    sameMembers(outcome.members, expected.abortMembers)
      ? ""
      : `the abort must name [${expected.abortMembers.join(", ")}], and names [${outcome.members.join(", ")}]`,
  ].filter((gap) => gap !== "");
}

/**
 * Whether the run ended by the abort its fault prescribes, the one with its
 * reason naming the members it must name; true for a run that committed.
 * This is the reading of the abort the deviations of a run are made of
 * (evalFaultDeviationsOf), on its own for a driver that reads it whatever
 * else the run showed.
 */
export function evalFaultAbortIsAsPrescribed(
  built: BuiltEvalFault,
  outcome: AresRunOutcome,
): boolean {
  return (
    outcome.status !== "aborted" || abortGapsOf(built, outcome).length === 0
  );
}

/**
 * What a run showed that its fault does not prescribe: nothing for a run
 * that showed what it must. It reads the outcome and its reason, the
 * members the abort names, an escrow left uncommitted by an abort or
 * activated once by a commit, the state a commit delivers at packed, the
 * verdict of the verifier, exactly the members it must name, and the mark
 * of the detection in the lines of the operation log when the run kept one.
 * Nothing is asserted here: the caller reads the deviations, or asserts
 * that there are none.
 */
export function evalFaultDeviationsOf(
  built: BuiltEvalFault,
  observed: EvalFaultObservation,
): readonly string[] {
  const { expected, variant } = built;
  const { outcome } = observed;
  const deviations: string[] = [];
  const asShown =
    outcome.status === "committed"
      ? "committed"
      : `aborted (${outcome.reason}: ${outcome.detail})`;
  if (outcome.status !== expected.outcome) {
    // Nothing below reads well against an outcome other than the one prescribed.
    const must = expected.outcome === "aborted" ? "abort" : "commit";
    return [
      `the run must ${must}, and ${asShown}${
        expected.reason === null ? "" : `; the abort must be ${expected.reason}`
      }`,
    ];
  }
  if (outcome.status === "aborted") {
    deviations.push(...abortGapsOf(built, outcome));
    if (observed.committed || observed.activationCount !== 0) {
      deviations.push("an aborted run left the escrow committed");
    }
    if (
      observed.events.length > 0 &&
      observed.events.at(-1)?.type !== "aborted"
    ) {
      deviations.push("the last event of an aborted run must be the abort");
    }
  } else {
    if (!observed.committed || observed.activationCount !== 1) {
      deviations.push(
        `a committed run must activate the escrow once, and activated it ${observed.activationCount} time(s)`,
      );
    }
    if (observed.stagedCount !== built.scopeEntryCount) {
      deviations.push(
        `the escrow must hold the ${built.scopeEntryCount} entries of the plan, and holds ${observed.stagedCount}`,
      );
    }
    if (
      built.finalStateIsScope &&
      (observed.finalState === null ||
        !sameState(built.expectedFinalState, observed.finalState))
    ) {
      deviations.push("the final state of the escrow is not the scope");
    }
    if (variant.ref === "foreign-digest/on-d-star") {
      if (observed.verified)
        deviations.push(
          "the verifier did not flag the signed false plan endorsement",
        );
    } else if (!observed.verified) {
      deviations.push("the verifier does not accept the evidence of the run");
    }
  }
  const gap = evalFaultBlameGap(built, observed.blamed);
  if (gap !== "") {
    deviations.push(
      `the verifier must name exactly [${expected.mustBlame.join(
        ", ",
      )}], and ${gap}`,
    );
  }
  // A member the fault leaves outside the agreement record is idle from the
  // agreement round to the end, and holds no artifact in the evidence.
  const signersOf = (offers: readonly { readonly memberId: string }[]) =>
    offers.map((offer) => offer.memberId);
  for (const memberId of expected.idle) {
    const phase = outcome.stateMachines.find(
      (machine) => machine.memberId === memberId,
    )?.phase;
    if (phase !== MemberPhase.Idle) {
      deviations.push(
        `${memberId} is outside the agreement record, and ends the run ${String(phase)} instead of idle`,
      );
    }
    const { evidence } = outcome;
    const holds = [
      ...evidence.acceptedViews.map((view) => view.header.readerId),
      ...signersOf(evidence.cStarEndorsements),
      ...signersOf(evidence.dStarEndorsements),
      ...signersOf(evidence.approvals),
      ...evidence.trace.map((act) => act.proc),
    ].includes(memberId);
    if (holds) {
      deviations.push(
        `${memberId} is outside the agreement record, and holds an artifact in the evidence`,
      );
    }
  }
  // The delay leaves no mark when the run commits under it, and without a log there is no line to find.
  const detectionExpected =
    outcome.status === "aborted" || variant.prescribed !== "by-the-wait";
  if (detectionExpected && observed.operations.length > 0) {
    if (built.detection.firstIn(observed.operations) === null) {
      deviations.push(
        `nothing the run logged marks the detection of the fault (${variant.detection.kind})`,
      );
    }
  }
  return deviations;
}
