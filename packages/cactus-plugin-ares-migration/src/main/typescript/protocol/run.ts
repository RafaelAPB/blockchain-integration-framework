/*
 * AresMigrationRun: in-process orchestration of the three Ares
 * sub-protocols for one migration instance (Protocols Agreement,
 * Initialization and Migration):
 *
 *  1. Agreement      - invitations + Q_e endorsements of digest(cfg) (P);
 *                      the agreement record is published to the run's log,
 *                      and lists the members whose endorsement verifies: the
 *                      committee of the run. A member outside it stays Idle.
 *  2. Initialization - members publish signed headers to the log and send
 *                      their views off-log. The leader signs the closure of
 *                      the first accepted headers. Every listed header must
 *                      be opened; valid views are merged subject to conflict
 *                      decisions and scope coverage. Members endorse c*
 *                      (E*) and the plan digest d* (E_d).
 *  3. Migration      - one relayer submits the target calls. Members authorize
 *                      their own prepares and approvals; the leader stages
 *                      batches, checkpoints them, and submits the single
 *                      commit after approval quorum. Source decommissioning
 *                      (burn-on-source) follows commit.
 *
 * Prepare and approval rounds attempt every participating member in committee
 * order while the round has time left. Quorum allows progress but does not
 * stop the remaining calls. A silent call costs its budget; members not
 * reached by the round deadline are pending, not absent.
 *
 * Every member runs the Figure fig:stages state machine; every protocol
 * action appends a trace event (Definition 6); all signed artifacts are
 * assembled into the evidence bundle E(sigma) (Definition 8).
 *
 * A member moves to migrating only with E* and E_d (I5), and
 * consolidation uses only the signed closure. A refused header is not a
 * missing opening: merge proceeds if the accepted views cover the scope.
 * An unauthenticated header is not evidence against its purported signer.
 *
 * The views are accepted in the proof format of the configuration: by
 * Merkle inclusion proofs, or - under "notarization" - by a signature over
 * every entry. A notarization is made by the reader of the node of the
 * designated notary member, with a key pair of its own; that
 * member is trusted for what its reader read. The key is bound by the
 * endorsed configuration.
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
  IMigrationInvitation,
  MigrationGranularity,
  RunBudgets,
  digestConfig,
  configuredGranularityOf,
  endorsedNotaryKey,
  runBudgetsOf,
  validateAresConfig,
} from "./ares-cfg";
import { evaluateB1Bindings } from "../evidence/judge-bindings";
import { planGeneratorCodeDigest } from "./code-digests";
import {
  Endorsement,
  EndorsementEvaluation,
  MemberKeyPair,
  PublicKeyring,
  approvalDigest,
  evaluateEndorsements,
  signDigestHex,
  signEndorsement,
  verifyDigestHex,
} from "../cryptography/crypto";
import {
  ILedgerReader,
  ISourceLedgerAnchor,
  SignedView,
  SourceDecommission,
  ViewRejectionReason,
  ViewAcceptance,
  acceptSignedView,
  canonicalViewOrder,
  validateSignedViewStructure,
  viewEntriesRoot,
  viewHeaderDigest,
} from "../views/ledger-reader";
import { ConfirmationWaitExpired } from "../views/confirmation-wait";
import {
  Conflict,
  DecisionRecord,
  defaultDecisionProposal,
  detectConflicts,
  decisionRecordDigest,
} from "../views/conflict";
import {
  ConsolidatedView,
  MergeAbortedError,
  mergeViews,
} from "../views/merge";
import {
  AgreementSignature,
  ApprovalRecord,
  AttendedRound,
  CheckpointRecord,
  checkpointRecordDigest,
  EndorsedDecision,
  EvidenceBundle,
  isVettedRun,
  RejectedViewRecord,
  RoundAttendance,
  RoundEnding,
  SourceLedgerCommitment,
  TraceAction,
  TraceEvent,
} from "../evidence/judge";
import { collectSourceProofs, ISourceProof } from "../evidence/judge-source";
import {
  JudgeRoundMessage,
  roundStatementDigest,
  SignedRoundStatement,
} from "../evidence/judge-statements";
import {
  AresPlanError,
  MigrationPlan,
  PlanLayer,
  buildPlanWithDigest,
  checkpointDigest,
  stagingUnitsOf,
} from "../migration/plan";
import {
  PreparedPair,
  CommitRecord,
  EscrowDisciplineError,
  ITargetLedger,
  IMigratorInspection,
  MigratorInspectionRefusal,
  digestOfEscrowLabel,
  escrowLabelOf,
  readEscrowSnapshot,
} from "../migration/target-ledger";
import {
  EscrowCommitRecord,
  EscrowEntry,
  EscrowGranularity,
  StagedPlanBatch,
} from "../migration/escrow-rules";
import { StagedPlanTransaction } from "../migration/plan-digest";
import { MemberPhase, MemberStateMachine } from "./state-machine";
import { AresRunState } from "../evidence/invariants";
import {
  IRunLog,
  ISignedViewHeader,
  RunLog,
  RunLogRecordConflictError,
  agreementRecordDigest,
  viewClosureDigest,
} from "../evidence/run-log";
import {
  IViewOpening,
  IViewTransport,
  InMemoryViewTransport,
} from "../views/view-transport";
import { copyArtifact } from "../evidence/artifact-copy";
import { keccak256Hex } from "../cryptography/canonical";
import {
  ApprovalCheck,
  ProtocolPayload,
  SignedProtocolRecord,
  SignedCommitRecord,
  firstEndorsements,
  signProtocolRecord,
} from "../evidence/protocol-record";
import {
  AresOperation,
  AresOperationFields,
  LateAnswerOperation,
  LedgerCallOutcome,
  OperationBase,
  OperationLog,
  numberedOperation,
  runEventFields,
} from "../evidence/operation-log";

/** Typed failure of a misconfigured run (fail-closed public entry point). */
export class AresRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresRunError";
  }
}

/** One migration member with its reader access to the source. */
export interface MemberRuntime {
  /** Locally provisioned invitation and trusted code pin, not fields read from the proposal. */
  readonly expectedInstance?: IMigrationInvitation;
  readonly expectedRuntimeCodeDigest?: string;
  readonly memberId: string;
  readonly keyPair: MemberKeyPair;
  /** The member's reader of the source state (typically itself). */
  readonly reader: ILedgerReader;
  /** Independent target RPC view used for the member's pre-approval checks. */
  readonly targetLedger?: ITargetLedger;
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
   * Members that prepare the escrow with the endorsed tuple when the round
   * reaches them, in committee order; default: every member in migrating
   * with a valid endorsement of both digests. A member of the round outside
   * the list withholds its prepare: it is not called, and the abort names it
   * when the quorum is missed. The remaining members are still reached.
   */
  readonly preparers?: readonly string[];
  /**
   * Per member, the tuple it prepares instead of the endorsed one: a member
   * that prepares a wrong tuple.
   */
  readonly preparingTuples?: Readonly<Record<string, PreparingTuple>>;
  /**
   * Members that approve (c*, d*) on the escrow when the round reaches
   * them, in committee order; default: every member in migrating with a
   * valid endorsement of both digests. A member of the round outside the
   * list withholds its approval: it is not called, and the abort names it
   * when the quorum is missed. A quorum need not be unanimous.
   */
  readonly approvers?: readonly string[];
}

/** What a member prepares the escrow with: the labels and the size of the plan's tree. */
export interface PreparingTuple {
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

/** Disjoint intervals within extraction (closure) or migration. Verification
 * occurs once per executed member check, not once per approval collected. */
export type AresRunSubphase = "closure" | "prepare" | "verification";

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
      readonly type: "subphase-started" | "subphase-finished";
      readonly phase: AresRunSubphase;
      readonly memberId?: string;
    }
  | {
      /** A view of the log passed every acceptance check (I3). */
      readonly type: "view-accepted";
      readonly readerId: string;
      readonly viewRoot: string;
      readonly entryCount: number;
    }
  | {
      /**
       * A view was rejected: not signed by the member it names, a second
       * different header of a member, or failing acceptance (I3).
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
       * A call of a member stayed silent until its budget ended: the member
       * is absent from the round, and the round goes on to the next member.
       * The evidence records it as absent, and nobody is blamed.
       */
      readonly type: "member-absent";
      readonly round: AttendedRound;
      readonly memberId: string;
      /** The budget the call was given, in milliseconds. */
      readonly budgetMs: number;
    }
  | {
      /**
       * A member prepared the escrow. `prepareCount` is the prepares the escrow holds
       * for the endorsed tuple: an prepare of another tuple is not among them.
       */
      readonly type: "member-prepared";
      readonly memberId: string;
      readonly prepareCount: number;
    }
  | {
      /** The quorum prepared the escrow: the endorsed pair and the size of the plan. */
      readonly type: "escrow-prepared";
      readonly cStarDigest: string;
      readonly dStarDigest: string;
      readonly leafCount: number;
      readonly depth: number;
    }
  | {
      /** Every transaction of one plan layer is staged in the escrow (packed: a batch is a layer). */
      readonly type: "layer-staged";
      readonly layer: PlanLayer;
    }
  | {
      /** A block of the plan is staged in the escrow with one proof (digest and packed digest: a batch is a block). */
      readonly type: "batch-staged";
      readonly batch: StagedPlanBatch;
    }
  | {
      /** The checkpoint of a staged batch was recorded (I6). */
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
      readonly commitRecord: SignedCommitRecord;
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
  /** One authenticated ordered log per run. Default: volatile and in-process. */
  readonly runLog?: IRunLog;
  /** One whole-view mailbox per invitee. Calls are bounded by the run. */
  readonly viewTransport?: IViewTransport;
  /** Views submitted by Byzantine readers (fault-injection seam): each is published to the run's log in its reader's name. */
  readonly injectedViews?: readonly SignedView[];
  /** Overrides the default decision proposal per conflict key. */
  readonly decisionProposals?: Readonly<Record<string, DecisionRecord>>;
  /**
   * Fault-injection seam for I1 tests: memberId -> the config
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
   * transaction by default, another (off-plan) one, or null to omit it. It
   * acts at packed, where a batch holds one transaction.
   */
  readonly writer?: (
    transaction: StagedPlanTransaction,
  ) => StagedPlanTransaction | null;
  /**
   * Fault-injection seam for deviating writers at digest and packed digest,
   * where a batch is a block with one proof: decides, for each block of the
   * plan, what the writer stages - the plan's block by default, another one,
   * or null to omit it.
   */
  readonly batchWriter?: (batch: StagedPlanBatch) => StagedPlanBatch | null;
  /**
   * Progress seam: receives one typed {@link AresRunEvent} at every
   * boundary where the run does work (phase start and finish, view
   * acceptance and rejection, conflict resolution, plan endorsement,
   * preparing, staging, checkpoints, approvals, commit, abort).
   */
  readonly observer?: (event: AresRunEvent) => void;
  /**
   * Guardrail seam: invoked at every protocol state transition with the
   * state so far, the escrow included as a plain snapshot read off the
   * target ledger; scenario tests pass {@link checkInvariants} here so
   * every transition of the run is invariant-checked.
   */
  readonly invariantObserver?: (state: AresRunState) => void;
  /**
   * Operation log seam: the run hands every operation it performs to the
   * sink, in order, as it happens - every event of {@link observer} and
   * every call it makes to a ledger port, with the duration and the outcome
   * of the call. The run keeps no file: the sink writes where its owner
   * wants the lines.
   */
  readonly operationLog?: OperationLog;
  /** Legacy compatibility assertion, not a source of notary authority. */
  readonly notaryPublicKey?: Uint8Array;
}

export type { RunBudgets } from "./ares-cfg";
export { DEFAULT_RUN_BUDGETS } from "./ares-cfg";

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

  /**
   * What the round has left, in milliseconds: the whole of it before the
   * round's first call, and nothing - a negative number - once it is spent.
   */
  public get left(): number {
    return this.startedAt === null
      ? this.roundMs
      : this.roundMs - (Math.floor(performance.now()) - this.startedAt);
  }

  /**
   * The next call of the round: how long it may take, and the budget that
   * limits it. A round whose budget is spent gives a call none: the call is
   * not made.
   */
  public get next(): CallBudget {
    const left = this.left;
    this.startedAt ??= Math.floor(performance.now());
    if (left <= 0) {
      return {
        ms: 0,
        name: `the ${this.name} = ${this.roundMs} ms was spent before the call`,
        by: "round",
        spent: true,
      };
    }
    return left <= this.callMs
      ? {
          ms: left,
          name: `what was left of the ${this.name} = ${this.roundMs} ms`,
          by: "round",
        }
      : { ms: this.callMs, name: "budget portCallMs", by: "call" };
  }
}

/**
 * One budget as a call sees it: how long the call may take, and the budget
 * that limits it.
 */
interface CallBudget {
  /**
   * How long the call may take, in milliseconds. Always positive for a call
   * that is made: a round whose budget is spent leaves nothing to wait for.
   */
  readonly ms: number;
  readonly name: string;
  /**
   * What limits the call: `call`, its own budget; `round`, what is left of
   * the round it belongs to.
   */
  readonly by: "call" | "round";
  /**
   * True when the budget of the round is spent: the call gets none of it, is
   * not made, and the run aborts naming the round.
   */
  readonly spent?: true;
}

/** A ledger that did not answer within its budget: carries the abort that names it. */
class BudgetExceeded extends Error {
  constructor(
    readonly draft: AbortDraft,
    /** The budget the call was given. */
    readonly budget: CallBudget,
  ) {
    super(draft.detail);
    this.name = "BudgetExceeded";
  }
}

/** A call of a ledger port as the log of its late answer names it. */
interface LateCall {
  readonly kind: "escrow-call" | "reader-call" | "anchor-call";
  readonly method: string;
  readonly member: string | null;
}

/** What the log says of a late answer. */
type LateAnswer = Omit<LateAnswerOperation, keyof OperationBase | "kind">;

/**
 * The phases an abort is reported in. Every failure inside Initialization
 * (extraction, consolidation, the c* and d* endorsement rounds) aborts as
 * "consolidation".
 */
export type AbortPhase = "agreement" | "consolidation" | "migration";

export type AresRunOutcome =
  | {
      readonly status: "committed";
      readonly vetted: boolean;
      readonly consolidatedView: ConsolidatedView;
      readonly cStarDigest: string;
      /** d*, the endorsed plan digest the escrow was prepared with. */
      readonly dStarDigest: string;
      readonly evidence: EvidenceBundle;
      readonly targetLedger: ITargetLedger;
      readonly stateMachines: readonly MemberStateMachine[];
      /**
       * What the burn-on-source step did, or null when the source port
       * cannot decommission (the source then stayed live).
       */
      readonly sourceDecommission: SourceDecommission | null;
      /** How much of each migrated record the escrow stores (the configuration's migration granularity). */
      readonly migrationGranularity: MigrationGranularity;
    }
  | {
      readonly status: "aborted";
      readonly vetted: false;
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
      /** How much of each migrated record the escrow stores (the configuration's migration granularity). */
      readonly migrationGranularity: MigrationGranularity;
    };

interface AbortDraft {
  readonly phase: AbortPhase;
  readonly reason: string;
  readonly detail: string;
  readonly keys: readonly string[];
  /** The members the abort names, when it names any. */
  readonly members?: readonly string[];
  /** Parties whose missing response caused this wait to end. Not a blame list. */
  readonly waitedFor?: readonly string[];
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
  private notaryPublicKey: Uint8Array | undefined;
  private readonly anchor: ISourceLedgerAnchor;
  private readonly targetLedger: ITargetLedger;
  private readonly rounds: QuorumRoundPolicy;
  private readonly budgets: Readonly<RunBudgets>;
  // The rounds' deadlines, and the phase the run is in: a ledger that does
  // not answer is named with the phase it was called in.
  private readonly extractionBudget: RoundBudget;
  private readonly prepareBudget: RoundBudget;
  private readonly approvalBudget: RoundBudget;
  private readonly stagingBudget: RoundBudget;
  private currentPhase: AresRunPhase = "agreement";
  // The ports as given, for the evidence and the snapshots: once the
  // outcome is decided nothing waits on a budget any more.
  private readonly evidenceAnchor: ISourceLedgerAnchor;
  private readonly evidenceTarget: ITargetLedger;
  private readonly runLog: IRunLog;
  private readonly viewTransport: IViewTransport;
  private readonly viewOpenings: IViewOpening[] = [];
  /**
   * The members of the agreement record: those whose endorsement of the
   * configuration verifies. They are the committee of the run: every quorum
   * after the agreement is counted over them, their views are the only ones
   * the log takes, and a member outside the record takes no part in the run.
   */
  private agreementMembers: readonly string[] = [];
  private readonly migratorInspections = new Map<string, IMigratorInspection>();
  private readonly migratorRefusals = new Map<string, string>();
  private migratorUnavailable = false;
  /**
   * The rounds that call the members, as they ended: who was absent, who
   * was still pending. They go in the evidence, for the verifier to report
   * without blame.
   */
  private readonly attendance: RoundAttendance[] = [];
  /** The round in progress, from its first call to its end; null outside one. */
  private openAttendance: RoundAttendance | null = null;
  private readonly stateMachines: MemberStateMachine[] = [];
  private readonly trace: TraceEvent[] = [];
  private readonly roundStatements: SignedRoundStatement[] = [];
  private readonly sourceProofs = new Map<string, ISourceProof>();

  private attestRound(memberId: string, message: JudgeRoundMessage): void {
    this.roundStatements.push({
      ...message,
      memberId,
      signature: signDigestHex(
        roundStatementDigest(
          this.config.migrationId,
          this.cfgDigest,
          memberId,
          message,
        ),
        this.memberOf(memberId).keyPair.privateKey,
      ),
    });
  }
  // The operations the run has logged: the last number it gave one.
  private operationSeq = 0;

  // Artifacts as the run produces them, so that the evidence of an abort holds
  // everything produced before it.
  private readonly produced: {
    /** The leader's signature on the agreement record; null before the committee is agreed. */
    agreement: AgreementSignature | null;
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
    commitRecord: SignedCommitRecord | null;
    escrowCommitRecord: EscrowCommitRecord | null;
  } = {
    agreement: null,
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
    if ("budgets" in options) {
      throw new AresRunError("set signed config.budgets, not options.budgets");
    }
    const config = { ...options.config };
    Object.setPrototypeOf(config, Object.getPrototypeOf(options.config));
    this.budgets = runBudgetsOf(config);
    config.budgets = this.budgets;
    this.config = Object.freeze(config);
    this.cfgDigest = digestConfig(this.config);
    this.members = options.members;
    this.keyring = options.pubKeyring;
    this.extractionBudget = new RoundBudget(
      this.budgets.roundMs,
      this.budgets.portCallMs,
      "extraction round's budget roundMs",
    );
    this.prepareBudget = new RoundBudget(
      this.budgets.roundMs,
      this.budgets.portCallMs,
      "preparing round's budget roundMs",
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
    // A ledger that reads the receipts of what it sends hands each to the
    // operation log, when it reads it.
    options.targetLedger.onReceipt?.((receipt) => {
      this.logOperation({ kind: "escrow-receipt", ...receipt });
    });
    this.anchor = new BudgetedAnchor(options.sourceAnchor, this);
    this.targetLedger = new BudgetedTarget(options.targetLedger, this);
    this.rounds = options.rounds ?? {};
    this.runLog = options.runLog ?? new RunLog(this.keyring, this.config);
    this.viewTransport = options.viewTransport ?? new InMemoryViewTransport();
    for (const member of this.members) {
      this.stateMachines.push(new MemberStateMachine(member.memberId));
    }
    this.members = this.members.map((member) => ({
      ...member,
      reader: new BudgetedReader(member.reader, member.memberId, this),
    }));
  }

  /**
   * A silent member is recorded as absent. An exhausted protocol budget or
   * a conflicting signed record ends the run with a signed abort. Unexpected
   * errors are not converted into protocol outcomes here.
   */
  public async execute(): Promise<AresRunOutcome> {
    try {
      return await this.executePhases();
    } catch (error) {
      if (error instanceof BudgetExceeded) {
        return this.abort(error.draft);
      }
      if (error instanceof RunLogRecordConflictError) {
        return this.abort({
          phase: this.abortPhase(),
          reason: "protocol-record-conflict",
          detail: error.message,
          keys: [],
          members: [error.memberId],
        });
      }
      throw error;
    }
  }

  private async executePhases(): Promise<AresRunOutcome> {
    validateAresConfig(this.config);
    this.notaryPublicKey = endorsedNotaryKey(
      this.config,
      this.options.notaryPublicKey,
    );
    this.validateRuntimeOrThrow();
    const leaderId = this.config.committee[0];

    // ---- Protocol Agreement -------------------------------------------------
    this.currentPhase = "agreement";
    this.emitEvent({ type: "phase-started", phase: "agreement" });
    const returns = this.config.targetKeyBindings;
    if (
      !Array.isArray(returns) ||
      returns.length < this.config.endorsementQuorumSize
    ) {
      // No eligible CREATE can have this threshold. Do not send it.
      this.migratorUnavailable = true;
      return this.abort({
        phase: "agreement",
        reason: "insufficient returned bindings",
        detail: "fewer target key bindings than the invited committee's quorum",
        keys: [],
      });
    }
    try {
      await this.targetLedger.deployMigrator?.();
    } catch (error) {
      this.migratorUnavailable = true;
      if (error instanceof BudgetExceeded) return this.abort(error.draft);
      return this.abort({
        phase: "agreement",
        reason: "migrator-deployment-failed",
        detail: error instanceof Error ? error.message : String(error),
        keys: [],
      });
    }
    const configEndorsements = await this.collectConfigEndorsements();
    const agreementAbort = this.checkQuorum(
      "agreement",
      this.cfgDigest,
      configEndorsements,
      "insufficient valid config endorsements",
      this.rounds.configEndorsers ?? this.config.committee,
      this.config.committee,
    );
    if (agreementAbort !== null) {
      return this.abort(agreementAbort);
    }
    // The first of the committee signs the agreement record and drives
    // Migration. A leader outside the record agreed to no configuration of
    // this run: it stays Idle like any other member outside it, and the run
    // cannot stand on what it would have to sign.
    if (!this.agreementMembers.includes(leaderId)) {
      return this.abort({
        phase: "agreement",
        reason: "leader-outside-agreement",
        detail: `the leader ${leaderId} is not in the agreement record: its endorsement of the configuration does not verify, and the first of the committee signs the record and drives the migration`,
        keys: [],
        members: [leaderId],
      });
    }
    // The committee is agreed: the leader signs its record, (cfg, P), and
    // the record opens the run's log.
    const agreementSignature = signDigestHex(
      agreementRecordDigest(this.cfgDigest, configEndorsements),
      this.memberOf(leaderId).keyPair.privateKey,
    );
    this.runLog.publishAgreement({
      config: this.config,
      cfgDigest: this.cfgDigest,
      endorsements: configEndorsements,
      leaderId,
      signature: agreementSignature,
    });
    this.produced.agreement = { leaderId, signature: agreementSignature };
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
    this.produced.acceptedViews = [...accepted.acceptedViews];
    if (accepted.outcome !== null) {
      return this.abort(accepted.outcome);
    }
    const acceptedViews = accepted.acceptedViews;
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
    this.publish(leaderId, {
      kind: "c-star",
      digest: cStar,
      endorsements: cStarEndorsements,
    });
    const cStarAbort = this.checkQuorum(
      "consolidation",
      cStar,
      cStarEndorsements,
      "insufficient valid endorsements of c*",
      this.membersIn(MemberPhase.Consolidating),
      this.agreementMembers,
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
    const dStarEndorsements = this.collectDStarEndorsements(dStar);
    this.produced.dStarEndorsements = [...dStarEndorsements];
    this.publish(leaderId, {
      kind: "d-star",
      digest: dStar,
      endorsements: dStarEndorsements,
    });
    const dStarRound = this.evaluateRound(
      dStar,
      dStarEndorsements,
      this.agreementMembers,
    );
    if (!dStarRound.quorumMet) {
      const offered = new Set(
        this.roundStatements.flatMap((s) =>
          s.round === "d-star" && s.digest !== dStar ? [s.digest] : [],
        ),
      );
      for (const other of offered) {
        const foreign = this.evaluateRound(
          other,
          dStarEndorsements,
          this.agreementMembers,
        );
        if (foreign.quorumMet) {
          const signers = new Set(foreign.valid.map((e) => e.memberId));
          for (const memberId of this.agreementMembers) {
            if (!signers.has(memberId)) {
              this.complain(memberId, "endorsed-digest", {
                expected: dStar,
                observed: other,
              });
            }
          }
          break;
        }
      }
      const missing = this.withholding(
        this.membersIn(MemberPhase.Consolidating),
        dStarRound,
      );
      return this.abort({
        phase: "consolidation",
        reason: "insufficient valid endorsements of d*",
        detail: this.quorumDetail(dStarRound),
        keys: [],
        members: missing,
        waitedFor: missing,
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
    // A member moves to migrating only with E* and with E_d (I5):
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
      // E_d, I5); an endorsement that does not verify stays in the
      // evidence, where the verifier records it against nobody.
      migration = await this.migrate(
        cStar,
        dStar,
        this.evaluateRound(cStar, cStarEndorsements, this.agreementMembers)
          .valid,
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
      vetted: isVettedRun(evidence, this.keyring),
      consolidatedView: viewStar,
      cStarDigest: cStar,
      dStarDigest: dStar,
      evidence,
      targetLedger: this.targetLedger,
      stateMachines: this.stateMachines,
      sourceDecommission: migration.sourceDecommission,
      migrationGranularity: configuredGranularityOf(this.config),
    };
  }

  // ---- Agreement --------------------------------------------------------------

  /** Check the invitation and live deployment using this member's view,
   * without creating an endorsement (or signing a round statement). */
  private async agreementRefusal(
    member: MemberRuntime,
  ): Promise<string | null> {
    const { expectedInstance: instance, memberId } = member;
    const port = member.targetLedger ?? this.evidenceTarget;
    if (
      !instance ||
      instance.sourceLedgerId !== this.anchor.ledgerId ||
      instance.targetLedgerId !== port.ledgerId ||
      port.ledgerId !== this.evidenceTarget.ledgerId
    ) {
      return "unexpected-instance";
    }
    const budget = this.budgetOf("call");
    let observed: IMigratorInspection;
    try {
      observed = await this.loggedCall(
        "escrow-call",
        "inspectMigrator",
        memberId,
        () =>
          this.withinBudget(
            () => port.inspectMigrator(),
            budget,
            () =>
              this.expired(
                `escrow ${port.ledgerId}`,
                "inspectMigrator",
                [memberId],
                budget,
              ),
            {
              kind: "escrow-call",
              method: "inspectMigrator",
              member: memberId,
            },
          ),
      );
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      if (error instanceof MigratorInspectionRefusal) {
        if (port === this.evidenceTarget) this.migratorUnavailable = true;
        return error.reason;
      }
      throw new AresRunError(
        `${memberId}: target inspection failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!observed || !Array.isArray(observed.approverKeys))
      return "malformed-migrator-inspection";
    const inspection = {
      ...observed,
      approverKeys: [...observed.approverKeys],
    };
    this.migratorInspections.set(memberId, inspection);
    const binding = evaluateB1Bindings(
      this.config,
      instance,
      this.keyring,
      inspection,
      [memberId],
    );
    if (!binding.ok) return binding.reasons.join(", ");
    if (inspection.fresh !== true) return "migrator-not-fresh";
    if (
      !/^0x[0-9a-f]{64}$/.test(inspection.runtimeCodeDigest) ||
      inspection.runtimeCodeDigest !== member.expectedRuntimeCodeDigest ||
      inspection.runtimeCodeDigest !== this.config.escrowCodeDigest
    )
      return "unexpected-runtime-digest";
    if (planGeneratorCodeDigest() !== this.config.planGeneratorDigest)
      return "unexpected-plan-generator-digest";
    return digestConfig(this.config) === this.cfgDigest
      ? null
      : "configuration-changed";
  }

  /**
   * Agreement: every member the round names is asked for its endorsement of
   * digest(cfg), and the agreement record lists those whose endorsement
   * verifies. They are the committee of the run.
   *
   * A member whose endorsement of the configuration does not verify, because
   * its signature is over another digest, is missing or is not the member's,
   * agreed to no configuration of this run. It is not invited: it stays Idle
   * for the whole run, and every gate that asks whether a member takes part
   * in the run keeps it out. It publishes no view, endorses neither c* nor
   * d*, prepares not, approves not, and holds no artifact in the evidence.
   * The one thing of it there is the endorsement it handed the leader, which
   * the record carries: the verifier reads it, finds the member outside the
   * record, and counts it for nothing.
   *
   * The record must reach the quorum fixed by the original committee size,
   * not a smaller quorum calculated from the members who responded.
   */
  private async collectConfigEndorsements(): Promise<readonly Endorsement[]> {
    const endorsers = this.rounds.configEndorsers ?? this.config.committee;
    const endorsements = this.produced.configEndorsements;
    for (const memberId of endorsers) {
      const member = this.memberOf(memberId);
      const refusal = await this.agreementRefusal(member);
      if (refusal !== null) {
        this.migratorRefusals.set(memberId, refusal);
        continue;
      }
      // A correct member signs digest(cfg) after verifying it holds the
      // configuration it agreed to. The override seam lets tests inject a
      // member that signs a digest of a DIFFERENT configuration (I1).
      const signedDigest =
        this.options.configEndorsementDigests?.[memberId] ?? this.cfgDigest;
      this.attestRound(memberId, { round: "cfg", digest: signedDigest });
      endorsements.push({
        memberId,
        signature: signEndorsement(
          this.cfgDigest,
          signedDigest,
          member.keyPair.privateKey,
        ),
      });
    }
    // The agreement round is counted over the committee: its valid endorsers
    // are the record.
    const verified = new Set(
      this.evaluateRound(
        this.cfgDigest,
        endorsements,
        this.config.committee,
      ).valid.map((offer) => offer.memberId),
    );
    this.agreementMembers = endorsers.filter((memberId) =>
      verified.has(memberId),
    );
    // Only a member of the record leaves Idle. A member outside it performs
    // no act of the protocol, so the trace holds none of it.
    for (const memberId of this.agreementMembers) {
      this.machineOf(memberId).transitionTo(MemberPhase.Invited);
      this.machineOf(memberId).transitionTo(MemberPhase.Endorsed);
      this.traceEvent(
        memberId,
        "sign",
        this.cfgDigest,
        "endorsed migration configuration",
      );
    }
    return endorsements;
  }

  // ---- Initialization: extraction and publication -----------------------------

  /**
   * Every member of the agreement record extracts its view and publishes it
   * to the run's log, one after another in committee order; the views
   * Byzantine readers submit are published the same way. A member outside
   * the record is Idle, never invited or left out because its endorsement of
   * the configuration does not verify, and the gate skips it: it extracts
   * nothing and publishes nothing. A member whose view is rejected stays in
   * the run: views need no quorum, and only the view is discarded, never the
   * member.
   *
   * A reader that stays silent costs the budget of its call, no more: the
   * member is recorded as absent (`member-absent`) and the round goes on to
   * the next member. When the budget of the round is spent, the members not
   * reached are recorded as pending. The run then goes on with the views the
   * log holds: the merge covers the scope or aborts, as it does for any
   * member whose view is missing.
   *
   * Every member of the record leaves the round in Consolidating: one that
   * is absent or pending takes part in the rounds that follow, and its
   * missing view is on the record.
   */
  private async extractAndPublishViews(): Promise<AbortDraft | null> {
    const record = this.agreementMembers;
    this.openRound("extraction");
    let ended: RoundEnding = "members";
    for (const [index, memberId] of record.entries()) {
      const budget = this.budgetOf("extraction");
      if (budget.spent === true) {
        // The round's budget is spent: the members not reached are pending.
        ended = "budget";
        this.closeRound(ended, record.slice(index));
        break;
      }
      const machine = this.machineOf(memberId);
      const member = this.memberOf(memberId);
      machine.transitionTo(MemberPhase.Extracting);
      let view: SignedView;
      try {
        view = await member.reader.extractView(this.config);
      } catch (error) {
        // A reader that did not answer in time is absent, and the round goes on.
        if (error instanceof BudgetExceeded) {
          this.recordAbsent(memberId, error.budget);
          machine.transitionTo(MemberPhase.Consolidating);
          continue;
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
      machine.transitionTo(MemberPhase.Consolidating);
      await this.publishExtractedView(view);
    }
    if (this.openAttendance !== null) {
      this.closeRound(ended, []);
    }
    // A member still Endorsed was not reached: the round is over for it all
    // the same, and it goes on with the rest.
    for (const machine of this.stateMachines) {
      if (machine.phase === MemberPhase.Endorsed) {
        machine.transitionTo(MemberPhase.Extracting);
        machine.transitionTo(MemberPhase.Consolidating);
      }
    }
    for (const view of this.options.injectedViews ?? []) {
      await this.publishExtractedView(view);
    }
    this.emitEvent({ type: "subphase-started", phase: "closure" });
    try {
      const closure = this.runLog.closurePayload();
      this.runLog.publishClosure({
        ...closure,
        signature: signDigestHex(
          viewClosureDigest(closure),
          this.memberOf(this.leaderOf()).keyPair.privateKey,
        ),
      });
    } finally {
      this.emitEvent({ type: "subphase-finished", phase: "closure" });
    }
    return null;
  }

  private async publishExtractedView(view: SignedView): Promise<void> {
    // A malformed extraction cannot be sent as a whole view. The log itself
    // sees only the signed header; it never learns entries or proofs.
    const structure = validateSignedViewStructure(view);
    if (!structure.ok) {
      this.rejectView(view, "malformed-view", structure.detail);
      return;
    }
    collectSourceProofs(this.config, view, this.sourceProofs);
    const publication = this.runLog.publishHeader({
      header: view.header,
      signature: view.signature,
    });
    if (publication.outcome === "refused") {
      this.rejectView(view, publication.reason, publication.detail);
      return;
    }
    if (publication.outcome === "first") {
      this.traceEvent(
        view.header.readerId,
        "sign",
        viewHeaderDigest(view.header),
        "published authenticated view header",
      );
    }
    if (publication.outcome === "equivocation") {
      this.rejectView(
        view,
        "duplicate-reader-view",
        `member ${view.header.readerId} published a second, different view header (equivocation); the log keeps its first`,
      );
    }
    // Each invitee, including the publisher, has a mailbox. Failure to
    // deliver to one does not cancel sends to the others; retrieval below
    // decides availability. No unbounded send can hold the round open.
    await Promise.all(
      this.config.committee.map(async (recipient) => {
        const budget = this.budgetOf("extraction");
        try {
          await this.withinBudget(
            () => this.viewTransport.sendView(recipient, view, budget.ms),
            budget,
            () =>
              this.expired("view transport", "sendView", [recipient], budget),
          );
        } catch {
          // A lost delivery leaves that mailbox without this opening.
        }
      }),
    );
  }

  private rejectView(
    view: SignedView,
    reason: ViewRejectionReason,
    detail: string,
  ): void {
    this.produced.rejectedViews.push({ view, reason, detail });
    const readerId = safeTraceReaderId(view);
    this.emitEvent({ type: "view-rejected", readerId, reason, detail });
  }

  // ---- Initialization: consolidation of the log's views ----------------------

  /** Verify the leader's closed set, retrieve its openings off-log, and
   * pass only intrinsically valid views to the deterministic merge. */
  private async acceptLogViews(): Promise<{
    readonly acceptedViews: readonly SignedView[];
    /** Non-null when the log is incomplete and the run must abort. */
    readonly outcome: AbortDraft | null;
  }> {
    const headers = this.runLog.firstHeaders();
    const closure = this.runLog.closure;
    const expected = {
      cfgDigest: this.cfgDigest,
      leaderId: this.leaderOf(),
      agreementDigest: agreementRecordDigest(
        this.cfgDigest,
        this.produced.configEndorsements,
      ),
      headerDigests: headers.map(({ header }) => viewHeaderDigest(header)),
    };
    if (
      closure === null ||
      viewClosureDigest(closure) !== viewClosureDigest(expected) ||
      !verifyDigestHex(
        viewClosureDigest(expected),
        closure.signature,
        this.keyring[expected.leaderId],
      )
    ) {
      return {
        acceptedViews: [],
        outcome: {
          phase: "consolidation",
          reason: "invalid-view-closure",
          detail: "the leader did not close the first published headers",
          keys: [],
          members: [expected.leaderId],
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
    const round = new RoundBudget(
      this.budgets.roundMs,
      this.budgets.portCallMs,
      "view retrieval round's budget roundMs",
    );
    for (const header of headers) {
      const retrieved = await this.retrieveOpening(header, commitment, round);
      if (retrieved === null) {
        const publisher = header.header.readerId;
        return {
          acceptedViews,
          outcome: {
            phase: "consolidation",
            reason: "view-unavailable",
            detail: `no opening for the closed header of publisher ${publisher} was obtainable within the retrieval budget`,
            keys: [],
            members: [publisher],
            waitedFor: [publisher],
          },
        };
      }
      const { opening, acceptance } = retrieved;
      this.viewOpenings.push(opening);
      const { view } = opening;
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
        this.rejectView(view, acceptance.reason, acceptance.detail);
      }
    }
    return { acceptedViews: canonicalViewOrder(acceptedViews), outcome: null };
  }

  /** A mailbox is not an authority: bind its answer to the closed header,
   * then check the opening, including its source proofs, before the merge. */
  private async retrieveOpening(
    published: ISignedViewHeader,
    commitment: SourceLedgerCommitment,
    round: RoundBudget,
  ): Promise<{ opening: IViewOpening; acceptance: ViewAcceptance } | null> {
    const publisher = published.header.readerId;
    const headerDigest = viewHeaderDigest(published.header);
    const holders = [
      publisher,
      ...this.config.committee.filter((id) => id !== publisher),
    ];
    let invalid: { opening: IViewOpening; acceptance: ViewAcceptance } | null =
      null;
    for (const holderId of holders) {
      const budget = round.next;
      if (budget.spent) {
        break;
      }
      let view: SignedView | null;
      const deadline = Date.now() + budget.ms;
      try {
        view = await this.withinBudget(
          () =>
            this.viewTransport.requestView(holderId, headerDigest, budget.ms),
          budget,
          () =>
            this.expired("view transport", "requestView", [publisher], budget),
        );
        if (
          Date.now() > deadline ||
          view === null ||
          !validateSignedViewStructure(view).ok
        ) {
          continue;
        }
        // Verify a detached answer, not bytes the holder might change while
        // we fetch the next header. Screen oversized paths before copying.
        view = copyArtifact(view);
      } catch {
        continue;
      }
      if (
        viewHeaderDigest(view.header) !== headerDigest ||
        !Buffer.from(published.signature).equals(view.signature)
      ) {
        continue;
      }
      const acceptance = acceptSignedView(
        view,
        this.config,
        commitment,
        this.keyring,
        this.notaryPublicKey,
      );
      if (
        !acceptance.accepted &&
        acceptance.reason === "view-opening-mismatch"
      ) {
        continue;
      }
      const opening = { holderId, headerDigest, view };
      if (acceptance.accepted) {
        return { opening, acceptance };
      }
      if (published.header.openingDigest !== undefined) {
        // Even a semantically invalid view is an authentic opening when
        // the signer bound these exact witnesses. Reject it, not the run.
        return { opening, acceptance };
      }
      // Legacy headers may bind content but not witnesses. A different
      // holder might have a valid proof for the same entries.
      if (
        acceptance.reason !== "view-root-mismatch" &&
        viewEntriesRoot(view.entries) === published.header.viewRoot
      ) {
        invalid ??= { opening, acceptance };
      }
    }
    return invalid;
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
    // (I4); a conflict whose decision attracts no quorum aborts.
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
      // I5: quorum counts DISTINCT members whose signatures verify
      // over exactly digest(delta_kappa), of the agreement record.
      const evaluation = this.evaluateRound(
        decisionRecordDigest(proposal),
        offers,
        this.agreementMembers,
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
      // Only a member of the agreement record signs; one outside it stayed
      // Idle.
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
      // Only a member of the agreement record signs; one outside it stayed
      // Idle.
      if (!this.machineOf(memberId).isActive()) {
        continue;
      }
      const member = this.memberOf(memberId);
      // Every correct member computes c* locally (deterministic Merge) and
      // signs the digest it computed; in the single-process simulation the
      // local recomputation is the same deterministic function call.
      this.attestRound(memberId, { round: "c-star", digest: cStar });
      const signature = signEndorsement(
        this.cfgDigest,
        cStar,
        member.keyPair.privateKey,
      );
      this.publish(memberId, {
        kind: "c-star-vote",
        digest: cStar,
        vote: signature,
      });
      endorsements.push({ memberId, signature });
      this.traceEvent(
        memberId,
        "sign",
        cStar,
        "endorsed consolidated view digest c*",
      );
    }
    return endorsements;
  }

  private collectDStarEndorsements(dStar: string): readonly Endorsement[] {
    const endorsers = this.rounds.dStarEndorsers ?? this.config.committee;
    const endorsements: Endorsement[] = [];
    for (const memberId of endorsers) {
      // Only a member of the agreement record signs; one outside it stayed
      // Idle.
      if (!this.machineOf(memberId).isActive()) {
        continue;
      }
      const member = this.memberOf(memberId);
      // Every correct member derives the plan from view* and signs only the
      // d* it computed itself; in the single-process simulation the
      // derivation is the same deterministic function call, so the plan the
      // run built once gives every member the d* it would have computed.
      // The override seam lets tests inject a member that signs a foreign
      // digest.
      const computed = dStar;
      const signedDigest =
        this.options.dStarEndorsementDigests?.[memberId] ?? computed;
      this.attestRound(memberId, { round: "d-star", digest: signedDigest });
      const signature = signEndorsement(
        this.cfgDigest,
        signedDigest,
        member.keyPair.privateKey,
      );
      this.publish(memberId, {
        kind: "d-star-vote",
        digest: signedDigest,
        vote: signature,
      });
      endorsements.push({ memberId, signature });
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
   * Migration on the escrow, in the order of the protocol: prepare, stage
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

    // Q fixes when the escrow becomes prepared, not which members get to vote.
    const quorum = this.config.endorsementQuorumSize;
    // Every member in migrating is a member of the agreement record: one
    // outside it never left Idle.
    const round: readonly string[] = this.membersIn(MemberPhase.Migrating);
    /** The members that answer when the round reaches them; any other member of the round withholds. */
    const endorsedBoth = new Set(
      this.membersThatEndorsedBoth(
        cStar,
        cStarEndorsements,
        dStar,
        dStarEndorsements,
      ),
    );
    const answering = new Set(this.rounds.preparers ?? endorsedBoth);
    /** Among `members`, the ones the round would still call: those that answer when reached. */
    const toCall = (members: readonly string[]): readonly string[] =>
      members.filter((memberId) => answering.has(memberId));
    let announced = false;
    /**
     * Whether the escrow is prepared with the endorsed tuple. Prepared with
     * another tuple - by members that reached the quorum on it - is not
     * prepared for this plan: nothing of the plan would stage.
     */
    const preparedWithThePlan = async (): Promise<boolean> => {
      if (!(await this.targetLedger.isPrepared())) {
        return false;
      }
      const prepared = await this.targetLedger.preparedPair();
      return (
        prepared.cStar === tuple.cStar &&
        prepared.dStar === tuple.dStar &&
        (await this.targetLedger.leafCount()) === tuple.leafCount &&
        (await this.targetLedger.depth()) === tuple.depth
      );
    };
    const announcePrepared = async (): Promise<void> => {
      if (announced || !(await preparedWithThePlan())) {
        return;
      }
      announced = true;
      this.traceEvent(
        leaderId,
        "adopt",
        dStar,
        `the quorum prepared the escrow with (c*, d*) for ${plan.tree.leafCount} transactions`,
      );
      this.emitEvent({
        type: "escrow-prepared",
        cStarDigest: cStar,
        dStarDigest: dStar,
        leafCount: plan.tree.leafCount,
        depth: plan.tree.depth,
      });
    };
    /** The members whose prepare of the endorsed tuple the escrow holds. */
    const recordedOf = async (): Promise<readonly string[]> =>
      this.targetLedger.preparers(
        tuple.cStar,
        tuple.dStar,
        tuple.leafCount,
        tuple.depth,
      );
    /**
     * The abort of a preparing round that cannot reach its quorum, naming
     * the members whose prepare is missing: those that withheld it, reached
     * or not, and those whose call stayed silent. `pending` are the ones the
     * round would have called after: they withheld nothing.
     */
    const notPrepared = async (
      pending: readonly string[],
    ): Promise<MigrationOutcome> => {
      this.setPending(pending);
      const recorded = await recordedOf();
      const missing = this.membersIn(MemberPhase.Migrating).filter(
        (memberId) =>
          !recorded.includes(memberId) && !pending.includes(memberId),
      );
      // Prepared with another tuple, by members that reached the quorum on it.
      const preparedWith = await this.targetLedger.preparedPair();
      const preparedElsewhere =
        preparedWith.dStar === ""
          ? ""
          : `; the escrow is prepared with another pair (${preparedWith.cStar}, ${preparedWith.dStar})`;
      return {
        ...soFar(),
        abort: {
          phase: "migration",
          reason: "escrow-not-prepared",
          detail: `${recorded.length} distinct members prepared the escrow with the endorsed tuple, quorum Q_e = ${quorum}${preparedElsewhere}`,
          keys: [],
          members: missing,
          waitedFor: missing,
        },
      };
    };
    /** How many prepares of the endorsed tuple the escrow holds; zero of none. */
    let recorded = 0;
    this.emitEvent({ type: "subphase-started", phase: "prepare" });
    try {
      this.openRound("prepare");
      for (const [index, memberId] of round.entries()) {
        if (!answering.has(memberId)) {
          // The member withholds its prepare: it is not waited for.
          continue;
        }
        const budget = this.budgetOf("preparing");
        if (budget.spent === true) {
          if (recorded >= quorum) {
            this.closeRound("budget", toCall(round.slice(index)));
            break;
          }
          return this.roundBudgetAbort(
            "prepare",
            "prepared",
            recorded,
            toCall(round.slice(index)),
            soFar,
          );
        }
        const preparedTuple = this.rounds.preparingTuples?.[memberId] ?? tuple;
        try {
          await this.escrowCall(
            (error) => ({
              phase: "migration",
              reason: `prepare-refused:${error.violation}`,
              detail: error.message,
              keys: [],
              members: [memberId],
            }),
            () =>
              this.targetLedger.prepare(
                memberId,
                preparedTuple.cStar,
                preparedTuple.dStar,
                preparedTuple.leafCount,
                preparedTuple.depth,
              ),
          );
        } catch (error) {
          // A call that stayed silent leaves the member absent; the round goes on.
          if (!(error instanceof BudgetExceeded)) {
            throw error;
          }
          this.recordAbsent(memberId, error.budget);
          continue;
        }
        this.attestRound(memberId, {
          round: "prepare",
          cStar: digestOfEscrowLabel(preparedTuple.cStar),
          dStar: digestOfEscrowLabel(preparedTuple.dStar),
        });
        this.traceEvent(
          memberId,
          "prepare",
          digestOfEscrowLabel(preparedTuple.dStar),
          "prepared the escrow with the tuple (c*, d*, leafCount, depth)",
        );
        // The prepares the escrow recorded for the endorsed tuple so far: an prepare
        // of another tuple is not among them.
        const recordedSoFar = await recordedOf();
        recorded = recordedSoFar.length;
        this.emitEvent({
          type: "member-prepared",
          memberId,
          prepareCount: recorded,
        });
        await announcePrepared();
      }
      if (this.openAttendance !== null) {
        this.closeRound("members", []);
      }
      // The run waits until the escrow is prepared, or aborts naming the members
      // whose prepare of the endorsed tuple is missing: a wrong tuple never prepares it.
      await announcePrepared();
    } finally {
      this.emitEvent({ type: "subphase-finished", phase: "prepare" });
    }
    if (!announced) {
      if (await this.targetLedger.isPrepared()) {
        for (const memberId of round) {
          await this.verifyBeforeApproval(memberId, tuple, plan);
        }
      }
      return notPrepared([]);
    }

    // The writers stage the plan in batches, each with its leaf indexes and
    // its proof: at packed the transactions of a layer, in plan order, one
    // entry per transaction; at digest and packed digest a block of the plan
    // tree, several entries with one proof. The tree orders the leaves by
    // their hash, not by layer: a layer's transaction is found in it by content.
    const inTree = new Map(
      plan.tree.transactions.map((transaction) => [
        planContentKey(transaction),
        transaction,
      ]),
    );
    // The checkpoints form a chain: each is the digest of the one before it
    // and of the batch it closes, and the first follows c*. The previous
    // checkpoint is kept as the batches are confirmed, so that a checkpoint
    // costs one hash; the chain head is c* before the first batch.
    let previousCheckpoint = cStar;
    // A ledger may send a staging transaction without waiting for its
    // receipt, and report a refusal of the escrow at the read that follows
    // it. The reads that check what the escrow holds staged are guarded as
    // the staging calls are, so that a refused transaction ends the run in
    // an abort with evidence rather than in an error. The read cannot tell
    // which of the transactions sent was refused: the abort names them all.
    const stagedOrRefused = (
      leaf: StagedPlanTransaction,
      sent: readonly StagedPlanTransaction[],
    ): Promise<boolean> =>
      this.escrowCall(
        (error) => ({
          phase: "migration",
          reason: `staging-refused:${error.violation}`,
          detail: `after the transactions at leaf indexes ${sent.map((transaction) => transaction.index).join(", ")} were sent, the escrow refused one of them: ${error.message}`,
          keys: sent.map((transaction) => transaction.key),
          members: leader,
        }),
        () => this.targetLedger.isStaged(leaf.index),
      );
    let stagingFailure: AbortDraft | null = null;
    for (const batch of stagingUnitsOf(plan, this.config)) {
      const leaves: StagedPlanTransaction[] = [];
      if (batch.kind === "layer") {
        for (const transaction of batch.layer.transactions) {
          const asPlanned = inTree.get(planContentKey(transaction));
          if (asPlanned === undefined) {
            throw new AresRunError(
              `migrate: the plan tree misses a transaction of layer ${batch.layer.index}`,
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
      } else {
        const asPlanned = batch.batch;
        leaves.push(
          ...plan.tree.transactions.slice(
            asPlanned.firstIndex,
            asPlanned.firstIndex + asPlanned.blockSize,
          ),
        );
        // What the writer stages: the plan's block, unless the writer
        // deviates (fault-injection seam).
        const staged =
          this.options.batchWriter === undefined
            ? asPlanned
            : this.options.batchWriter(asPlanned);
        if (staged !== null) {
          await this.escrowCall(
            (error) => ({
              phase: "migration",
              reason: `staging-refused:${error.violation}`,
              detail: `the block at leaf index ${asPlanned.firstIndex} of ${asPlanned.blockSize} entries: ${error.message}`,
              keys: leaves.map((transaction) => transaction.key),
              members: leader,
            }),
            () =>
              this.targetLedger.stageBatch(tuple.cStar, tuple.dStar, staged),
          );
        }
      }
      // A batch is staged once the escrow holds every leaf of it; only then
      // is the checkpoint recorded (I6). A leaf the writer left out
      // is named here.
      const unstaged: StagedPlanTransaction[] = [];
      for (const leaf of leaves) {
        if (!(await stagedOrRefused(leaf, leaves))) {
          unstaged.push(leaf);
        }
      }
      const name =
        batch.kind === "layer"
          ? `layer ${batch.layer.index}`
          : `the block at leaf index ${batch.batch.firstIndex} of ${batch.batch.blockSize} entries`;
      if (unstaged.length > 0) {
        stagingFailure = {
          phase: "migration",
          reason: "plan-not-fully-staged",
          detail: `after ${name} was written the escrow holds ${leaves.length - unstaged.length} of its ${leaves.length} transactions; not staged: ${describeLeaves(unstaged)}`,
          keys: unstaged.map((transaction) => transaction.key),
          members: leader,
        };
        break;
      }
      this.emitEvent(
        batch.kind === "layer"
          ? { type: "layer-staged", layer: batch.layer }
          : { type: "batch-staged", batch: batch.batch },
      );
      // The checkpoint of the batch closes the chain link by link (Invariant
      // 5): it commits to every batch confirmed so far, in order.
      const checkpointOfBatch = checkpointDigest(
        previousCheckpoint,
        batch.digest,
      );
      const committed = {
        index: batch.index,
        layerDigest: batch.digest,
        processedPrefixDigest: checkpointOfBatch,
        dStar: digestOfEscrowLabel(tuple.dStar),
      };
      previousCheckpoint = checkpointOfBatch;
      // The leader signs what the checkpoint commits to.
      const checkpoint: CheckpointRecord = {
        ...committed,
        recordedBy: leaderId,
        signature: signDigestHex(
          checkpointRecordDigest(this.cfgDigest, committed),
          this.memberOf(leaderId).keyPair.privateKey,
        ),
      };
      this.produced.checkpoints.push(checkpoint);
      this.publish(leaderId, { kind: "checkpoint", ...committed });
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
        batch.digest,
        `${name} staged; checkpoint ${checkpoint.processedPrefixDigest}`,
      );
    }
    // A complaint withholds this member's approval, not the others'.
    const approvers: readonly string[] = this.membersIn(MemberPhase.Migrating);
    /** The members that answer when the round reaches them; any other member of the round withholds. */
    const approvingWhenReached = new Set(this.rounds.approvers ?? endorsedBoth);
    /** Among `members`, the ones the round would still call: those that answer when reached. */
    const yetToApprove = (members: readonly string[]): readonly string[] =>
      members.filter((memberId) => approvingWhenReached.has(memberId));
    this.openRound("approval");
    /** The approvals the escrow recorded so far, in the order the run collected them. */
    const approving: string[] = [];
    /**
     * The abort of an approval round that cannot reach its quorum, naming
     * the members that did not approve: those that withheld it, reached or
     * not, and those whose call stayed silent. `pending` are the ones the
     * round would have called after: they withheld nothing.
     */
    const notApproved = async (
      pending: readonly string[],
    ): Promise<MigrationOutcome> => {
      this.setPending(pending);
      const approved = await readEscrowSnapshot(this.targetLedger);
      const withheld = this.membersIn(MemberPhase.Migrating).filter(
        (memberId) =>
          !approved.approvals.includes(memberId) && !pending.includes(memberId),
      );
      return {
        ...soFar(),
        abort: {
          phase: "migration",
          reason: "insufficient-approvals",
          detail: `${approved.approvals.length} distinct approvals are recorded on the escrow, quorum Q_e = ${quorum}`,
          keys: [],
          members: withheld,
          waitedFor: withheld,
        },
      };
    };
    for (const [index, memberId] of approvers.entries()) {
      if (!approvingWhenReached.has(memberId)) {
        // The member withholds its approval: it is not waited for.
        continue;
      }
      const budget = this.budgetOf("approval");
      if (budget.spent === true) {
        if (approving.length >= quorum) {
          this.closeRound("budget", yetToApprove(approvers.slice(index)));
          break;
        }
        return this.roundBudgetAbort(
          "approval",
          "approved",
          approving.length,
          yetToApprove(approvers.slice(index)),
          soFar,
        );
      }
      try {
        if (
          !(await this.verifyBeforeApproval(
            memberId,
            tuple,
            plan,
            endorsedBoth.has(memberId) ? undefined : { cStar, dStar },
          ))
        ) {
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
      } catch (error) {
        // A call that stayed silent leaves the member absent; the round goes on.
        if (!(error instanceof BudgetExceeded)) {
          throw error;
        }
        this.recordAbsent(memberId, error.budget);
        continue;
      }
      approving.push(memberId);
      // The member's own signature over its approval: what the judge
      // attributes the approval to it by.
      this.produced.approvals.push({
        memberId,
        cStar,
        dStar,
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
    if (this.openAttendance !== null) {
      this.closeRound("members", []);
    }
    if (stagingFailure !== null) {
      return { ...soFar(), abort: stagingFailure };
    }
    // The run waits until Q_e approvals are on the escrow, or aborts naming
    // the members that did not approve.
    const approved = await readEscrowSnapshot(this.targetLedger);
    if (approved.approvals.length < quorum) {
      return notApproved([]);
    }

    // The writers submit the commit: the endorsed pair with both endorsement
    // lists and the checkpoint after the last batch are the core's record;
    // the escrow takes no argument. The final checkpoint is the last link of
    // the chain, which the staging recorded.
    const finalCheckpoint = previousCheckpoint;
    const records = this.runLog.protocolRecords();
    const agreed = new Set(this.agreementMembers);
    const record: CommitRecord = {
      cStar: tuple.cStar,
      cStarEndorsements: firstEndorsements(
        records,
        "c-star-vote",
        cStar,
        this.cfgDigest,
        quorum,
        agreed,
        this.keyring,
      ),
      dStar: tuple.dStar,
      dStarEndorsements: firstEndorsements(
        records,
        "d-star-vote",
        dStar,
        this.cfgDigest,
        quorum,
        agreed,
        this.keyring,
      ),
      finalCheckpoint,
    };
    if (
      record.cStarEndorsements.length !== quorum ||
      record.dStarEndorsements.length !== quorum
    ) {
      return {
        ...soFar(),
        abort: {
          phase: "migration",
          reason: "missing-log-endorsements",
          detail: "ordered log does not hold both endorsement quorums",
          keys: [],
        },
      };
    }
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
    const signedCommit = this.publish(leaderId, {
      ...record,
      kind: "commit",
      approvals: [...this.produced.approvals],
    });
    this.produced.commitRecord = signedCommit;
    this.emitEvent({ type: "commit-recorded", commitRecord: signedCommit });
    this.traceEvent(
      leaderId,
      "commit",
      cStar,
      "leader published the confirmed commit",
    );

    // Burn-on-source: the last step of Migration. Only now that the target
    // has committed may the source refuse further writes.
    const sourceDecommission = await this.decommissionSource();
    return { ...soFar(), sourceDecommission };
  }

  /**
   * The correct members of Migration, in committee order: those with a
   * valid endorsement of c* and of d*. A correct member prepares and approves
   * a pair it endorsed. Both rounds are counted over the agreement record.
   */
  private membersThatEndorsedBoth(
    cStar: string,
    cStarEndorsements: readonly Endorsement[],
    dStar: string,
    dStarEndorsements: readonly Endorsement[],
  ): readonly string[] {
    const endorsedDStar = new Set(
      this.evaluateRound(
        dStar,
        dStarEndorsements,
        this.agreementMembers,
      ).valid.map((offer) => offer.memberId),
    );
    return this.evaluateRound(cStar, cStarEndorsements, this.agreementMembers)
      .valid.map((offer) => offer.memberId)
      .filter((memberId) => endorsedDStar.has(memberId));
  }

  private publish<T extends ProtocolPayload>(
    memberId: string,
    payload: T,
  ): SignedProtocolRecord<T> {
    const record = signProtocolRecord(
      this.cfgDigest,
      memberId,
      payload,
      this.memberOf(memberId).keyPair.privateKey,
    );
    this.runLog.publishRecord(record);
    return record;
  }

  private complain(
    memberId: string,
    check: ApprovalCheck,
    artifact: unknown,
  ): false {
    this.publish(memberId, {
      kind: "complaint",
      check,
      artifact: keccak256Hex(artifact),
    });
    return false;
  }

  private async verifyBeforeApproval(
    memberId: string,
    tuple: PreparingTuple,
    plan: MigrationPlan,
    missingEndorsements?: { readonly cStar: string; readonly dStar: string },
  ): Promise<boolean> {
    this.emitEvent({
      type: "subphase-started",
      phase: "verification",
      memberId,
    });
    try {
      if (missingEndorsements !== undefined) {
        return this.complain(memberId, "endorsed-digest", missingEndorsements);
      }
      return await this.checkPreparedPlan(memberId, tuple, plan);
    } finally {
      this.emitEvent({
        type: "subphase-finished",
        phase: "verification",
        memberId,
      });
    }
  }

  private async checkPreparedPlan(
    memberId: string,
    tuple: PreparingTuple,
    plan: MigrationPlan,
  ): Promise<boolean> {
    const port = this.memberOf(memberId).targetLedger ?? this.evidenceTarget;
    const read = <T>(method: string, call: () => Promise<T>): Promise<T> => {
      const budget = this.budgetOf("approval");
      return this.loggedCall("escrow-call", method, memberId, () =>
        this.withinBudget(call, budget, () =>
          this.expired(`escrow ${port.ledgerId}`, method, [memberId], budget),
        ),
      );
    };
    let inspection: IMigratorInspection;
    try {
      inspection = await read("inspectMigrator", () => port.inspectMigrator());
    } catch (error) {
      if (!(error instanceof MigratorInspectionRefusal)) throw error;
      return this.complain(memberId, "migrator-address", {
        ledgerId: port.ledgerId,
        refusal: error.reason,
      });
    }
    if (
      port.ledgerId !== this.config.targetLedgerId ||
      inspection.migratorAddress !== this.config.migratorAddress
    ) {
      return this.complain(memberId, "migrator-address", {
        ledgerId: port.ledgerId,
        address: inspection.migratorAddress,
      });
    }
    const prepared = await read("preparedPair", () => port.preparedPair());
    const leafCount = await read("leafCount", () => port.leafCount());
    const depth = await read("depth", () => port.depth());
    if (
      prepared.cStar !== tuple.cStar ||
      prepared.dStar !== tuple.dStar ||
      leafCount !== tuple.leafCount ||
      depth !== tuple.depth
    ) {
      return this.complain(memberId, "prepared-pair", {
        ...prepared,
        leafCount,
        depth,
      });
    }
    const stagedCount = await read("stagedCount", () => port.stagedCount());
    if (
      stagedCount !== leafCount ||
      !(await read("fullyStaged", () => port.fullyStaged()))
    ) {
      return this.complain(memberId, "staged-leaves", {
        ...tuple,
        stagedCount,
      });
    }
    for (const { index } of plan.tree.transactions) {
      if (!(await read("isStaged", () => port.isStaged(index)))) {
        return this.complain(memberId, "staged-leaves", {
          ...tuple,
          missing: index,
        });
      }
    }
    return true;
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
      () =>
        this.loggedCall(
          "escrow-call",
          "finalState",
          null,
          () => this.evidenceTarget.finalState(),
          true,
        ),
      null,
      this.migratorUnavailable && this.currentPhase === "agreement",
    );
    const finalTargetState: Record<string, string> | null =
      finalState === null ? null : Object.fromEntries(finalState.entries());
    const commitment: SourceLedgerCommitment = {
      ledgerId: this.evidenceAnchor.ledgerId,
      height: this.config.cutoffHeight,
      committedStateRoots: await this.readForEvidence(
        () =>
          this.loggedCall(
            "anchor-call",
            "committedStateRootsAt",
            null,
            () =>
              this.evidenceAnchor.committedStateRootsAt(
                this.config.cutoffHeight,
              ),
            true,
          ),
        [],
      ),
    };
    const logRecords = this.runLog.records();
    return {
      config: this.config,
      protocolRecords: this.runLog.protocolRecords(),
      logRecords,
      viewHeaders: logRecords.flatMap((item) =>
        item.kind === "header" ? [item.record] : [],
      ),
      viewClosure: this.runLog.closure,
      viewOpenings: [...this.viewOpenings],
      cfgDigest: this.cfgDigest,
      migrationGranularity: configuredGranularityOf(this.config),
      agreement: this.produced.agreement,
      configEndorsements: this.produced.configEndorsements,
      migratorInspections: Object.fromEntries(this.migratorInspections),
      migratorRefusals: Object.fromEntries(this.migratorRefusals),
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
      sourceProofs: [...this.sourceProofs.values()],
      roundStatements: this.roundStatements,
      finalTargetState,
      // The rounds that ended as they ended, and the one the abort found open.
      attendance: [
        ...this.attendance,
        ...(this.openAttendance === null
          ? []
          : [{ ...this.openAttendance, ended: "aborted" as const }]),
      ],
      trace: this.trace,
    };
  }

  // ---- The attendance of the rounds ------------------------------------------

  /** Opens the record of a round that calls the members. */
  private openRound(round: AttendedRound): void {
    this.openAttendance = { round, ended: "members", absent: [], pending: [] };
  }

  /** Closes the record of the round, as it ended; `pending` are the members it did not call. */
  private closeRound(ended: RoundEnding, pending: readonly string[]): void {
    if (this.openAttendance === null) {
      throw new AresRunError("closeRound: no round is open");
    }
    this.attendance.push({ ...this.openAttendance, ended, pending });
    this.openAttendance = null;
  }

  /** Names the members the open round will not call, when the run aborts inside it. */
  private setPending(pending: readonly string[]): void {
    if (this.openAttendance !== null) {
      this.openAttendance = { ...this.openAttendance, pending };
    }
  }

  /**
   * Records a member whose call stayed silent until its budget ended: absent
   * from the open round. Its name is in the log, by the event and by the line
   * of the call, and the evidence names it without blame.
   */
  private recordAbsent(memberId: string, budget: CallBudget): void {
    const open = this.openAttendance;
    if (open === null) {
      throw new AresRunError("recordAbsent: no round is open");
    }
    this.openAttendance = {
      ...open,
      absent: [...open.absent, memberId],
    };
    this.emitEvent({
      type: "member-absent",
      round: open.round,
      memberId,
      budgetMs: Math.ceil(budget.ms),
    });
  }

  /**
   * The abort of a preparing or an approval round whose budget was spent
   * before its quorum was in, naming the members whose calls stayed silent.
   * `verb` is what the round records, as a past participle.
   */
  private roundBudgetAbort(
    round: "prepare" | "approval",
    verb: string,
    recorded: number,
    notCalled: readonly string[],
    soFar: () => MigrationOutcome,
  ): MigrationOutcome {
    this.setPending(notCalled);
    const absent = this.openAttendance?.absent ?? [];
    const name = round === "prepare" ? "preparing" : "approval";
    return {
      ...soFar(),
      abort: {
        phase: "migration",
        reason: "budget-exhausted",
        detail:
          `the ${name} round ended on its budget (roundMs = ${this.budgets.roundMs} ms) ` +
          `with ${recorded} of its quorum ${this.config.endorsementQuorumSize} ${verb}` +
          (absent.length > 0
            ? `: the calls of ${absent.join(", ")} did not answer within their budget`
            : "") +
          (notCalled.length > 0 ? `; not called: ${notCalled.join(", ")}` : ""),
        keys: [],
        members: absent,
        waitedFor: [...absent, ...notCalled],
      },
    };
  }

  /**
   * Evaluates a quorum round: DISTINCT signatures over exactly the digest,
   * of the members that count. The agreement round counts over the
   * committee, whose valid endorsers are the agreement record; every round
   * after it counts over the record (I5: never an outsider, never a
   * member outside the record, never a duplicate).
   */
  private evaluateRound(
    digestHex: string,
    endorsements: readonly Endorsement[],
    members: readonly string[],
  ): EndorsementEvaluation {
    return evaluateEndorsements(
      this.cfgDigest,
      digestHex,
      endorsements,
      this.keyring,
      this.config.endorsementQuorumSize,
      new Set(members),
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

  /**
   * The abort of a quorum round that fell short, naming who withheld. The
   * round is counted over `members`: the committee for the agreement, the
   * agreement record for every round after it.
   */
  private checkQuorum(
    phase: AbortPhase,
    digestHex: string,
    endorsements: readonly Endorsement[],
    reason: string,
    expected: readonly string[],
    members: readonly string[],
  ): AbortDraft | null {
    const evaluation = this.evaluateRound(digestHex, endorsements, members);
    if (evaluation.quorumMet) {
      return null;
    }
    const missing = this.withholding(expected, evaluation);
    return {
      phase,
      reason,
      detail: this.quorumDetail(evaluation),
      keys: [],
      members: missing,
      waitedFor: missing,
    };
  }

  private async abort(draft: AbortDraft): Promise<AresRunOutcome> {
    const members = draft.members ?? [];
    const waitedFor = draft.waitedFor ?? [];
    const evidenceDigest = keccak256Hex({
      phase: draft.phase,
      reason: draft.reason,
      keys: draft.keys,
      members,
    });
    const abortSigners = new Set(
      this.runLog
        .protocolRecords()
        .flatMap((record) =>
          record.kind === "abort" ? [record.memberId] : [],
        ),
    );
    const signAbort = (memberId: string): void => {
      if (abortSigners.has(memberId)) return;
      this.publish(memberId, {
        kind: "abort",
        cause: draft.reason,
        detail: draft.detail,
        waitedFor,
        keys: draft.keys,
      });
      abortSigners.add(memberId);
    };
    for (const machine of this.stateMachines) {
      if (machine.isActive()) {
        if (!waitedFor.includes(machine.memberId)) {
          signAbort(machine.memberId);
        }
        machine.abort(evidenceDigest);
      }
    }
    if (abortSigners.size === 0) {
      signAbort(this.leaderOf());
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
      vetted: false,
      phase: draft.phase,
      reason: draft.reason,
      detail: draft.detail,
      keys: draft.keys,
      members,
      evidence,
      targetLedger: this.targetLedger,
      stateMachines: this.stateMachines,
      migrationGranularity: configuredGranularityOf(this.config),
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
   * non-committee identity) must produce a typed error before the protocol
   * begins, never a mid-run crash.
   */
  private validateRuntimeOrThrow(): void {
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
    checkPolicy("rounds.preparers", this.rounds.preparers);
    checkPolicy(
      "rounds.preparingTuples",
      Object.keys(this.rounds.preparingTuples ?? {}),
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
        this.migratorUnavailable && this.currentPhase === "agreement",
      ),
      stateMachines: this.stateMachines,
    });
  }

  /** Reads a ledger for the evidence; `fallback` when the ledger does not answer within a call's budget. */
  private async readForEvidence<T>(
    read: () => Promise<T>,
    fallback: T,
    targetUnavailable = false,
  ): Promise<T> {
    const budget = this.budgetOf("call");
    try {
      return await this.withinBudget(read, budget, () =>
        this.expired("ledger", "read for the evidence", [], budget),
      );
    } catch (error) {
      if (error instanceof BudgetExceeded || targetUnavailable) {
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

  /** The abort that a ledger's silence ends the run with: a call that outlived its budget, or one its round had nothing left for. */
  public expired(
    ledger: string,
    call: string,
    members: readonly string[],
    budget: CallBudget,
  ): AbortDraft {
    return {
      phase: this.abortPhase(),
      reason: "budget-exhausted",
      // A round whose budget is spent leaves a call nothing: the call is not
      // made, and nothing says how long it did not answer.
      detail:
        budget.spent === true
          ? `the ${ledger} was not called for ${call}: ${budget.name}`
          : `the ${ledger} did not answer ${call} within ${Math.ceil(budget.ms)} ms (${budget.name})`,
      keys: [],
      members,
      waitedFor: members,
    };
  }

  /**
   * Awaits one call of a ledger for the budget it was given. The call is
   * made only when the budget gives it time: a round whose budget is spent
   * ends the run before the call. A call that settles after its budget ended
   * it is logged as late (`late-answer`), when the run keeps a log and
   * `late` names the call: the run has given the call up, and takes nothing
   * from its answer, not the state of the run, not the evidence, not the
   * escrow.
   */
  public async withinBudget<T>(
    call: () => Promise<T>,
    budget: CallBudget,
    onExpiry: () => AbortDraft,
    late?: LateCall,
  ): Promise<T> {
    if (budget.spent === true || budget.ms <= 0) {
      throw new BudgetExceeded(onExpiry(), budget);
    }
    const answer = call();
    let givenUp = false;
    if (late !== undefined && this.options.operationLog !== undefined) {
      const startedAt = performance.now();
      /** Logs the answer of a call the run has given up. */
      const logLate = (
        outcome: Omit<LateAnswer, "method" | "member" | "durationMs">,
      ): void => {
        if (!givenUp) {
          return;
        }
        this.logOperation({
          kind: "late-answer",
          method: late.method,
          member: late.member,
          durationMs: elapsedMs(startedAt),
          ...outcome,
        });
      };
      answer.then(
        () => logLate({ outcome: "answered" }),
        (error: unknown) => {
          const ended = callOutcomeOf(error);
          logLate({
            ...ended,
            outcome: ended.outcome === "expired" ? "failed" : ended.outcome,
          });
        },
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        givenUp = true;
        reject(new BudgetExceeded(onExpiry(), budget));
      }, budget.ms);
    });
    try {
      return await Promise.race([answer, expiry]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The budget of the next ledger call: one call's, or what is left of the
   * round the call belongs to.
   */
  public budgetOf(
    kind: "call" | "extraction" | "preparing" | "approval" | "staging",
  ): CallBudget {
    if (kind === "call") {
      return {
        ms: this.budgets.portCallMs,
        name: "budget portCallMs",
        by: "call",
      };
    }
    const round = {
      extraction: this.extractionBudget,
      preparing: this.prepareBudget,
      approval: this.approvalBudget,
      staging: this.stagingBudget,
    }[kind];
    return round.next;
  }

  /** The member that drives Migration: it stages and submits the commit, and answers for the escrow. */
  public leaderOf(): string {
    return this.config.committee[0];
  }

  /**
   * Progress seam: hands one typed event to the (optional) observer, and
   * to the operation log.
   */
  private emitEvent(event: AresRunEvent): void {
    this.options.observer?.(event);
    this.logOperation({ kind: event.type, ...runEventFields(event) });
  }

  /**
   * Operation log seam: numbers the operation and hands it to the
   * (optional) sink as it happens. A run without a log numbers nothing.
   */
  private logOperation(fields: AresOperationFields): void {
    const log = this.options.operationLog;
    if (log === undefined) {
      return;
    }
    this.operationSeq += 1;
    log.sink(
      numberedOperation<AresOperation>(fields, {
        seq: this.operationSeq,
        timestamp: Date.now(),
        run: log.run,
      }),
    );
  }

  /**
   * One call of a ledger port, logged with how long it took and how it
   * ended. A run without a log awaits the call and nothing more. The
   * failure of a call is logged and rethrown: it is never swallowed here.
   * `evidence` marks a read made to assemble the evidence, which is not a
   * step of the protocol.
   */
  public async loggedCall<T>(
    kind: "escrow-call" | "reader-call" | "anchor-call",
    method: string,
    member: string | null,
    call: () => Promise<T>,
    evidence = false,
  ): Promise<T> {
    if (this.options.operationLog === undefined) {
      return call();
    }
    const startedAt = performance.now();
    try {
      const result = await call();
      this.logOperation({
        kind,
        method,
        member,
        durationMs: elapsedMs(startedAt),
        outcome: "answered",
        ...(evidence ? { evidence: true } : {}),
      });
      return result;
    } catch (error) {
      if (error instanceof BudgetExceeded && error.budget.spent === true) {
        // The round had nothing left for the call: the call was not made,
        // and is not logged as one. The abort that follows names the round.
        throw error;
      }
      this.logOperation({
        kind,
        method,
        member,
        durationMs: elapsedMs(startedAt),
        ...callOutcomeOf(error),
        ...(evidence ? { evidence: true } : {}),
      });
      throw error;
    }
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

/** Trace-safe reader attribution for untrusted views. */
function safeTraceReaderId(view: SignedView): string {
  const structure = validateSignedViewStructure(view);
  return structure.ok || typeof view?.header?.readerId === "string"
    ? view.header.readerId
    : "<unattributable>";
}

/** Milliseconds since a reading of the monotonic clock, to a microsecond: what a call's duration is logged as. */
function elapsedMs(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 1_000) / 1_000;
}

/**
 * How a call of a ledger port ended, for the operation log: a refusal of
 * the escrow by the violation it named, a port that stayed silent by the
 * budget it exceeded, anything else by its message.
 */
function callOutcomeOf(error: unknown): {
  readonly outcome: LedgerCallOutcome;
  readonly refusal?: string;
  readonly failure?: string;
} {
  if (error instanceof EscrowDisciplineError) {
    return { outcome: "refused", refusal: error.violation };
  }
  if (error instanceof BudgetExceeded) {
    return { outcome: "expired", failure: error.draft.detail };
  }
  return {
    outcome: "failed",
    failure: error instanceof Error ? error.message : String(error),
  };
}

/** The kinds of budget a ledger call runs under. */
type CallBudgetKind =
  | "call"
  | "extraction"
  | "preparing"
  | "approval"
  | "staging";

/**
 * A reader every call to which waits for at most the extraction round's
 * budget: a reader that never answers leaves its member absent from the
 * extraction, named in the log.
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
    const ledger = `reader ${this.memberId} of ${this.base.sourceLedgerId}`;
    const deadline = performance.now() + budget.ms;
    const expiry = () =>
      this.run.expired(ledger, "extractView", [this.memberId], budget);
    return this.run.loggedCall(
      "reader-call",
      "extractView",
      this.memberId,
      () =>
        this.run.withinBudget(
          () =>
            this.base.extractView(cfg, deadline).catch((error: unknown) => {
              if (error instanceof ConfirmationWaitExpired) {
                throw new BudgetExceeded(expiry(), budget);
              }
              throw error;
            }),
          budget,
          expiry,
          { kind: "reader-call", method: "extractView", member: this.memberId },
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
    return this.run.loggedCall(
      "anchor-call",
      "committedStateRootsAt",
      null,
      () =>
        this.run.withinBudget(
          () => this.base.committedStateRootsAt(height),
          budget,
          () =>
            this.run.expired(
              `source anchor ${this.base.ledgerId}`,
              "committedStateRootsAt",
              [],
              budget,
            ),
          {
            kind: "anchor-call",
            method: "committedStateRootsAt",
            member: null,
          },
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
      return this.run.loggedCall("anchor-call", "decommission", null, () =>
        this.run.withinBudget(
          () => decommission.call(this.base),
          budget,
          () =>
            this.run.expired(
              `source anchor ${this.base.ledgerId}`,
              "decommission",
              [],
              budget,
            ),
          { kind: "anchor-call", method: "decommission", member: null },
        ),
      );
    };
  }
}

/** The escrow, every call to which waits for the budget of its round: one call's, or the round it belongs to. */
class BudgetedTarget implements ITargetLedger {
  public readonly readControllerActions?: ITargetLedger["readControllerActions"];
  public readonly readControllerCommit?: ITargetLedger["readControllerCommit"];

  constructor(
    private readonly base: ITargetLedger,
    private readonly run: AresMigrationRun,
  ) {
    const actions = base.readControllerActions;
    const commit = base.readControllerCommit;
    if (actions)
      this.readControllerActions = () =>
        this.under("call", "readControllerActions", null, () =>
          actions.call(base),
        );
    if (commit)
      this.readControllerCommit = () =>
        this.under("call", "readControllerCommit", null, () =>
          commit.call(base),
        );
  }

  public get ledgerId(): string {
    return this.base.ledgerId;
  }

  public deployMigrator(): Promise<void> {
    return this.under("call", "deployMigrator", null, async () =>
      this.base.deployMigrator?.(),
    );
  }

  public inspectMigrator(): Promise<IMigratorInspection> {
    return this.under("call", "inspectMigrator", null, () =>
      this.base.inspectMigrator(),
    );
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
    return this.run.loggedCall("escrow-call", call, member, () =>
      this.run.withinBudget(
        () => method(),
        budget,
        () =>
          this.run.expired(
            `escrow ${this.base.ledgerId}`,
            call,
            members,
            budget,
          ),
        { kind: "escrow-call", method: call, member },
      ),
    );
  }

  public prepare(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    return this.under("preparing", "prepare", memberId, () =>
      this.base.prepare(memberId, cStar, dStar, leafCount, depth),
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

  public stageBatch(
    cStar: string,
    dStar: string,
    batch: StagedPlanBatch,
  ): Promise<void> {
    return this.under("staging", "stageBatch", null, () =>
      this.base.stageBatch(cStar, dStar, batch),
    );
  }

  public claim(
    cStar: string,
    dStar: string,
    transaction: StagedPlanTransaction,
  ): Promise<void> {
    return this.under("call", "claim", null, () =>
      this.base.claim(cStar, dStar, transaction),
    );
  }

  public migrationGranularity(): Promise<EscrowGranularity> {
    return this.under("call", "migrationGranularity", null, () =>
      this.base.migrationGranularity(),
    );
  }

  public claimedCount(): Promise<number> {
    return this.under("call", "claimedCount", null, () =>
      this.base.claimedCount(),
    );
  }

  public isClaimed(leafIndex: number): Promise<boolean> {
    return this.under("call", "isClaimed", null, () =>
      this.base.isClaimed(leafIndex),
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

  public preparedPair(): Promise<PreparedPair> {
    return this.under("call", "preparedPair", null, () =>
      this.base.preparedPair(),
    );
  }

  public preparers(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    return this.under("call", "preparers", null, () =>
      this.base.preparers(cStar, dStar, leafCount, depth),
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

  public isPrepared(): Promise<boolean> {
    return this.under("call", "isPrepared", null, () => this.base.isPrepared());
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
