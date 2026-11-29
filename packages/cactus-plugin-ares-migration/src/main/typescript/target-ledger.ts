/*
 * TargetLedger port: the migration escrow seam (paper Section: adversary,
 * "Trusted component: the migration escrow", and Protocol Migration).
 *
 * The escrow is the single trusted component (TCB) of the migration. Its
 * assumed properties, which this port models, are:
 *  (i)  correct stage-then-commit execution - writes only enter a staging
 *       area; staged contents become target state only through a single
 *       commit, which the escrow executes once Q_e distinct member
 *       approvals of the endorsed pair (c*, d*) are recorded and every leaf
 *       of the plan is staged;
 *  (ii) no unilateral activation - staged state cannot be activated except
 *       through that commit;
 *  (iii) common code - the escrow code digest is fixed in cfg.
 *
 * The discipline is the one of escrow-rules.ts (four entry points: arm,
 * stage, approve, commit), which the Solidity escrow and the chaincode
 * enforce as well; the mock below holds no copy of the rules. Arming is an
 * act of the quorum: every member arms the endorsed tuple, and the first
 * tuple that the quorum of distinct members arms arms the escrow. Every
 * refused call rejects with an EscrowDisciplineError that carries the name
 * of the violation.
 *
 * Labels: the escrow knows c* and d* as labels, 0x-prefixed bytes32 strings
 * (the form the contract takes and the rules compare). The core's digests
 * are bare hex, the form its signatures verify over. The two helpers below
 * convert, and nothing else does:
 *   - a field named cStar / dStar is a label;
 *   - a field named cStarDigest / dStarDigest is a bare digest.
 *
 * The port is asynchronous (every method returns a promise): an escrow is a
 * contract on a ledger, so a real implementation awaits its transactions
 * and reads. Only the edges are asynchronous - the protocol core's pure
 * functions (the judge, the invariant self-check) stay synchronous and take
 * a plain EscrowSnapshot read off this port.
 */

import { Endorsement } from "./crypto";
import { MigrationDetail, migrationDetailOf } from "./ares-cfg";
import {
  ESCROW_VIOLATIONS,
  EscrowCommitRecord,
  EscrowEntry,
  EscrowResult,
  EscrowState,
  EscrowViolationName,
  approveEscrow,
  armEscrow,
  armsOf,
  commitEscrow,
  createEscrow,
  deliveredState,
  escrowFullyStaged,
  isStaged,
  stageEscrow,
  stagedInDeliveryOrder,
} from "./escrow-rules";
import { keccak256Hashing } from "./hashing";
import { StagedPlanTransaction, isBytes32 } from "./plan-digest";

// The types the port is written in, so that an implementation of the port
// needs this module only.
export type { EscrowCommitRecord, EscrowEntry } from "./escrow-rules";
export type { StagedPlanTransaction } from "./plan-digest";

/**
 * The names of the violations of the escrow discipline, shared by the
 * protocol core, the Solidity escrow and the chaincode.
 */
export type EscrowDisciplineViolation = EscrowViolationName;

/** A refused call of the escrow: the name of the violation says why. */
export class EscrowDisciplineError extends Error {
  constructor(
    public readonly violation: EscrowDisciplineViolation,
    detail: string,
  ) {
    super(`${violation}: ${detail}`);
    this.name = "EscrowDisciplineError";
  }
}

/**
 * The commit record: what the writers submit to the escrow and the members
 * publish together with the approvals - the endorsed pair with both
 * endorsement lists and the final checkpoint (c*, E*, d*, E_d, checkpoint).
 * The escrow takes no argument it cannot verify: the record stays off the
 * ledger, and the escrow records the labels, the approvers and the count.
 */
export interface CommitRecord {
  /** c*, the escrow's label of the digest of the consolidated view. */
  readonly cStar: string;
  /** E*: the endorsements of c*. */
  readonly cStarEndorsements: readonly Endorsement[];
  /** d*, the escrow's label of the plan digest. */
  readonly dStar: string;
  /** E_d: the endorsements of d*. */
  readonly dStarEndorsements: readonly Endorsement[];
  /** The checkpoint recorded after the last layer of the plan. */
  readonly finalCheckpoint: string;
}

/** The endorsed pair the escrow was armed with; empty labels before that. */
export interface ArmedPair {
  readonly cStar: string;
  readonly dStar: string;
}

/**
 * The label the escrow knows a digest by: its 32 bytes as a 0x-prefixed,
 * lower-case hex string.
 */
export function escrowLabelOf(digest: string): string {
  return `0x${digest.toLowerCase()}`;
}

/**
 * The bare hex digest an escrow label stands for; "" when the label is not
 * a bytes32 (fail closed: the empty digest equals no digest, and no
 * signature verifies over it).
 */
export function digestOfEscrowLabel(label: string): string {
  return isBytes32(label) ? label.slice(2).toLowerCase() : "";
}

/** Port implemented by the migration escrow support asset on the target. */
export interface ITargetLedger {
  readonly ledgerId: string;
  /**
   * arm: records that `memberId` arms the tuple (c*, d*, leafCount, depth),
   * once per member and tuple. The first tuple that the quorum of distinct
   * members arms arms the escrow; an arm of another tuple counts for
   * nothing.
   */
  arm(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void>;
  /**
   * stage: one transaction of the plan with its leaf index and proof.
   * Refuses a transaction that carries other labels, whose leaf is staged,
   * whose key another leaf wrote, or whose proof does not verify against
   * d*; a resubmission changes nothing.
   */
  stage(
    cStar: string,
    dStar: string,
    transaction: StagedPlanTransaction,
  ): Promise<void>;
  /** approve: one approval of the endorsed pair per member. */
  approve(memberId: string, cStar: string, dStar: string): Promise<void>;
  /**
   * commit: the single activation of the staged plan. The escrow executes
   * it only once quorum distinct approvals are recorded and every leaf of
   * the plan is staged; rejects otherwise. The record is the core's: the
   * escrow verifies nothing of it but the labels.
   */
  commit(record: CommitRecord): Promise<void>;
  /** The endorsed pair the escrow was armed with. */
  armedPair(): Promise<ArmedPair>;
  /** The members that armed the tuple, in order; none when no member did. */
  arms(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]>;
  /** The number of the plan's transactions; 0 before the escrow is armed. */
  leafCount(): Promise<number>;
  /** The number of levels of the plan's tree; 0 before the escrow is armed. */
  depth(): Promise<number>;
  /** The number of staged transactions. */
  stagedCount(): Promise<number>;
  /** Whether the leaf at `leafIndex` is staged. */
  isStaged(leafIndex: number): Promise<boolean>;
  /** True while the escrow is armed and every leaf of the plan is staged. */
  fullyStaged(): Promise<boolean>;
  /** The members that approved, in the order of their approvals. */
  approvals(): Promise<readonly string[]>;
  /** What the escrow recorded when it committed, as it holds it. */
  commitRecord(): Promise<EscrowCommitRecord | null>;
  /** Final state; null until the commit is recorded. */
  finalState(): Promise<ReadonlyMap<string, string> | null>;
  /** Staged transactions, by leaf index: the entries the commit delivers. */
  stagedEntries(): Promise<readonly EscrowEntry[]>;
  /** True while the escrow is armed and not committed. */
  isArmed(): Promise<boolean>;
  isCommitted(): Promise<boolean>;
  /** Number of commit activations recorded (must be 0 or 1). */
  activationCount(): Promise<number>;
}

/**
 * Plain, point-in-time read of an escrow: what the escrow holds, taken off
 * the port once so that synchronous code never touches the live ledger.
 */
export interface EscrowSnapshot {
  readonly activationCount: number;
  /** True only while the escrow is armed and not committed. */
  readonly isArmed: boolean;
  readonly isCommitted: boolean;
  /** The endorsed pair the escrow was armed with; empty labels before that. */
  readonly cStar: string;
  readonly dStar: string;
  /** The number of the plan's transactions; 0 before the escrow is armed. */
  readonly leafCount: number;
  readonly depth: number;
  /** The members that armed the tuple the escrow is armed with, in order. */
  readonly arms: readonly string[];
  /** The number of staged transactions at the time of the read. */
  readonly stagedCount: number;
  /** True while the escrow is armed and every leaf of the plan is staged. */
  readonly fullyStaged: boolean;
  /** The members that approved, in the order of their approvals. */
  readonly approvals: readonly string[];
  /** What the escrow recorded when it committed; null before that. */
  readonly commitRecord: EscrowCommitRecord | null;
  /** Final state at the time of the read; null when nothing was committed. */
  readonly finalState: ReadonlyMap<string, string> | null;
  /** The staged transactions, by leaf index. */
  readonly stagedEntries: readonly EscrowEntry[];
}

/** Reads an {@link EscrowSnapshot} off a target ledger (thirteen awaited reads). */
export async function readEscrowSnapshot(
  target: ITargetLedger,
): Promise<EscrowSnapshot> {
  const isArmed = await target.isArmed();
  const isCommitted = await target.isCommitted();
  const activationCount = await target.activationCount();
  const armedPair = await target.armedPair();
  const leafCount = await target.leafCount();
  const depth = await target.depth();
  const arms = await target.arms(
    armedPair.cStar,
    armedPair.dStar,
    leafCount,
    depth,
  );
  const stagedCount = await target.stagedCount();
  const fullyStaged = await target.fullyStaged();
  const approvals = await target.approvals();
  const commitRecord = await target.commitRecord();
  const finalState = await target.finalState();
  const stagedEntries = await target.stagedEntries();
  return {
    activationCount,
    isArmed,
    isCommitted,
    cStar: armedPair.cStar,
    dStar: armedPair.dStar,
    leafCount,
    depth,
    arms,
    stagedCount,
    fullyStaged,
    approvals,
    commitRecord,
    finalState,
    stagedEntries,
  };
}

/**
 * The deployment of an escrow: the members that may arm and approve, and
 * how many distinct ones arm the escrow and let a commit through. Fixed
 * when the escrow is deployed (the constructor of the contract, InitEscrow
 * in the chaincode).
 */
export interface EscrowDeployment {
  /** The members that may arm and approve: the committee of the configuration. */
  readonly committee: readonly string[];
  /** The distinct arms that arm the escrow and approvals a commit needs: Q_e. */
  readonly quorum: number;
  /**
   * How much of each migrated record the escrow stores: the migration
   * detail of the configuration of the run, handed down when the escrow is
   * deployed. The whole record ("full") when the deployment names none.
   */
  readonly migrationDetail?: MigrationDetail;
}

export interface InMemoryTargetLedgerOptions extends EscrowDeployment {
  readonly ledgerId: string;
}

/**
 * In-memory mock of the migration escrow. It holds the state of
 * escrow-rules.ts and applies the rules' functions to it, entry point for
 * entry point; the only thing it adds is the screening of malformed
 * arguments (the contract's ABI and the chaincode's parsing do that), so a
 * hostile call is a typed refusal and never a raw TypeError.
 *
 * The escrow records the migration detail of its deployment: the level the
 * plan's records are stored at. It implements the whole record ("full")
 * only, and a deployment naming another level is refused.
 */
export class InMemoryTargetLedger implements ITargetLedger {
  public readonly ledgerId: string;
  private readonly recordedDetail: MigrationDetail;
  private state: EscrowState;
  private activations = 0;

  constructor(options: InMemoryTargetLedgerOptions) {
    this.ledgerId = options.ledgerId;
    // Refused before the escrow exists, like a committee it cannot be
    // deployed with: the escrow would record a level it does not store.
    this.recordedDetail = migrationDetailOf(options);
    const created = createEscrow(options.committee, options.quorum);
    if (typeof created === "string") {
      // The deployment is refused before the escrow exists: it cannot be
      // armed with this committee and quorum.
      throw new EscrowDisciplineError(
        "invalid-committee",
        `escrow ${this.ledgerId} cannot be deployed (${created}): it needs distinct members and a quorum between one and all`,
      );
    }
    this.state = created;
  }

  /** arm: records that the member arms the tuple, once per member and tuple. */
  public async arm(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    this.apply(
      armEscrow(
        keccak256Hashing,
        this.state,
        cStar,
        dStar,
        leafCount,
        depth,
        memberId,
      ),
    );
  }

  /** stage: one transaction of the plan, verified against d*. */
  public async stage(
    cStar: string,
    dStar: string,
    transaction: StagedPlanTransaction,
  ): Promise<void> {
    if (!areLabels(cStar, dStar)) {
      this.refuse("labels-mismatch");
    }
    if (!isStagedTransaction(transaction)) {
      this.refuse("invalid-entry");
    }
    // The escrow keeps the transaction, not the proof it verified it with.
    const entry: EscrowEntry = {
      layer: transaction.layer,
      key: transaction.key,
      value: transaction.value,
    };
    this.apply(
      stageEscrow(
        keccak256Hashing,
        this.state,
        cStar,
        dStar,
        transaction.index,
        entry,
        transaction.proof,
      ),
    );
  }

  /** approve: one approval of the endorsed pair per member. */
  public async approve(
    memberId: string,
    cStar: string,
    dStar: string,
  ): Promise<void> {
    if (!areLabels(cStar, dStar)) {
      this.refuse("labels-mismatch");
    }
    this.apply(approveEscrow(this.state, cStar, dStar, memberId));
  }

  /**
   * commit: the single activation of the staged plan. The escrow takes no
   * argument it cannot verify: the record must name the armed pair, and
   * the endorsement lists are the members' publication, not the escrow's.
   */
  public async commit(record: CommitRecord): Promise<void> {
    const result = commitEscrow(this.state);
    if (!result.ok) {
      this.apply(result);
    }
    if (
      record === null ||
      typeof record !== "object" ||
      !areLabels(record.cStar, record.dStar) ||
      record.cStar.toLowerCase() !== this.state.cStar ||
      record.dStar.toLowerCase() !== this.state.dStar
    ) {
      this.refuse("labels-mismatch");
    }
    this.state = result.state;
    this.activations += 1;
  }

  public async armedPair(): Promise<ArmedPair> {
    return { cStar: this.state.cStar, dStar: this.state.dStar };
  }

  public async arms(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    return armsOf(keccak256Hashing, this.state, {
      cStar,
      dStar,
      leafCount,
      depth,
    });
  }

  public async leafCount(): Promise<number> {
    return this.state.leafCount;
  }

  public async depth(): Promise<number> {
    return this.state.depth;
  }

  public async stagedCount(): Promise<number> {
    return Object.keys(this.state.staged).length;
  }

  public async isStaged(leafIndex: number): Promise<boolean> {
    return isStaged(this.state, leafIndex);
  }

  public async fullyStaged(): Promise<boolean> {
    return this.state.phase === "ARMED" && escrowFullyStaged(this.state);
  }

  public async approvals(): Promise<readonly string[]> {
    return [...this.state.approvals];
  }

  public async commitRecord(): Promise<EscrowCommitRecord | null> {
    return this.state.commit ?? null;
  }

  public async finalState(): Promise<ReadonlyMap<string, string> | null> {
    // Staged state is never readable as final state before the commit.
    return this.state.phase === "COMMITTED"
      ? new Map(Object.entries(deliveredState(this.state)))
      : null;
  }

  public async stagedEntries(): Promise<readonly EscrowEntry[]> {
    return stagedInDeliveryOrder(this.state);
  }

  public async isArmed(): Promise<boolean> {
    return this.state.phase === "ARMED";
  }

  public async isCommitted(): Promise<boolean> {
    return this.state.phase === "COMMITTED";
  }

  public async activationCount(): Promise<number> {
    return this.activations;
  }

  /**
   * The escrow's state as the rules hold it. Not part of the port: a plain
   * accessor for the simulated ledgers, which expose it as one read.
   */
  public escrowState(): EscrowState {
    return this.state;
  }

  /**
   * The migration detail the escrow was deployed with: how much of each
   * migrated record it stores. Not part of the port: a plain read for the
   * simulated ledgers.
   */
  public get migrationDetail(): MigrationDetail {
    return this.recordedDetail;
  }

  /** Stores the state of an accepted call; refuses with the name of a rejected one. */
  private apply(result: EscrowResult): void {
    if (!result.ok) {
      this.refuse(
        isViolationName(result.violation) ? result.violation : "invalid-entry",
      );
    }
    this.state = result.state;
  }

  private refuse(violation: EscrowViolationName): never {
    throw new EscrowDisciplineError(
      violation,
      `escrow ${this.ledgerId} refused the call: ${this.describe(violation)}`,
    );
  }

  /** What the escrow holds, for the message of a refusal (every name of the rules). */
  private describe(violation: EscrowViolationName): string {
    const stagedCount = Object.keys(this.state.staged).length;
    switch (violation) {
      case "invalid-committee":
        return "the committee needs distinct members and a quorum between one and all";
      case "already-armed":
        return "that member armed the tuple already";
      case "invalid-arm":
        return "arm needs bytes32 labels, at least one transaction, and the depth of a tree with that many leaves";
      case "staging-after-commit":
        return "the escrow is committed and closed";
      case "staging-before-armed":
      case "commit-before-armed":
        return "the escrow is not armed";
      case "already-committed":
        return "staged state cannot be activated twice";
      case "labels-mismatch":
        return `the labels are not the pair the escrow is armed with (${this.state.cStar}, ${this.state.dStar})`;
      case "invalid-entry":
        return "a transaction needs a non-empty key";
      case "index-out-of-range":
        return `the leaf index must lie between 0 and ${this.state.leafCount - 1}`;
      case "already-staged":
        return "another transaction is staged at that leaf index already";
      case "duplicate-key":
        return "another leaf of the plan staged a transaction that writes that key already";
      case "proof-invalid":
        return "the transaction's leaf does not verify at that index against d*";
      case "not-a-member":
        return "only a member of the committee may do that";
      case "already-approved":
        return "that member approved already";
      case "commit-without-quorum":
        return `${this.state.approvals.length} distinct approvals are recorded, quorum ${this.state.quorum}`;
      case "plan-not-fully-staged":
        return `${stagedCount} of ${this.state.leafCount} transactions of the plan are staged`;
      default: {
        // Every name of the rules is described above.
        const exhaustive: never = violation;
        throw new Error(`undescribed escrow violation ${String(exhaustive)}`);
      }
    }
  }
}

function areLabels(cStar: unknown, dStar: unknown): boolean {
  return typeof cStar === "string" && typeof dStar === "string";
}

/** The rules state a refusal's name as a string; it is always one of their names. */
function isViolationName(name: string): name is EscrowViolationName {
  return (ESCROW_VIOLATIONS as ReadonlyArray<string>).includes(name);
}

/** Whether a call's argument has the shape of a staged plan transaction. */
function isStagedTransaction(
  transaction: unknown,
): transaction is StagedPlanTransaction {
  if (transaction === null || typeof transaction !== "object") {
    return false;
  }
  const candidate = transaction as StagedPlanTransaction;
  return (
    Number.isInteger(candidate.layer) &&
    typeof candidate.key === "string" &&
    typeof candidate.value === "string" &&
    Number.isInteger(candidate.index) &&
    Array.isArray(candidate.proof)
  );
}
