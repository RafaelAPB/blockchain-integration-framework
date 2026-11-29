/*
 * AresMigrationRun: in-process orchestration of the three Ares
 * sub-protocols for one migration instance (Protocols Agreement,
 * Initialization and Migration):
 *
 *  1. Agreement      - invitations + Q_e endorsements of digest(cfg) (P);
 *                      the agreement record is published to the run's log.
 *  2. Initialization - each member extracts a signed view and publishes it
 *                      to the log; the views of the log are checked and
 *                      merged (conflict decisions D, Merge, coverage check);
 *                      Q_e endorsements are collected on c* (E*) and on the
 *                      plan digest d* (E_d).
 *  3. Migration      - every correct member arms the escrow with the
 *                      endorsed tuple (c*, d*, leafCount, depth), and the
 *                      quorum of arms arms it; the transactions of the plan
 *                      are staged layer by layer with their index and proof,
 *                      a checkpoint per layer the escrow confirms; every
 *                      correct member approves the pair once the escrow
 *                      holds the whole plan; the single commit activates it;
 *                      the run closes with the decommissioning
 *                      (burn-on-source) of the source.
 *
 * Every member runs the Figure fig:stages state machine; every protocol
 * action appends a trace event (Definition 6); all signed artifacts are
 * assembled into the evidence bundle E(sigma) (Definition 8).
 *
 * A member moves to migrating only with E* and E_d (Invariant 4), and
 * consolidation merges the views of the run's log only: all correct members
 * merge the same views. A member that published no view, or two different
 * ones, is named in the evidence.
 *
 * The views are accepted in the proof format of the configuration: by
 * Merkle inclusion proofs, or - under "notarization" - by the signature of
 * the notary, a party distinct from the members, over every entry. The
 * notary's public key is the run's `notaryPublicKey` option.
 *
 * Asynchronous at the edges only: the ledger ports (ILedgerReader,
 * ISourceLedgerAnchor, ITargetLedger) answer with promises and are awaited
 * here, while every protocol decision in between stays a synchronous pure
 * function (view acceptance, Merge, endorsement evaluation, and the
 * invariant self-check over a plain escrow snapshot). The run reports its
 * progress as typed AresRunEvents through the optional `observer` option,
 * at the exact boundaries where the work is done.
 *
 * This is a single-process simulation: members, readers, and the writer are
 * driven by one orchestrator, quorum "collection" is the in-process
 * assembly of endorsement offers, and the ledgers stand behind the
 * ILedgerReader / ISourceLedgerAnchor / ITargetLedger ports.
 */

import {
  AresConfig,
  MigrationDetail,
  digestConfig,
  migrationDetailOf,
  proofFormatOf,
  validateAresConfig,
} from "./ares-cfg";
import {
  Endorsement,
  EndorsementEvaluation,
  MemberKeyPair,
  PublicKeyring,
  approvalDigest,
  evaluateEndorsements,
  isPublicKey,
  signDigestHex,
  signEndorsement,
} from "./crypto";
import {
  ILedgerReader,
  ISourceLedgerAnchor,
  SignedView,
  SourceDecommission,
  ViewRejectionReason,
  acceptSignedView,
  validateSignedViewStructure,
  viewHeaderDigest,
} from "./ledger-reader";
import {
  Conflict,
  DecisionRecord,
  defaultDecisionProposal,
  detectConflicts,
  decisionRecordDigest,
} from "./conflict";
import { ConsolidatedView, MergeAbortedError, mergeViews } from "./merge";
import {
  ApprovalRecord,
  CheckpointRecord,
  checkpointRecordDigest,
  EndorsedDecision,
  EvidenceBundle,
  RejectedViewRecord,
  SourceLedgerCommitment,
  TraceAction,
  TraceEvent,
} from "./judge";
import {
  AresPlanError,
  MigrationPlan,
  PlanLayer,
  buildPlanWithDigest,
  checkpointDigest,
} from "./plan";
import {
  ArmedPair,
  CommitRecord,
  EscrowDisciplineError,
  ITargetLedger,
  digestOfEscrowLabel,
  escrowLabelOf,
  readEscrowSnapshot,
} from "./target-ledger";
import { EscrowCommitRecord, EscrowEntry } from "./escrow-rules";
import { StagedPlanTransaction } from "./plan-digest";
import { MemberPhase, MemberStateMachine } from "./state-machine";
import { AresRunState } from "./invariants";
import { RunLog, ViewPublication } from "./run-log";
import { keccak256Hex } from "./canonical";

/** Typed failure of a misconfigured run (fail-closed public entry point). */
export class AresRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresRunError";
  }
}

/** One migration member with its reader access to the source. */
export interface MemberRuntime {
  readonly memberId: string;
  readonly keyPair: MemberKeyPair;
  /** The member's reader of the source state (typically itself). */
  readonly reader: ILedgerReader;
}

/** Controls who participates in each quorum round (fault-injection seam). */
export interface QuorumRoundPolicy {
  /** Members that return Sig_i(digest(cfg)); default: all. */
  readonly configEndorsers?: readonly string[];
  /** Per-conflict-key endorsers of the decision record; default: all. */
  readonly decisionEndorsers?: Readonly<Record<string, readonly string[]>>;
  /** Members that return Sig_i(c*); default: all. */
  readonly cStarEndorsers?: readonly string[];
  /** Members that return Sig_i(d*); default: all. */
  readonly dStarEndorsers?: readonly string[];
  /**
   * Members that arm the escrow with the endorsed tuple; default: every
   * member in migrating with a valid endorsement of both digests.
   */
  readonly armers?: readonly string[];
  /**
   * Per member, the tuple it arms instead of the endorsed one: a member
   * that arms a wrong tuple.
   */
  readonly armingTuples?: Readonly<Record<string, ArmingTuple>>;
  /**
   * Members that approve (c*, d*) on the escrow; default: every member in
   * migrating with a valid endorsement of both digests.
   */
  readonly approvers?: readonly string[];
}

/** What a member arms the escrow with: the labels and the size of the plan's tree. */
export interface ArmingTuple {
  readonly cStar: string;
  readonly dStar: string;
  readonly leafCount: number;
  readonly depth: number;
}

/**
 * The phases of a run, in execution order. Agreement and Migration are the
 * first and last protocol; Initialization runs as four phases: the
 * extraction of the signed views and their publication to the run's log,
 * the consolidation of the log's views (conflict decisions D and Merge),
 * and the Q_e endorsement rounds on c* and on the plan digest d*.
 */
export type AresRunPhase =
  | "agreement"
  | "extraction"
  | "consolidation"
  | "c-star-endorsement"
  | "plan-endorsement"
  | "migration";

/**
 * Typed progress events of a run, in emission order. Phase events bracket
 * the work of each phase; a phase that aborts is never finished - the
 * `aborted` event (always the last) names it instead. Events carry no
 * timing: an observer that measures takes its own clock reading.
 */
export type AresRunEvent =
  | { readonly type: "phase-started"; readonly phase: AresRunPhase }
  | { readonly type: "phase-finished"; readonly phase: AresRunPhase }
  | {
      /** A view of the log passed every acceptance check (Invariant 2). */
      readonly type: "view-accepted";
      readonly readerId: string;
      readonly viewRoot: string;
      readonly entryCount: number;
    }
  | {
      /**
       * A view was rejected: not signed by the member it names, a second
       * different header of a member, or failing acceptance (Invariant 2).
       */
      readonly type: "view-rejected";
      /** The reader the view names; "<unattributable>" when malformed. */
      readonly readerId: string;
      readonly reason: ViewRejectionReason;
      readonly detail: string;
    }
  | {
      /** A conflict was resolved by a quorum-endorsed decision record. */
      readonly type: "conflict-resolved";
      readonly decision: DecisionRecord;
      /** Distinct valid endorsements the decision collected. */
      readonly endorsementCount: number;
    }
  | {
      /** E_d reached Q_e: the plan is endorsed. */
      readonly type: "plan-endorsed";
      readonly dStarDigest: string;
      readonly leafCount: number;
      readonly depth: number;
      /** Distinct valid endorsements of d* collected. */
      readonly endorsementCount: number;
    }
  | {
      /**
       * A member armed the escrow. `armCount` is the arms the escrow holds
       * for the endorsed tuple: an arm of another tuple is not among them.
       */
      readonly type: "member-armed";
      readonly memberId: string;
      readonly armCount: number;
    }
  | {
      /** The quorum armed the escrow: the endorsed pair and the size of the plan. */
      readonly type: "escrow-armed";
      readonly cStarDigest: string;
      readonly dStarDigest: string;
      readonly leafCount: number;
      readonly depth: number;
    }
  | {
      /** Every transaction of one plan layer is staged in the escrow. */
      readonly type: "layer-staged";
      readonly layer: PlanLayer;
    }
  | {
      /** The checkpoint of a staged layer was recorded (Invariant 5). */
      readonly type: "checkpoint-recorded";
      readonly checkpoint: CheckpointRecord;
    }
  | {
      /** A member approved the endorsed pair on the escrow. */
      readonly type: "member-approved";
      readonly memberId: string;
      /** Distinct approvals recorded on the escrow so far. */
      readonly approvalCount: number;
    }
  | {
      /** The single commit transaction was recorded on the target. */
      readonly type: "commit-recorded";
      readonly commitRecord: CommitRecord;
    }
  | {
      /** The run aborted; always the last event of an aborted run. */
      readonly type: "aborted";
      readonly phase: AbortPhase;
      readonly reason: string;
      readonly detail: string;
      /** The state keys the abort is about, when it is about any. */
      readonly keys: readonly string[];
      /** The members the abort names, when it names any. */
      readonly members: readonly string[];
    };

export interface AresRunOptions {
  readonly config: AresConfig;
  readonly members: readonly MemberRuntime[];
  readonly pubKeyring: PublicKeyring;
  readonly sourceAnchor: ISourceLedgerAnchor;
  readonly targetLedger: ITargetLedger;
  readonly rounds?: QuorumRoundPolicy;
  /** Views submitted by Byzantine readers (fault-injection seam): each is published to the run's log in its reader's name. */
  readonly injectedViews?: readonly SignedView[];
  /** Overrides the default decision proposal per conflict key. */
  readonly decisionProposals?: Readonly<Record<string, DecisionRecord>>;
  /**
   * Fault-injection seam for Invariant 1 tests: memberId -> the config
   * digest the member actually signs (default: digest(cfg)).
   */
  readonly configEndorsementDigests?: Readonly<Record<string, string>>;
  /**
   * Fault-injection seam for the plan's endorsement: memberId -> the digest
   * the member actually signs (default: the d* it computed itself).
   */
  readonly dStarEndorsementDigests?: Readonly<Record<string, string>>;
  /**
   * Fault-injection seam for deviating writers: decides, for each
   * transaction of the plan, what the writer stages - the plan's
   * transaction by default, another (off-plan) one, or null to omit it.
   */
  readonly writer?: (
    transaction: StagedPlanTransaction,
  ) => StagedPlanTransaction | null;
  /**
   * Progress seam: receives one typed {@link AresRunEvent} at every
   * boundary where the run does work (phase start and finish, view
   * acceptance and rejection, conflict resolution, plan endorsement,
   * arming, staging, checkpoints, approvals, commit, abort).
   */
  readonly observer?: (event: AresRunEvent) => void;
  /**
   * How long the run waits for the ledgers, in milliseconds; ten minutes
   * each when omitted. A ledger that does not answer in time ends the run
   * with a typed abort that names the phase and the non-responder.
   */
  readonly budgets?: Partial<RunBudgets>;
  /**
   * Guardrail seam: invoked at every protocol state transition with the
   * state so far, the escrow included as a plain snapshot read off the
   * target ledger; scenario tests pass {@link checkInvariants} here so
   * every transition of the run is invariant-checked.
   */
  readonly invariantObserver?: (state: AresRunState) => void;
  /**
   * The public key of the run's notary: the party, distinct from the
   * members, whose signature proves the entries of a view under the proof
   * format "notarization" of the configuration. The run refuses, typed,
   * before any protocol state exists, under that format without a usable
   * one; under the other formats it is read by nothing.
   */
  readonly notaryPublicKey?: Uint8Array;
}

/**
 * How long a run waits for the ledgers, in milliseconds. Termination needs
 * it: a reader, an anchor or an escrow that never answers must not keep a
 * run waiting forever.
 */
export interface RunBudgets {
  /** One call to a ledger port, be it a reader, the source anchor or the escrow. */
  readonly portCallMs: number;
  /** A round of the run from its first call to its last: the extraction of
   * the views, the arming of the escrow, the collection of the approvals. */
  readonly roundMs: number;
  /** The staging of the plan, from its first transaction to its last read. */
  readonly stagingMs: number;
}

/** The budgets of a run that names none: ten minutes each. */
export const DEFAULT_RUN_BUDGETS: Readonly<RunBudgets> = {
  portCallMs: 10 * 60_000,
  roundMs: 10 * 60_000,
  stagingMs: 10 * 60_000,
};

/** The budgets of a run, those it names and the defaults for the rest; each a positive, finite number. */
function budgetsOf(
  named: Partial<RunBudgets> | undefined,
): Readonly<RunBudgets> {
  const budgets = { ...DEFAULT_RUN_BUDGETS, ...named };
  for (const [name, ms] of Object.entries(budgets)) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
      throw new AresRunError(
        `budget ${name} must be a positive number of milliseconds`,
      );
    }
  }
  return budgets;
}

/**
 * The deadline of a round. It starts with the round's first call, and each
 * call of the round gets what is left of the round, at most one call's
 * budget.
 */
class RoundBudget {
  private startedAt: number | null = null;

  constructor(
    private readonly roundMs: number,
    private readonly callMs: number,
    /** The round's budget, as the abort of an expiry names it. */
    private readonly name: string,
  ) {}

  /** The next call of the round: how long it may take, and the budget that limits it. */
  public get next(): { readonly ms: number; readonly name: string } {
    if (this.startedAt === null) {
      this.startedAt = Date.now();
    }
    const left = this.roundMs - (Date.now() - this.startedAt);
    return left <= this.callMs
      ? {
          ms: left,
          name: `what was left of the ${this.name} = ${this.roundMs} ms`,
        }
      : { ms: this.callMs, name: `budget portCallMs` };
  }
}

/** One budget as a call sees it: how long the call may take, and the budget that limits it. */
interface CallBudget {
  readonly ms: number;
  readonly name: string;
}

/** A ledger that did not answer within its budget: carries the abort that names it. */
class BudgetExceeded extends Error {
  constructor(readonly draft: AbortDraft) {
    super(draft.detail);
    this.name = "BudgetExceeded";
  }
}

/**
 * The phases an abort is reported in. Every failure inside Initialization
 * (extraction, consolidation, the c* and d* endorsement rounds) aborts as
 * "consolidation".
 */
export type AbortPhase = "agreement" | "consolidation" | "migration";

export type AresRunOutcome =
  | {
      readonly status: "committed";
      readonly consolidatedView: ConsolidatedView;
      readonly cStarDigest: string;
      /** d*, the endorsed plan digest the escrow was armed with. */
      readonly dStarDigest: string;
      readonly evidence: EvidenceBundle;
      readonly targetLedger: ITargetLedger;
      readonly stateMachines: readonly MemberStateMachine[];
      /**
       * What the burn-on-source step did, or null when the source port
       * cannot decommission (the source then stayed live).
       */
      readonly sourceDecommission: SourceDecommission | null;
      /** How much of each migrated record the escrow stores (the configuration's migration detail). */
      readonly migrationDetail: MigrationDetail;
    }
  | {
      readonly status: "aborted";
      readonly phase: AbortPhase;
      readonly reason: string;
      readonly detail: string;
      /** The state keys the abort is about, when it is about any. */
      readonly keys: readonly string[];
      /** The members the abort names, when it names any. */
      readonly members: readonly string[];
      readonly evidence: EvidenceBundle;
      readonly targetLedger: ITargetLedger;
      readonly stateMachines: readonly MemberStateMachine[];
      /** How much of each migrated record the escrow stores (the configuration's migration detail). */
      readonly migrationDetail: MigrationDetail;
    };

interface AbortDraft {
  readonly phase: AbortPhase;
  readonly reason: string;
  readonly detail: string;
  readonly keys: readonly string[];
  /** The members the abort names, when it names any. */
  readonly members?: readonly string[];
}

/** What Migration came to: an abort, or the commit and what the escrow holds. */
interface MigrationOutcome {
  /** Non-null when Migration aborted the run. */
  readonly abort: AbortDraft | null;
  readonly checkpoints: readonly CheckpointRecord[];
  /** What the burn-on-source step did; null when the run did not get there. */
  readonly sourceDecommission: SourceDecommission | null;
}

/** An escrow call the escrow refused: carries the abort that names the refusal. */
class EscrowRefused extends Error {
  constructor(readonly draft: AbortDraft) {
    super(draft.detail);
    this.name = "EscrowRefused";
  }
}

/**
 * Runs one complete Ares migration in-process. Construct one instance per
 * run: consolidation executes at most once per run, and any failure ends
 * the run with an evidence record.
 */
export class AresMigrationRun {
  private readonly config: AresConfig;
  private readonly cfgDigest: string;
  // The members as the run drives them: each with the reader the run
  // gave a budget to.
  private members: readonly MemberRuntime[];
  private readonly keyring: PublicKeyring;
  // The notary's public key: what the entries of a view verify under, in
  // the proof format "notarization" of the configuration.
  private readonly notaryPublicKey: Uint8Array | undefined;
  private readonly anchor: ISourceLedgerAnchor;
  private readonly targetLedger: ITargetLedger;
  private readonly rounds: QuorumRoundPolicy;
  private readonly budgets: Readonly<RunBudgets>;
  // The rounds' deadlines, and the phase the run is in: a ledger that does
  // not answer is named with the phase it was called in.
  private readonly extractionBudget: RoundBudget;
  private readonly armingBudget: RoundBudget;
  private readonly approvalBudget: RoundBudget;
  private readonly stagingBudget: RoundBudget;
  private currentPhase: AresRunPhase = "agreement";
  // The ports as given, for the evidence and the snapshots: once the
  // outcome is decided nothing waits on a budget any more.
  private readonly evidenceAnchor: ISourceLedgerAnchor;
  private readonly evidenceTarget: ITargetLedger;
  private readonly runLog: RunLog;
  /**
   * The members of the agreement record: those that signed the
   * configuration (Protocol 1 waits for a quorum and lists the absent
   * members). Consolidation merges their views and no others.
   */
  private agreementMembers: readonly string[] = [];
  private readonly stateMachines: MemberStateMachine[] = [];
  private readonly trace: TraceEvent[] = [];

  // Artifacts as the run produces them, so the evidence of an abort holds
  // everything produced before it.
  private readonly produced: {
    configEndorsements: Endorsement[];
    acceptedViews: SignedView[];
    rejectedViews: RejectedViewRecord[];
    endorsedDecisions: EndorsedDecision[];
    failedDecisions: EndorsedDecision[];
    consolidatedView: ConsolidatedView | null;
    cStarDigest: string | null;
    cStarEndorsements: Endorsement[];
    plan: MigrationPlan | null;
    dStarDigest: string | null;
    dStarEndorsements: Endorsement[];
    /** What the members signed when they approved (c*, d*) on the escrow. */
    approvals: ApprovalRecord[];
    checkpoints: CheckpointRecord[];
    commitRecord: CommitRecord | null;
    escrowCommitRecord: EscrowCommitRecord | null;
  } = {
    configEndorsements: [],
    acceptedViews: [],
    rejectedViews: [],
    endorsedDecisions: [],
    failedDecisions: [],
    consolidatedView: null,
    cStarDigest: null,
    cStarEndorsements: [],
    plan: null,
    dStarDigest: null,
    dStarEndorsements: [],
    approvals: [],
    checkpoints: [],
    commitRecord: null,
    escrowCommitRecord: null,
  };

  constructor(private readonly options: AresRunOptions) {
    this.config = options.config;
    this.cfgDigest = digestConfig(options.config);
    this.members = options.members;
    this.keyring = options.pubKeyring;
    this.notaryPublicKey = options.notaryPublicKey;
    this.budgets = budgetsOf(options.budgets);
    this.extractionBudget = new RoundBudget(
      this.budgets.roundMs,
      this.budgets.portCallMs,
      "extraction round's budget roundMs",
    );
    this.armingBudget = new RoundBudget(
      this.budgets.roundMs,
      this.budgets.portCallMs,
      "arming round's budget roundMs",
    );
    this.approvalBudget = new RoundBudget(
      this.budgets.roundMs,
      this.budgets.portCallMs,
      "approval round's budget roundMs",
    );
    this.stagingBudget = new RoundBudget(
      this.budgets.stagingMs,
      this.budgets.portCallMs,
      "staging budget stagingMs",
    );
    // Every port call of the protocol goes through a budget.
    this.evidenceAnchor = options.sourceAnchor;
    this.evidenceTarget = options.targetLedger;
    this.anchor = new BudgetedAnchor(options.sourceAnchor, this);
    this.targetLedger = new BudgetedTarget(options.targetLedger, this);
    this.rounds = options.rounds ?? {};
    this.runLog = new RunLog(this.keyring);
    for (const member of this.members) {
      this.stateMachines.push(new MemberStateMachine(member.memberId));
    }
    this.members = this.members.map((member) => ({
      ...member,
      reader: new BudgetedReader(member.reader, member.memberId, this),
    }));
  }

  /**
   * Runs the protocol. A ledger that did not answer within its budget ends
   * the run with an evidence-producing abort; any other failure of a port
   * surfaces as it is.
   */
  public async execute(): Promise<AresRunOutcome> {
    try {
      return await this.executePhases();
    } catch (error) {
      if (error instanceof BudgetExceeded) {
        return this.abort(error.draft);
      }
      throw error;
    }
  }

  private async executePhases(): Promise<AresRunOutcome> {
    validateAresConfig(this.config);
    this.validateRuntimeOrThrow();
    const leaderId = this.config.committee[0];

    // ---- Protocol Agreement -------------------------------------------------
    this.currentPhase = "agreement";
    this.emitEvent({ type: "phase-started", phase: "agreement" });
    const configEndorsements = this.collectConfigEndorsements();
    this.produced.configEndorsements = [...configEndorsements];
    const agreementAbort = this.checkQuorum(
      "agreement",
      this.cfgDigest,
      configEndorsements,
      "insufficient valid config endorsements",
      this.rounds.configEndorsers ?? this.config.committee,
    );
    if (agreementAbort !== null) {
      return this.abort(agreementAbort);
    }
    // The committee is agreed: its record opens the run's log.
    this.runLog.publishAgreement({
      config: this.config,
      cfgDigest: this.cfgDigest,
      endorsements: configEndorsements,
    });
    await this.emitInvariantSnapshot();
    this.traceEvent(
      leaderId,
      "sign",
      this.cfgDigest,
      "consortium formed; P collected",
    );
    this.emitEvent({ type: "phase-finished", phase: "agreement" });

    // ---- Protocol Initialization: extraction ------------------------------
    this.currentPhase = "extraction";
    this.emitEvent({ type: "phase-started", phase: "extraction" });
    const extractionAbort = await this.extractAndPublishViews();
    if (extractionAbort !== null) {
      return this.abort(extractionAbort);
    }
    await this.emitInvariantSnapshot();
    this.emitEvent({ type: "phase-finished", phase: "extraction" });

    // ---- Protocol Initialization: consolidation of the log's views --------
    this.currentPhase = "consolidation";
    this.emitEvent({ type: "phase-started", phase: "consolidation" });
    const accepted = await this.acceptLogViews();
    if (accepted.outcome !== null) {
      return this.abort(accepted.outcome);
    }
    const acceptedViews = accepted.acceptedViews;
    this.produced.acceptedViews = [...acceptedViews];
    const consolidation = this.consolidate(acceptedViews);
    this.produced.endorsedDecisions = [...consolidation.endorsedDecisions];
    this.produced.failedDecisions = [...consolidation.failedDecisions];
    if (consolidation.outcome !== null) {
      return this.abort(consolidation.outcome);
    }
    const viewStar = consolidation.consolidatedView;
    const cStar = viewStar.digest;
    this.produced.consolidatedView = viewStar;
    this.produced.cStarDigest = cStar;
    await this.emitInvariantSnapshot();
    this.emitEvent({ type: "phase-finished", phase: "consolidation" });

    // ---- Protocol Initialization: endorsement of c* -----------------------
    this.currentPhase = "c-star-endorsement";
    this.emitEvent({ type: "phase-started", phase: "c-star-endorsement" });
    const cStarEndorsements = this.collectCStarEndorsements(cStar);
    this.produced.cStarEndorsements = [...cStarEndorsements];
    const cStarAbort = this.checkQuorum(
      "consolidation",
      cStar,
      cStarEndorsements,
      "insufficient valid endorsements of c*",
      this.membersIn(MemberPhase.Consolidating),
    );
    if (cStarAbort !== null) {
      return this.abort(cStarAbort);
    }
    await this.emitInvariantSnapshot();
    this.emitEvent({ type: "phase-finished", phase: "c-star-endorsement" });

    // ---- Protocol Initialization: the plan and its endorsement ------------
    this.currentPhase = "plan-endorsement";
    this.emitEvent({ type: "phase-started", phase: "plan-endorsement" });
    let plan: MigrationPlan;
    try {
      plan = buildPlanWithDigest(viewStar, this.config);
    } catch (error) {
      if (error instanceof AresPlanError) {
        return this.abort({
          phase: "consolidation",
          reason: "plan-failed",
          detail: error.message,
          keys: [],
        });
      }
      throw error;
    }
    this.produced.plan = plan;
    const dStar = digestOfEscrowLabel(plan.tree.root);
    this.produced.dStarDigest = dStar;
    const dStarEndorsements = this.collectDStarEndorsements(viewStar);
    this.produced.dStarEndorsements = [...dStarEndorsements];
    const dStarRound = this.evaluateRound(dStar, dStarEndorsements);
    if (!dStarRound.quorumMet) {
      return this.abort({
        phase: "consolidation",
        reason: "insufficient valid endorsements of d*",
        detail: this.quorumDetail(dStarRound),
        keys: [],
        members: this.withholding(
          this.membersIn(MemberPhase.Consolidating),
          dStarRound,
        ),
      });
    }
    await this.emitInvariantSnapshot();
    this.emitEvent({
      type: "plan-endorsed",
      dStarDigest: dStar,
      leafCount: plan.tree.leafCount,
      depth: plan.tree.depth,
      endorsementCount: dStarRound.valid.length,
    });
    this.emitEvent({ type: "phase-finished", phase: "plan-endorsement" });

    // ---- Protocol Migration ---------------------------------------------------
    // A member moves to migrating only with E* and with E_d (Invariant 4):
    // both rounds reached Q_e above.
    this.currentPhase = "migration";
    this.emitEvent({ type: "phase-started", phase: "migration" });
    this.transitionAll(MemberPhase.Consolidating, MemberPhase.Migrating);
    this.traceEvent(
      leaderId,
      "adopt",
      dStar,
      "members adopt (view*, c*, P*, d*, E_d)",
    );
    let migration: MigrationOutcome;
    try {
      // The commit record carries the endorsements that verify (E* and
      // E_d, Invariant 4); an endorsement that does not verify stays in the
      // evidence, where the verifier records it against nobody.
      migration = await this.migrate(
        cStar,
        dStar,
        this.evaluateRound(cStar, cStarEndorsements).valid,
        dStarRound.valid,
      );
    } catch (error) {
      // A refusal of the escrow fails closed into an evidence-producing
      // abort that names the refusal. Any other port exception is not a
      // protocol outcome and surfaces as such.
      if (error instanceof EscrowRefused) {
        return this.abort(error.draft);
      }
      throw error;
    }
    if (migration.abort !== null) {
      return this.abort(migration.abort);
    }

    // Only members that entered Migrating terminate in Committed.
    this.transitionAll(MemberPhase.Migrating, MemberPhase.Committed);
    await this.emitInvariantSnapshot();
    this.emitEvent({ type: "phase-finished", phase: "migration" });

    const evidence = await this.assembleEvidence();

    return {
      status: "committed",
      consolidatedView: viewStar,
      cStarDigest: cStar,
      dStarDigest: dStar,
      evidence,
      targetLedger: this.targetLedger,
      stateMachines: this.stateMachines,
      sourceDecommission: migration.sourceDecommission,
      migrationDetail: migrationDetailOf(this.config),
    };
  }

  // ---- Agreement --------------------------------------------------------------

  private collectConfigEndorsements(): readonly Endorsement[] {
    const endorsers = this.rounds.configEndorsers ?? this.config.committee;
    const endorsements: Endorsement[] = [];
    for (const memberId of endorsers) {
      this.machineOf(memberId).transitionTo(MemberPhase.Invited);
      const member = this.memberOf(memberId);
      // A correct member signs digest(cfg) after verifying it holds the
      // configuration it agreed to. The override seam lets tests inject a
      // member that signs a digest of a DIFFERENT configuration (Invariant 1).
      const signedDigest =
        this.options.configEndorsementDigests?.[memberId] ?? this.cfgDigest;
      endorsements.push({
        memberId,
        signature: signEndorsement(
          this.cfgDigest,
          signedDigest,
          member.keyPair.privateKey,
        ),
      });
      this.machineOf(memberId).transitionTo(MemberPhase.Endorsed);
      this.traceEvent(
        memberId,
        "sign",
        signedDigest,
        "endorsed migration configuration",
      );
    }
    // The agreement record is signed by the members whose endorsement
    // verifies: they are the members of the run, the only ones whose views
    // the log takes. A member that signed another digest agreed to nothing.
    this.agreementMembers = this.evaluateRound(
      this.cfgDigest,
      endorsements,
    ).valid.map((offer) => offer.memberId);
    return endorsements;
  }

  // ---- Initialization: extraction and publication -----------------------------

  /**
   * Every member that endorsed the configuration extracts its view and
   * publishes it to the run's log; the views Byzantine readers submit are
   * published the same way. A member left out of the agreement round is
   * listed as absent in the agreement record, stays Idle and publishes
   * nothing; it takes no further part in the run.
   */
  private async extractAndPublishViews(): Promise<AbortDraft | null> {
    for (const member of this.members) {
      if (this.machineOf(member.memberId).phase !== MemberPhase.Endorsed) {
        continue;
      }
      this.machineOf(member.memberId).transitionTo(MemberPhase.Extracting);
      let view: SignedView;
      try {
        view = await member.reader.extractView(this.config);
      } catch (error) {
        // A reader that did not answer in time is named as such: the abort
        // of the budget ends the run.
        if (error instanceof BudgetExceeded) {
          throw error;
        }
        // A crashing reader is a crash fault: the run aborts with evidence
        // instead of letting a port exception escape (fail closed).
        return {
          phase: "consolidation",
          reason: "extraction-failed",
          detail: `reader ${member.memberId} failed to extract a view: ${
            error instanceof Error ? error.message : String(error)
          }`,
          keys: [],
          members: [member.memberId],
        };
      }
      this.traceEvent(
        member.memberId,
        "sign",
        safeTraceHeaderDigest(view),
        "signed view extracted at cut-off height",
      );
      this.machineOf(member.memberId).transitionTo(MemberPhase.Consolidating);
      this.recordPublication(this.runLog.publishView(view));
    }
    for (const view of this.options.injectedViews ?? []) {
      this.recordPublication(this.runLog.publishView(view));
    }
    return null;
  }

  /**
   * Keeps in the evidence what the log did not take as a member's view: a
   * view the member's key does not sign, and a second, different header of
   * a member (the log keeps its first).
   */
  private recordPublication(publication: ViewPublication): void {
    if (publication.outcome === "first" || publication.outcome === "repeated") {
      return;
    }
    const view = publication.view;
    const readerId = safeTraceReaderId(view);
    const reason: ViewRejectionReason =
      publication.outcome === "equivocation"
        ? "duplicate-reader-view"
        : publication.reason;
    const detail =
      publication.outcome === "equivocation"
        ? `member ${readerId} published a second, different view header (equivocation); the log keeps its first`
        : publication.detail;
    this.produced.rejectedViews.push({ view, reason, detail });
    this.traceEvent(
      readerId,
      "abort",
      safeTraceHeaderDigest(view),
      `view rejected: ${reason} (${detail})`,
    );
    this.emitEvent({ type: "view-rejected", readerId, reason, detail });
  }

  // ---- Initialization: consolidation of the log's views ----------------------

  /**
   * Per-view verification of the views of the log. Before merging, the run
   * waits until the log holds a header of every member of the agreement
   * record, or aborts naming the absent members: all correct members merge
   * the same views. A view of the log that fails a check is discarded and kept
   * as evidence, so an unsound view never contributes to view*.
   */
  private async acceptLogViews(): Promise<{
    readonly acceptedViews: readonly SignedView[];
    /** Non-null when the log is incomplete and the run must abort. */
    readonly outcome: AbortDraft | null;
  }> {
    const absent = this.runLog.absentMembers(this.agreementMembers);
    if (absent.length > 0) {
      return {
        acceptedViews: [],
        outcome: {
          phase: "consolidation",
          reason: "absent-members",
          detail:
            `the run's log holds no view header of ${absent.join(", ")}; ` +
            `every member of the agreement record must publish one before the merge`,
          keys: [],
          members: absent,
        },
      };
    }
    const commitment = {
      ledgerId: this.anchor.ledgerId,
      height: this.config.cutoffHeight,
      committedStateRoots: await this.anchor.committedStateRootsAt(
        this.config.cutoffHeight,
      ),
    };
    const acceptedViews: SignedView[] = [];
    for (const view of this.runLog.views()) {
      // The entries are verified in the proof format of the configuration:
      // under "notarization", against the notary's public key.
      const acceptance = acceptSignedView(
        view,
        this.config,
        commitment,
        this.keyring,
        this.notaryPublicKey,
      );
      if (acceptance.accepted) {
        acceptedViews.push(view);
        this.traceEvent(
          view.header.readerId,
          "accept",
          view.header.viewRoot,
          `view accepted (${view.entries.length} entries)`,
        );
        this.emitEvent({
          type: "view-accepted",
          readerId: view.header.readerId,
          viewRoot: view.header.viewRoot,
          entryCount: view.entries.length,
        });
      } else {
        this.produced.rejectedViews.push({
          view,
          reason: acceptance.reason,
          detail: acceptance.detail,
        });
        this.traceEvent(
          view.header.readerId,
          "abort",
          viewHeaderDigest(view.header),
          `view rejected: ${acceptance.reason} (${acceptance.detail})`,
        );
        this.emitEvent({
          type: "view-rejected",
          readerId: view.header.readerId,
          reason: acceptance.reason,
          detail: acceptance.detail,
        });
      }
    }
    return { acceptedViews, outcome: null };
  }

  private consolidate(acceptedViews: readonly SignedView[]): {
    /** Non-null when consolidation aborts the run. */
    readonly outcome: AbortDraft | null;
    readonly consolidatedView: ConsolidatedView;
    readonly endorsedDecisions: readonly EndorsedDecision[];
    readonly failedDecisions: readonly EndorsedDecision[];
  } {
    const conflicts = detectConflicts(acceptedViews);
    const endorsedDecisions: EndorsedDecision[] = [];
    const failedDecisions: EndorsedDecision[] = [];

    // Conflicts are resolved ONLY through quorum-endorsed decision records
    // (Invariant 3); a conflict whose decision attracts no quorum aborts.
    for (const conflict of conflicts) {
      const proposal =
        this.options.decisionProposals?.[conflict.key] ??
        defaultDecisionProposal(conflict, this.cfgDigest);
      const endorserIds =
        this.rounds.decisionEndorsers?.[conflict.key] ?? this.config.committee;
      const offers = this.collectDecisionEndorsements(
        proposal,
        conflict,
        endorserIds,
      );
      // Invariant 4: quorum counts DISTINCT committee members whose
      // signatures verify over exactly digest(delta_kappa).
      const evaluation = evaluateEndorsements(
        this.cfgDigest,
        decisionRecordDigest(proposal),
        offers,
        this.keyring,
        this.config.endorsementQuorumSize,
        new Set(this.config.committee),
      );
      const quorumMet = evaluation.quorumMet;
      if (quorumMet) {
        endorsedDecisions.push({
          record: proposal,
          endorsements: offers,
          quorumMet: true,
        });
        this.traceEvent(
          proposal.conflictKey,
          "accept",
          decisionRecordDigest(proposal),
          `decision record delta_kappa endorsed by ${evaluation.valid.length} members`,
        );
        this.emitEvent({
          type: "conflict-resolved",
          decision: proposal,
          endorsementCount: evaluation.valid.length,
        });
      } else {
        failedDecisions.push({
          record: proposal,
          endorsements: offers,
          quorumMet: false,
        });
        return {
          outcome: {
            phase: "consolidation",
            reason: "no-quorum-for-conflict",
            detail: `conflict on key ${conflict.key} attracted ${evaluation.valid.length} valid distinct endorsements, quorum Q_e = ${this.config.endorsementQuorumSize}`,
            keys: [conflict.key],
          },
          consolidatedView: { entries: [], digest: "" },
          endorsedDecisions,
          failedDecisions,
        };
      }
    }

    let viewStar: ConsolidatedView;
    try {
      viewStar = mergeViews({
        acceptedViews,
        cfg: this.config,
        decisions: endorsedDecisions.map((endorsed) => endorsed.record),
      });
    } catch (error) {
      if (error instanceof MergeAbortedError) {
        return {
          outcome: {
            phase: "consolidation",
            reason: `merge-abort:${error.kind}`,
            detail: error.message,
            keys: error.keys,
          },
          consolidatedView: { entries: [], digest: "" },
          endorsedDecisions,
          failedDecisions,
        };
      }
      throw error;
    }
    return {
      outcome: null,
      consolidatedView: viewStar,
      endorsedDecisions,
      failedDecisions,
    };
  }

  /**
   * Members validate a decision proposal against their accepted views and
   * the run configuration before signing; a proposal bound to a foreign cfg
   * digest or choosing a value outside the accepted candidates is withheld
   * by every correct member, so it cannot reach quorum.
   */
  private collectDecisionEndorsements(
    record: DecisionRecord,
    conflict: Conflict,
    endorserIds: readonly string[],
  ): readonly Endorsement[] {
    const withinCandidates = conflict.candidates.some(
      (candidate) =>
        candidate.readerId === record.chosenReaderId &&
        candidate.value === record.chosenValue,
    );
    if (!withinCandidates || record.cfgDigest !== this.cfgDigest) {
      return [];
    }
    const offers: Endorsement[] = [];
    for (const memberId of endorserIds) {
      // Only members participating in the run (past Agreement) sign.
      if (!this.machineOf(memberId).isActive()) {
        continue;
      }
      const member = this.memberOf(memberId);
      offers.push({
        memberId,
        signature: signEndorsement(
          this.cfgDigest,
          decisionRecordDigest(record),
          member.keyPair.privateKey,
        ),
      });
    }
    return offers;
  }

  // ---- Initialization: the endorsement rounds ---------------------------------

  private collectCStarEndorsements(cStar: string): readonly Endorsement[] {
    const endorsers = this.rounds.cStarEndorsers ?? this.config.committee;
    const endorsements: Endorsement[] = [];
    for (const memberId of endorsers) {
      // Only members participating in the run (past Agreement) sign.
      if (!this.machineOf(memberId).isActive()) {
        continue;
      }
      const member = this.memberOf(memberId);
      // Every correct member computes c* locally (deterministic Merge) and
      // signs the digest it computed; in the single-process simulation the
      // local recomputation is the same deterministic function call.
      endorsements.push({
        memberId,
        signature: signEndorsement(
          this.cfgDigest,
          cStar,
          member.keyPair.privateKey,
        ),
      });
      this.traceEvent(
        memberId,
        "sign",
        cStar,
        "endorsed consolidated view digest c*",
      );
    }
    return endorsements;
  }

  private collectDStarEndorsements(
    viewStar: ConsolidatedView,
  ): readonly Endorsement[] {
    const endorsers = this.rounds.dStarEndorsers ?? this.config.committee;
    const endorsements: Endorsement[] = [];
    for (const memberId of endorsers) {
      // Only members participating in the run (past Agreement) sign.
      if (!this.machineOf(memberId).isActive()) {
        continue;
      }
      const member = this.memberOf(memberId);
      // Every correct member derives the plan from view* and signs only the
      // d* it computed itself; in the single-process simulation the
      // derivation is the same deterministic function call, made here for
      // each member that answers. The override seam lets tests inject a
      // member that signs a foreign digest.
      const computed = digestOfEscrowLabel(
        buildPlanWithDigest(viewStar, this.config).tree.root,
      );
      const signedDigest =
        this.options.dStarEndorsementDigests?.[memberId] ?? computed;
      endorsements.push({
        memberId,
        signature: signEndorsement(
          this.cfgDigest,
          signedDigest,
          member.keyPair.privateKey,
        ),
      });
      this.traceEvent(
        memberId,
        "sign",
        signedDigest,
        "endorsed plan digest d*",
      );
    }
    return endorsements;
  }

  // ---- Migration ----------------------------------------------------------------

  /**
   * Migration on the escrow, in the order of the protocol: arm, stage
   * layer by layer with a checkpoint per layer, approvals once the escrow
   * holds the whole plan, the single commit, and the burn-on-source as the
   * last step. Every refusal of the escrow and every protocol condition
   * that fails becomes the abort that names it.
   */
  private async migrate(
    cStar: string,
    dStar: string,
    cStarEndorsements: readonly Endorsement[],
    dStarEndorsements: readonly Endorsement[],
  ): Promise<MigrationOutcome> {
    const leaderId = this.config.committee[0];
    const plan = this.produced.plan;
    if (plan === null) {
      throw new AresRunError("migrate: the plan is not built");
    }
    // The escrow knows the endorsed tuple as labels.
    const tuple = {
      cStar: escrowLabelOf(cStar),
      dStar: escrowLabelOf(dStar),
      leafCount: plan.tree.leafCount,
      depth: plan.tree.depth,
    };
    const leader = [leaderId];
    const soFar = (): MigrationOutcome => ({
      abort: null,
      checkpoints: [...this.produced.checkpoints],
      sourceDecommission: null,
    });

    // Arming is an act of the quorum: every correct member arms the escrow
    // with the endorsed tuple, and the first tuple that the quorum of
    // distinct members arms arms the escrow (the escrow was deployed at
    // initialization, its code digest bound in cfg).
    const armers =
      this.rounds.armers ??
      this.membersThatEndorsedBoth(
        cStar,
        cStarEndorsements,
        dStar,
        dStarEndorsements,
      );
    let announced = false;
    /**
     * Whether the escrow is armed with the endorsed tuple. Armed with
     * another tuple - by members that reached the quorum on it - is not
     * armed for this plan: nothing of the plan would stage.
     */
    const armedWithThePlan = async (): Promise<boolean> => {
      if (!(await this.targetLedger.isArmed())) {
        return false;
      }
      const armed = await this.targetLedger.armedPair();
      return (
        armed.cStar === tuple.cStar &&
        armed.dStar === tuple.dStar &&
        (await this.targetLedger.leafCount()) === tuple.leafCount &&
        (await this.targetLedger.depth()) === tuple.depth
      );
    };
    const announceArmed = async (): Promise<void> => {
      if (announced || !(await armedWithThePlan())) {
        return;
      }
      announced = true;
      this.traceEvent(
        leaderId,
        "adopt",
        dStar,
        `the quorum armed the escrow with (c*, d*) for ${plan.tree.leafCount} transactions`,
      );
      this.emitEvent({
        type: "escrow-armed",
        cStarDigest: cStar,
        dStarDigest: dStar,
        leafCount: plan.tree.leafCount,
        depth: plan.tree.depth,
      });
    };
    for (const memberId of armers) {
      // Only members participating in the run (in Migrating) arm.
      if (this.machineOf(memberId).phase !== MemberPhase.Migrating) {
        continue;
      }
      const armedTuple = this.rounds.armingTuples?.[memberId] ?? tuple;
      await this.escrowCall(
        (error) => ({
          phase: "migration",
          reason: `arm-refused:${error.violation}`,
          detail: error.message,
          keys: [],
          members: [memberId],
        }),
        () =>
          this.targetLedger.arm(
            memberId,
            armedTuple.cStar,
            armedTuple.dStar,
            armedTuple.leafCount,
            armedTuple.depth,
          ),
      );
      this.traceEvent(
        memberId,
        "arm",
        digestOfEscrowLabel(armedTuple.dStar),
        "armed the escrow with the tuple (c*, d*, leafCount, depth)",
      );
      // The arms the escrow recorded for the endorsed tuple so far: an arm
      // of another tuple is not among them.
      const arms = await this.targetLedger.arms(
        tuple.cStar,
        tuple.dStar,
        tuple.leafCount,
        tuple.depth,
      );
      this.emitEvent({
        type: "member-armed",
        memberId,
        armCount: arms.length,
      });
      await announceArmed();
    }
    // The run waits until the escrow is armed, or aborts naming the members
    // whose arm of the endorsed tuple is missing: a wrong tuple never arms it.
    await announceArmed();
    if (!announced) {
      const arms = await this.targetLedger.arms(
        tuple.cStar,
        tuple.dStar,
        tuple.leafCount,
        tuple.depth,
      );
      const missing = this.membersIn(MemberPhase.Migrating).filter(
        (memberId) => !arms.includes(memberId),
      );
      // Armed with another tuple, by members that reached the quorum on it.
      const armedWith = await this.targetLedger.armedPair();
      const armedElsewhere =
        armedWith.dStar === ""
          ? ""
          : `; the escrow is armed with another pair (${armedWith.cStar}, ${armedWith.dStar})`;
      return {
        ...soFar(),
        abort: {
          phase: "migration",
          reason: "escrow-not-armed",
          detail: `${arms.length} distinct members armed the escrow with the endorsed tuple, quorum Q_e = ${this.config.endorsementQuorumSize}${armedElsewhere}`,
          keys: [],
          members: missing,
        },
      };
    }

    // The writers stage the transactions of each layer, in plan order, each
    // with its leaf index and proof. The tree orders the leaves by their
    // hash, not by layer: a layer's transaction is found in it by content.
    const inTree = new Map(
      plan.tree.transactions.map((transaction) => [
        planContentKey(transaction),
        transaction,
      ]),
    );
    const processed: string[] = [];
    for (const layer of plan.layers) {
      const leaves: StagedPlanTransaction[] = [];
      for (const transaction of layer.transactions) {
        const asPlanned = inTree.get(planContentKey(transaction));
        if (asPlanned === undefined) {
          throw new AresRunError(
            `migrate: the plan tree misses a transaction of layer ${layer.index}`,
          );
        }
        leaves.push(asPlanned);
        // What the writer stages: the plan's transaction, unless the
        // writer deviates (fault-injection seam).
        const staged =
          this.options.writer === undefined
            ? asPlanned
            : this.options.writer(asPlanned);
        if (staged === null) {
          continue;
        }
        await this.escrowCall(
          (error) => ({
            phase: "migration",
            reason: `staging-refused:${error.violation}`,
            detail: `the transaction of layer ${asPlanned.layer} at leaf index ${asPlanned.index} (key ${asPlanned.key}): ${error.message}`,
            keys: [asPlanned.key],
            members: leader,
          }),
          () => this.targetLedger.stage(tuple.cStar, tuple.dStar, staged),
        );
      }
      // A layer is staged once the escrow holds every leaf of it; only then
      // is the checkpoint recorded (Invariant 5). A leaf the writer left out
      // is named here.
      const unstaged: StagedPlanTransaction[] = [];
      for (const leaf of leaves) {
        if (!(await this.targetLedger.isStaged(leaf.index))) {
          unstaged.push(leaf);
        }
      }
      if (unstaged.length > 0) {
        return {
          ...soFar(),
          abort: {
            phase: "migration",
            reason: "plan-not-fully-staged",
            detail: `after layer ${layer.index} was written the escrow holds ${leaves.length - unstaged.length} of its ${leaves.length} transactions; not staged: ${describeLeaves(unstaged)}`,
            keys: unstaged.map((transaction) => transaction.key),
            members: leader,
          },
        };
      }
      this.emitEvent({ type: "layer-staged", layer });
      processed.push(layer.layerDigest);
      const committed = {
        index: layer.index,
        layerDigest: layer.layerDigest,
        processedPrefixDigest: checkpointDigest(processed, cStar),
      };
      // The leader signs what the checkpoint commits to.
      const checkpoint: CheckpointRecord = {
        ...committed,
        recordedBy: leaderId,
        signature: signDigestHex(
          checkpointRecordDigest(committed),
          this.memberOf(leaderId).keyPair.privateKey,
        ),
      };
      this.produced.checkpoints.push(checkpoint);
      for (const machine of this.stateMachines) {
        // Only participating members (in Migrating) record checkpoints.
        if (machine.phase === MemberPhase.Migrating) {
          machine.recordCheckpoint();
        }
      }
      this.emitEvent({ type: "checkpoint-recorded", checkpoint });
      this.traceEvent(
        leaderId,
        "stage",
        layer.layerDigest,
        `layer ${layer.index} staged; checkpoint ${checkpoint.processedPrefixDigest}`,
      );
    }
    // After every layer, the escrow holds the whole plan.
    const held = await readEscrowSnapshot(this.targetLedger);
    if (!held.fullyStaged) {
      const unstaged: StagedPlanTransaction[] = [];
      for (const leaf of plan.tree.transactions) {
        if (!(await this.targetLedger.isStaged(leaf.index))) {
          unstaged.push(leaf);
        }
      }
      return {
        ...soFar(),
        abort: {
          phase: "migration",
          reason: "plan-not-fully-staged",
          detail: `after every layer was written the escrow holds ${held.stagedCount} of ${plan.tree.leafCount} transactions of the plan; not staged: ${describeLeaves(unstaged)}`,
          keys: unstaged.map((transaction) => transaction.key),
          members: leader,
        },
      };
    }

    // Every correct member approves the pair with its own key. A correct
    // member endorsed both digests, so by default exactly the members with a
    // valid endorsement of c* and of d* approve; the seam lets a test stage
    // a member that approves without having endorsed, or one that withholds.
    const approvers =
      this.rounds.approvers ??
      this.membersThatEndorsedBoth(
        cStar,
        cStarEndorsements,
        dStar,
        dStarEndorsements,
      );
    const approving: string[] = [];
    for (const memberId of approvers) {
      // Only members participating in the run (in Migrating) approve.
      if (this.machineOf(memberId).phase !== MemberPhase.Migrating) {
        continue;
      }
      await this.escrowCall(
        (error) => ({
          phase: "migration",
          reason: `approval-refused:${error.violation}`,
          detail: error.message,
          keys: [],
          members: [memberId],
        }),
        () => this.targetLedger.approve(memberId, tuple.cStar, tuple.dStar),
      );
      approving.push(memberId);
      // The member's own signature over its approval: what the judge
      // attributes the approval to it by.
      this.produced.approvals.push({
        memberId,
        signature: signDigestHex(
          approvalDigest(this.cfgDigest, cStar, dStar),
          this.memberOf(memberId).keyPair.privateKey,
        ),
      });
      this.traceEvent(
        memberId,
        "approve",
        dStar,
        "approved the pair (c*, d*) on the escrow",
      );
      this.emitEvent({
        type: "member-approved",
        memberId,
        approvalCount: approving.length,
      });
    }

    // The run waits until Q_e approvals are on the escrow, or aborts naming
    // the members that did not approve.
    const approved = await readEscrowSnapshot(this.targetLedger);
    const quorum = this.config.endorsementQuorumSize;
    if (approved.approvals.length < quorum) {
      const withheld = this.membersIn(MemberPhase.Migrating).filter(
        (memberId) => !approved.approvals.includes(memberId),
      );
      return {
        ...soFar(),
        abort: {
          phase: "migration",
          reason: "insufficient-approvals",
          detail: `${approved.approvals.length} distinct approvals are recorded on the escrow, quorum Q_e = ${quorum}`,
          keys: [],
          members: withheld,
        },
      };
    }

    // The writers submit the commit: the endorsed pair with both endorsement
    // lists and the checkpoint after the last layer are the core's record;
    // the escrow takes no argument.
    const finalCheckpoint = checkpointDigest(
      plan.layers.map((layer) => layer.layerDigest),
      cStar,
    );
    const record: CommitRecord = {
      cStar: tuple.cStar,
      cStarEndorsements,
      dStar: tuple.dStar,
      dStarEndorsements,
      finalCheckpoint,
    };
    await this.escrowCall(
      (error) => ({
        phase: "migration",
        reason: `commit-refused:${error.violation}`,
        detail: error.message,
        keys: [],
        members: leader,
      }),
      () => this.targetLedger.commit(record),
    );
    this.produced.commitRecord = record;
    this.emitEvent({ type: "commit-recorded", commitRecord: record });
    this.traceEvent(leaderId, "commit", cStar, "commit recorded on target");
    // What the escrow holds is the members' proof that the commit executed.
    const escrowCommitRecord = await this.targetLedger.commitRecord();
    this.produced.escrowCommitRecord = escrowCommitRecord;
    if (escrowCommitRecord === null) {
      return {
        ...soFar(),
        abort: {
          phase: "migration",
          reason: "commit-unrecorded",
          detail:
            "the escrow holds no commit record after it accepted the commit",
          keys: [],
          members: leader,
        },
      };
    }

    // Burn-on-source: the last step of Migration. Only now that the target
    // has committed may the source refuse further writes.
    const sourceDecommission = await this.decommissionSource();
    return { ...soFar(), sourceDecommission };
  }

  /**
   * The correct members of Migration, in committee order: those with a
   * valid endorsement of c* and of d*. A correct member arms and approves
   * a pair it endorsed.
   */
  private membersThatEndorsedBoth(
    cStar: string,
    cStarEndorsements: readonly Endorsement[],
    dStar: string,
    dStarEndorsements: readonly Endorsement[],
  ): readonly string[] {
    const endorsedDStar = new Set(
      this.evaluateRound(dStar, dStarEndorsements).valid.map(
        (offer) => offer.memberId,
      ),
    );
    return this.evaluateRound(cStar, cStarEndorsements)
      .valid.map((offer) => offer.memberId)
      .filter((memberId) => endorsedDStar.has(memberId));
  }

  /**
   * Runs one escrow call. A refusal of the escrow carries the discipline's
   * name for what went wrong: it becomes the abort `refused` describes.
   */
  private async escrowCall<T>(
    refused: (error: EscrowDisciplineError) => AbortDraft,
    call: () => Promise<T>,
  ): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof EscrowDisciplineError) {
        throw new EscrowRefused(refused(error));
      }
      throw error;
    }
  }

  /**
   * Burn-on-source: once the target has committed, the source port
   * decommissions the source so it refuses further writes to the migrated
   * state. A source port without `decommission` cannot, and the run
   * records that. The target is already committed when this runs, so a
   * failure can neither abort the run nor escape as an exception: it is
   * recorded in the outcome instead.
   */
  private async decommissionSource(): Promise<SourceDecommission | null> {
    if (this.anchor.decommission === undefined) {
      return null;
    }
    try {
      return await this.anchor.decommission();
    } catch (error) {
      return {
        ledgerId: this.anchor.ledgerId,
        namespaces: [],
        complete: false,
        failure: `source ${this.anchor.ledgerId} could not be decommissioned: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  // ---- Evidence and helpers ------------------------------------------------------

  /** The evidence bundle: every artifact the run produced so far. */
  private async assembleEvidence(): Promise<EvidenceBundle> {
    // Each read waits for one call's budget: a ledger that does not answer
    // leaves the field it fills empty, and never keeps the run from ending.
    const finalState = await this.readForEvidence(
      () => this.evidenceTarget.finalState(),
      null,
    );
    const finalTargetState: Record<string, string> | null =
      finalState === null ? null : Object.fromEntries(finalState.entries());
    const commitment: SourceLedgerCommitment = {
      ledgerId: this.evidenceAnchor.ledgerId,
      height: this.config.cutoffHeight,
      committedStateRoots: await this.readForEvidence(
        () =>
          this.evidenceAnchor.committedStateRootsAt(this.config.cutoffHeight),
        [],
      ),
    };
    return {
      config: this.config,
      cfgDigest: this.cfgDigest,
      migrationDetail: migrationDetailOf(this.config),
      configEndorsements: this.produced.configEndorsements,
      acceptedViews: this.produced.acceptedViews,
      rejectedViews: this.produced.rejectedViews,
      decisions: this.produced.endorsedDecisions,
      failedDecisions: this.produced.failedDecisions,
      consolidatedView: this.produced.consolidatedView,
      cStarDigest: this.produced.cStarDigest,
      cStarEndorsements: this.produced.cStarEndorsements,
      dStarDigest: this.produced.dStarDigest,
      dStarEndorsements: this.produced.dStarEndorsements,
      approvals: this.produced.approvals,
      checkpoints: this.produced.checkpoints,
      commitRecord: this.produced.commitRecord,
      escrowCommitRecord: this.produced.escrowCommitRecord,
      sourceLedgerCommitment: commitment,
      finalTargetState,
      trace: this.trace,
    };
  }

  /** Evaluates a quorum round: DISTINCT committee signatures over exactly the digest. */
  private evaluateRound(
    digestHex: string,
    endorsements: readonly Endorsement[],
  ): EndorsementEvaluation {
    // Invariant 4: only DISTINCT cfg.committee members' signatures over
    // exactly digestHex count toward Q_e (never outsiders, never duplicates).
    return evaluateEndorsements(
      this.cfgDigest,
      digestHex,
      endorsements,
      this.keyring,
      this.config.endorsementQuorumSize,
      new Set(this.config.committee),
    );
  }

  private quorumDetail(evaluation: EndorsementEvaluation): string {
    return `${evaluation.valid.length} valid distinct endorsements, quorum Q_e = ${this.config.endorsementQuorumSize}`;
  }

  /** Among `expected`, the members without a valid endorsement in the round. */
  private withholding(
    expected: readonly string[],
    evaluation: EndorsementEvaluation,
  ): readonly string[] {
    const valid = new Set(evaluation.valid.map((offer) => offer.memberId));
    return expected.filter((memberId) => !valid.has(memberId));
  }

  /** The abort of a quorum round that fell short, naming who withheld. */
  private checkQuorum(
    phase: AbortPhase,
    digestHex: string,
    endorsements: readonly Endorsement[],
    reason: string,
    expected: readonly string[],
  ): AbortDraft | null {
    const evaluation = this.evaluateRound(digestHex, endorsements);
    if (evaluation.quorumMet) {
      return null;
    }
    return {
      phase,
      reason,
      detail: this.quorumDetail(evaluation),
      keys: [],
      members: this.withholding(expected, evaluation),
    };
  }

  private async abort(draft: AbortDraft): Promise<AresRunOutcome> {
    const members = draft.members ?? [];
    const evidenceDigest = keccak256Hex({
      phase: draft.phase,
      reason: draft.reason,
      keys: draft.keys,
      members,
    });
    for (const machine of this.stateMachines) {
      if (machine.isActive()) {
        machine.abort(evidenceDigest);
      }
    }
    this.traceEvent(
      this.config.committee[0],
      "abort",
      evidenceDigest,
      `${draft.phase}: ${draft.reason} (${draft.detail})`,
    );
    const evidence = await this.assembleEvidence();
    await this.emitInvariantSnapshot();
    this.emitEvent({
      type: "aborted",
      phase: draft.phase,
      reason: draft.reason,
      detail: draft.detail,
      keys: draft.keys,
      members,
    });
    return {
      status: "aborted",
      phase: draft.phase,
      reason: draft.reason,
      detail: draft.detail,
      keys: draft.keys,
      members,
      evidence,
      targetLedger: this.targetLedger,
      stateMachines: this.stateMachines,
      migrationDetail: migrationDetailOf(this.config),
    };
  }

  private machineOf(memberId: string): MemberStateMachine {
    const machine = this.stateMachines.find(
      (candidate) => candidate.memberId === memberId,
    );
    if (machine === undefined) {
      throw new AresRunError(`no state machine for member ${memberId}`);
    }
    return machine;
  }

  private memberOf(memberId: string): MemberRuntime {
    const member = this.members.find(
      (candidate) => candidate.memberId === memberId,
    );
    if (member === undefined) {
      throw new AresRunError(`no runtime for member ${memberId}`);
    }
    return member;
  }

  /** The committee members whose state machine is in `phase`, in committee order. */
  private membersIn(phase: MemberPhase): readonly string[] {
    return this.config.committee.filter(
      (memberId) => this.machineOf(memberId).phase === phase,
    );
  }

  /**
   * Fail-closed preflight: a misconfigured runtime (member runtime outside
   * the committee, missing keyring entry, quorum policy referencing a
   * non-committee identity, no usable notary key under the notarization
   * proof format) must produce a typed error before any protocol state
   * is created, never a mid-run crash.
   */
  private validateRuntimeOrThrow(): void {
    // The notarization format verifies the entries of every view under the
    // notary's public key. Without a usable one each of them would fail
    // acceptance, and every member would answer for what the run lacks.
    if (
      proofFormatOf(this.config) === "notarization" &&
      !isPublicKey(this.notaryPublicKey)
    ) {
      throw new AresRunError(
        "the proof format notarization needs the public key of the notary (the notaryPublicKey option: the 33 or 65 bytes of a secp256k1 public key)",
      );
    }
    const committee = new Set(this.config.committee);
    const runtimeIds = new Set<string>();
    for (const member of this.members) {
      if (!committee.has(member.memberId)) {
        throw new AresRunError(
          `member runtime ${member.memberId} is not part of cfg.committee`,
        );
      }
      if (runtimeIds.has(member.memberId)) {
        throw new AresRunError(
          `duplicate member runtime for ${member.memberId}`,
        );
      }
      runtimeIds.add(member.memberId);
      const publicKey = this.keyring[member.memberId];
      if (publicKey === undefined) {
        throw new AresRunError(
          `no public key in the keyring for member ${member.memberId}`,
        );
      }
    }
    for (const memberId of this.config.committee) {
      if (!runtimeIds.has(memberId)) {
        throw new AresRunError(
          `committee member ${memberId} has no member runtime`,
        );
      }
    }
    const checkPolicy = (label: string, ids: readonly string[] | undefined) => {
      for (const memberId of ids ?? []) {
        if (!committee.has(memberId)) {
          throw new AresRunError(
            `${label} references non-committee member ${memberId}`,
          );
        }
      }
    };
    checkPolicy("rounds.configEndorsers", this.rounds.configEndorsers);
    checkPolicy("rounds.cStarEndorsers", this.rounds.cStarEndorsers);
    checkPolicy("rounds.dStarEndorsers", this.rounds.dStarEndorsers);
    checkPolicy("rounds.armers", this.rounds.armers);
    checkPolicy(
      "rounds.armingTuples",
      Object.keys(this.rounds.armingTuples ?? {}),
    );
    checkPolicy("rounds.approvers", this.rounds.approvers);
    for (const [conflictKey, ids] of Object.entries(
      this.rounds.decisionEndorsers ?? {},
    )) {
      checkPolicy(`rounds.decisionEndorsers[${conflictKey}]`, ids);
    }
  }

  private transitionAll(from: MemberPhase, to: MemberPhase): void {
    for (const machine of this.stateMachines) {
      if (machine.phase === from) {
        machine.transitionTo(to);
      }
    }
  }

  /**
   * Guardrail seam: emits the current run state to the (optional)
   * invariant observer. Scenario tests wire {@link checkInvariants} here so
   * every state transition of every run is self-checked. The escrow is read
   * once into a plain snapshot, so the observer never touches the port.
   */
  private async emitInvariantSnapshot(): Promise<void> {
    const observer = this.options.invariantObserver;
    if (observer === undefined) {
      return;
    }
    observer({
      config: this.config,
      evidence: await this.assembleEvidence(),
      pubKeyring: this.keyring,
      // The notary's key, when the run holds one.
      ...(this.notaryPublicKey === undefined
        ? {}
        : { notaryPublicKey: this.notaryPublicKey }),
      // Without a prototype-laden snapshot when the escrow does not answer.
      escrow: await this.readForEvidence(
        () => readEscrowSnapshot(this.evidenceTarget),
        undefined,
      ),
      stateMachines: this.stateMachines,
    });
  }

  /** Reads a ledger for the evidence; `fallback` when the ledger does not answer within a call's budget. */
  private async readForEvidence<T>(
    read: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    const budget = this.budgetOf("call");
    try {
      return await this.withinBudget(read(), budget.ms, () =>
        this.expired("ledger", "read for the evidence", [], budget),
      );
    } catch (error) {
      if (error instanceof BudgetExceeded) {
        return fallback;
      }
      throw error;
    }
  }

  /** The phase an abort is reported in: the one the run is in. */
  public abortPhase(): AbortPhase {
    return this.currentPhase === "agreement"
      ? "agreement"
      : this.currentPhase === "migration"
        ? "migration"
        : "consolidation";
  }

  /** The abort that a ledger's silence ends the run with. */
  public expired(
    ledger: string,
    call: string,
    members: readonly string[],
    budget: CallBudget,
  ): AbortDraft {
    return {
      phase: this.abortPhase(),
      reason: "budget-exhausted",
      detail: `the ${ledger} did not answer ${call} within ${Math.ceil(budget.ms)} ms (${budget.name})`,
      keys: [],
      members,
    };
  }

  /** Awaits one call of a ledger for at most `ms` milliseconds. */
  public async withinBudget<T>(
    call: Promise<T>,
    ms: number,
    onExpiry: () => AbortDraft,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new BudgetExceeded(onExpiry())),
        Math.max(0, ms),
      );
    });
    try {
      return await Promise.race([call, expiry]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The budget of the next ledger call: one call's, or what is left of the
   * round the call belongs to.
   */
  public budgetOf(
    kind: "call" | "extraction" | "arming" | "approval" | "staging",
  ): CallBudget {
    if (kind === "call") {
      return { ms: this.budgets.portCallMs, name: "budget portCallMs" };
    }
    const round = {
      extraction: this.extractionBudget,
      arming: this.armingBudget,
      approval: this.approvalBudget,
      staging: this.stagingBudget,
    }[kind];
    return round.next;
  }

  /** The member that drives Migration: it stages and submits the commit, and answers for the escrow. */
  public leaderOf(): string {
    return this.config.committee[0];
  }

  /** Progress seam: hands one typed event to the (optional) observer. */
  private emitEvent(event: AresRunEvent): void {
    this.options.observer?.(event);
  }

  private traceEvent(
    proc: string,
    act: TraceAction,
    artifactDigest: string,
    detail: string,
  ): void {
    this.trace.push({ proc, act, artifactDigest, detail });
  }
}

/** The content of a plan transaction: what finds it in the tree, whatever the order of the leaves. */
function planContentKey(transaction: {
  readonly layer: number;
  readonly key: string;
  readonly value: string;
}): string {
  return JSON.stringify([
    transaction.layer,
    transaction.key,
    transaction.value,
  ]);
}

/** The leaves of a plan that are not staged, in words, for the detail of an abort. */
function describeLeaves(unstaged: readonly StagedPlanTransaction[]): string {
  return unstaged
    .map(
      (transaction) =>
        `leaf ${transaction.index} (layer ${transaction.layer}, key ${transaction.key})`,
    )
    .join(", ");
}

/** Trace-safe header digest: malformed artifacts cannot crash the trace. */
function safeTraceHeaderDigest(view: SignedView): string {
  return validateSignedViewStructure(view).ok
    ? viewHeaderDigest(view.header)
    : "malformed-view";
}

/** Trace-safe reader attribution for untrusted views. */
function safeTraceReaderId(view: SignedView): string {
  const structure = validateSignedViewStructure(view);
  return structure.ok || typeof view?.header?.readerId === "string"
    ? view.header.readerId
    : "<unattributable>";
}

/** The kinds of budget a ledger call runs under. */
type CallBudgetKind = "call" | "extraction" | "arming" | "approval" | "staging";

/**
 * A reader every call to which waits for at most the extraction round's
 * budget: a reader that never answers is named in the abort.
 */
class BudgetedReader implements ILedgerReader {
  constructor(
    private readonly base: ILedgerReader,
    private readonly memberId: string,
    private readonly run: AresMigrationRun,
  ) {}

  public get readerId(): string {
    return this.base.readerId;
  }

  public get sourceLedgerId(): string {
    return this.base.sourceLedgerId;
  }

  public extractView(cfg: AresConfig): Promise<SignedView> {
    const budget = this.run.budgetOf("extraction");
    return this.run.withinBudget(this.base.extractView(cfg), budget.ms, () =>
      this.run.expired(
        `reader ${this.memberId} of ${this.base.sourceLedgerId}`,
        "extractView",
        [this.memberId],
        budget,
      ),
    );
  }
}

/** The source anchor, every call to which waits for at most one call's budget. */
class BudgetedAnchor implements ISourceLedgerAnchor {
  constructor(
    private readonly base: ISourceLedgerAnchor,
    private readonly run: AresMigrationRun,
  ) {}

  public get ledgerId(): string {
    return this.base.ledgerId;
  }

  public committedStateRootsAt(height: number): Promise<readonly string[]> {
    const budget = this.run.budgetOf("call");
    return this.run.withinBudget(
      this.base.committedStateRootsAt(height),
      budget.ms,
      () =>
        this.run.expired(
          `source anchor ${this.base.ledgerId}`,
          "committedStateRootsAt",
          [],
          budget,
        ),
    );
  }

  public get decommission(): (() => Promise<SourceDecommission>) | undefined {
    const decommission = this.base.decommission;
    if (decommission === undefined) {
      return undefined;
    }
    return () => {
      const budget = this.run.budgetOf("call");
      return this.run.withinBudget(
        decommission.call(this.base),
        budget.ms,
        () =>
          this.run.expired(
            `source anchor ${this.base.ledgerId}`,
            "decommission",
            [],
            budget,
          ),
      );
    };
  }
}

/** The escrow, every call to which waits for the budget of its round: one call's, or the round it belongs to. */
class BudgetedTarget implements ITargetLedger {
  constructor(
    private readonly base: ITargetLedger,
    private readonly run: AresMigrationRun,
  ) {}

  public get ledgerId(): string {
    return this.base.ledgerId;
  }

  /** One call under the budget of `kind`, naming `member` as the non-responder. */
  private under<T>(
    kind: CallBudgetKind,
    call: string,
    member: string | null,
    method: () => Promise<T>,
  ): Promise<T> {
    const budget = this.run.budgetOf(kind);
    // A call of no member in particular is the leader's: it drives Migration.
    const members = member === null ? [this.run.leaderOf()] : [member];
    return this.run.withinBudget(method(), budget.ms, () =>
      this.run.expired(`escrow ${this.base.ledgerId}`, call, members, budget),
    );
  }

  public arm(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    return this.under("arming", "arm", memberId, () =>
      this.base.arm(memberId, cStar, dStar, leafCount, depth),
    );
  }

  public stage(
    cStar: string,
    dStar: string,
    transaction: StagedPlanTransaction,
  ): Promise<void> {
    return this.under("staging", "stage", null, () =>
      this.base.stage(cStar, dStar, transaction),
    );
  }

  public isStaged(leafIndex: number): Promise<boolean> {
    return this.under("staging", "isStaged", null, () =>
      this.base.isStaged(leafIndex),
    );
  }

  public approve(
    memberId: string,
    cStar: string,
    dStar: string,
  ): Promise<void> {
    return this.under("approval", "approve", memberId, () =>
      this.base.approve(memberId, cStar, dStar),
    );
  }

  public commit(record: CommitRecord): Promise<void> {
    return this.under("call", "commit", null, () => this.base.commit(record));
  }

  public armedPair(): Promise<ArmedPair> {
    return this.under("call", "armedPair", null, () => this.base.armedPair());
  }

  public arms(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    return this.under("call", "arms", null, () =>
      this.base.arms(cStar, dStar, leafCount, depth),
    );
  }

  public leafCount(): Promise<number> {
    return this.under("call", "leafCount", null, () => this.base.leafCount());
  }

  public depth(): Promise<number> {
    return this.under("call", "depth", null, () => this.base.depth());
  }

  public stagedCount(): Promise<number> {
    return this.under("call", "stagedCount", null, () =>
      this.base.stagedCount(),
    );
  }

  public fullyStaged(): Promise<boolean> {
    return this.under("call", "fullyStaged", null, () =>
      this.base.fullyStaged(),
    );
  }

  public approvals(): Promise<readonly string[]> {
    return this.under("call", "approvals", null, () => this.base.approvals());
  }

  public commitRecord(): Promise<EscrowCommitRecord | null> {
    return this.under("call", "commitRecord", null, () =>
      this.base.commitRecord(),
    );
  }

  public finalState(): Promise<ReadonlyMap<string, string> | null> {
    return this.under("call", "finalState", null, () => this.base.finalState());
  }

  public stagedEntries(): Promise<readonly EscrowEntry[]> {
    return this.under("call", "stagedEntries", null, () =>
      this.base.stagedEntries(),
    );
  }

  public isArmed(): Promise<boolean> {
    return this.under("call", "isArmed", null, () => this.base.isArmed());
  }

  public isCommitted(): Promise<boolean> {
    return this.under("call", "isCommitted", null, () =>
      this.base.isCommitted(),
    );
  }

  public activationCount(): Promise<number> {
    return this.under("call", "activationCount", null, () =>
      this.base.activationCount(),
    );
  }
}
