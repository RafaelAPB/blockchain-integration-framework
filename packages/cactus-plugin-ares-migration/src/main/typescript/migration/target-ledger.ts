/*
 * TargetLedger port: the migration support asset on the target ledger.
 *
 * The target ledger authenticates callers and executes the migrator code
 * pinned in the configuration. Trust in that execution does not extend to
 * an operator's transcript or its mapping of controllers to member names.
 * The following properties apply to the pinned migrator:
 *  (i)  correct stage-then-commit execution - writes only enter a staging
 *       area; staged contents become target state only through a single
 *       commit, which requires Q_e distinct controller approvals of the
 *       prepared pair (c*, d*) and every leaf of the plan to be staged;
 *  (ii) no unilateral activation - staged state cannot be activated except
 *       through that commit;
 *  (iii) common code - the escrow code digest is fixed in cfg.
 *
 * The discipline is the one of escrow-rules.ts (the entry points prepare,
 * stage, stageBatch, approve, commit and claim), which the Solidity escrow
 * and the chaincode enforce as well; the mock below holds no copy of the
 * rules. The first tuple to receive a quorum of distinct controller
 * prepares becomes the prepared tuple. Other accepted prepares remain
 * observable but cannot change that selection. Every refused call rejects
 * with an EscrowDisciplineError that carries the name of the violation.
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

import { Endorsement } from "../cryptography/crypto";
import {
  DEFAULT_MIGRATION_GRANULARITY,
  MigrationGranularity,
} from "../protocol/ares-cfg";
import {
  ESCROW_VIOLATIONS,
  EscrowCommitRecord,
  EscrowEntry,
  EscrowGranularity,
  EscrowResult,
  EscrowState,
  EscrowViolationName,
  PrepareTuple,
  StagedPlanBatch,
  approveEscrow,
  claimEscrow,
  claimedCountOf,
  prepareEscrow,
  preparersOf,
  commitEscrow,
  createEscrow,
  deliveredState,
  escrowFullyStaged,
  isClaimed,
  isStaged,
  stageBatchEscrow,
  stageEscrow,
  stagedCountOf,
  stagedInDeliveryOrder,
} from "./escrow-rules";
import { keccak256Hashing } from "../cryptography/hashing";
import { simulatedRuntimeCodeDigest } from "../protocol/code-digests";
import { PlanTransaction, isBytes32 } from "./plan-digest";

// The types the port is written in, so that an implementation of the port
// needs this module only.
export type {
  EscrowCommitRecord,
  EscrowEntry,
  EscrowGranularity,
  StagedPlanBatch,
} from "./escrow-rules";
export type { StagedPlanTransaction } from "./plan-digest";

/**
 * A transaction as a stage or a claim hands it to the escrow: the entry it
 * writes, the index of its leaf and the proof of that leaf. The escrow
 * computes the leaf from the entry, so that a proof cannot be moved from one
 * entry to another; a caller does not have to carry it.
 */
export interface StagedCall extends PlanTransaction {
  /** The position of the leaf of the transaction in the plan. */
  readonly index: number;
  /** The inclusion proof of the leaf, against d*. */
  readonly proof: readonly string[];
}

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

/** The endorsed pair the escrow was prepared with; empty labels before that. */
export interface PreparedPair {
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

/** A conclusive negative inspection, distinct from an RPC or I/O failure. */
export class MigratorInspectionRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "MigratorInspectionRefusal";
  }
}

/** Configuration and state observed on one deployed instance. */
export interface IMigratorInspection {
  readonly migratorAddress: string;
  readonly approverKeys: readonly string[];
  readonly threshold: number;
  readonly fresh: boolean;
  /** 0x-prefixed Keccak digest of runtime bytes (a code manifest on the model). */
  readonly runtimeCodeDigest: string;
}

/** One deployed instance's immutable commit, with raw target approvers. */
export interface IControllerCommit {
  readonly ledgerId: string;
  readonly migratorAddress: string;
  readonly commit: EscrowCommitRecord | null;
}

/**
 * Accepted actions on one deployed instance at one point in ledger history.
 * Controllers (including commit.approvers) are raw target identities; the
 * caller binds them to members separately. Losing and sub-quorum tuples are
 * retained. Approvals have no pair until the escrow has been prepared.
 */
export interface IControllerActions extends IControllerCommit {
  readonly prepares: readonly (PrepareTuple & {
    readonly controllers: readonly string[];
  })[];
  readonly approvals:
    | (PreparedPair & { readonly controllers: readonly string[] })
    | null;
}

/** Port implemented by the migration escrow support asset on the target. */
export interface ITargetLedger {
  readonly ledgerId: string;
  /** Deploy a reserved instance during Agreement; omitted for an attached escrow. */
  deployMigrator?(): Promise<void>;
  /** Uncached observation; approverKeys are controllers, not votes. */
  inspectMigrator(): Promise<IMigratorInspection>;
  /** Independent ledger read; absent or rejects if the records cannot be read. */
  readControllerActions?(): Promise<IControllerActions>;
  /** Independent commit read; does not require historical prepare records. */
  readControllerCommit?(): Promise<IControllerCommit>;
  /**
   * prepare: records that `memberId` prepares the tuple (c*, d*, leafCount, depth),
   * once per member and tuple. The first tuple to reach quorum prepares the
   * escrow; later votes do not change the prepared tuple.
   */
  prepare(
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
  stage(cStar: string, dStar: string, transaction: StagedCall): Promise<void>;
  /**
   * stageBatch: a block of the plan's entries with one proof, at digest
   * and packed digest. Refuses a block that is misaligned, beyond the plan
   * or of the wrong length, whose leaves are staged, whose proof does not
   * verify against d*, whose entries at digest do not build the root that
   * the proof names, and every block under the packed level; a
   * resubmission changes nothing.
   */
  stageBatch(
    cStar: string,
    dStar: string,
    batch: StagedPlanBatch,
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
  /**
   * claim: at packed digest, after the commit, one transaction with the
   * proof of its entry; the escrow writes it as final. Refuses a claim
   * under another level or before the commit, a second claim of an entry,
   * and a proof that does not verify against d*.
   */
  claim(cStar: string, dStar: string, transaction: StagedCall): Promise<void>;
  /** The endorsed pair the escrow was prepared with. */
  preparedPair(): Promise<PreparedPair>;
  /** The members that prepared the tuple, in order; none when no member did. */
  preparers(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]>;
  /** The number of the plan's transactions; 0 before the escrow is prepared. */
  leafCount(): Promise<number>;
  /** The number of levels of the plan's tree; 0 before the escrow is prepared. */
  depth(): Promise<number>;
  /** What the escrow stores for each entry of the plan; fixed at its deployment. */
  migrationGranularity(): Promise<EscrowGranularity>;
  /** The number of staged leaves, with an entry or with a bit. */
  stagedCount(): Promise<number>;
  /** Whether the leaf at `leafIndex` is staged. */
  isStaged(leafIndex: number): Promise<boolean>;
  /** The number of entries the users claimed at packed digest; 0 under another granularity. */
  claimedCount(): Promise<number>;
  /** Whether the entry at `leafIndex` was claimed. */
  isClaimed(leafIndex: number): Promise<boolean>;
  /** True while the escrow is prepared and every leaf of the plan is staged. */
  fullyStaged(): Promise<boolean>;
  /** The members that approved, in the order of their approvals. */
  approvals(): Promise<readonly string[]>;
  /** What the escrow recorded when it committed, as it holds it. */
  commitRecord(): Promise<EscrowCommitRecord | null>;
  /** Final state; null until the commit is recorded. */
  finalState(): Promise<ReadonlyMap<string, string> | null>;
  /** Staged transactions, by leaf index: the entries the commit delivers. */
  stagedEntries(): Promise<readonly EscrowEntry[]>;
  /** True while the escrow is prepared and not committed. */
  isPrepared(): Promise<boolean>;
  isCommitted(): Promise<boolean>;
  /** Number of commit activations recorded (must be 0 or 1). */
  activationCount(): Promise<number>;
  /**
   * Hands over every transaction the ledger sends to the escrow, when its
   * receipt is read: the seam of the run's operation log. A ledger that
   * sends no transaction, an in-memory escrow, leaves the method out; so
   * does one that reads no receipt.
   */
  onReceipt?(listener: (receipt: EscrowReceipt) => void): void;
}

/** The entry points of the escrow a transaction calls. */
export type EscrowEntryPoint =
  | "prepare"
  | "stage"
  | "stageBatch"
  | "claim"
  | "approve"
  | "commit";

/**
 * A transaction of the escrow as the ledger that took it reports it: what
 * a ledger hands to {@link ITargetLedger.onReceipt}.
 */
export interface EscrowReceipt {
  /** The entry point the transaction called. */
  readonly entryPoint: EscrowEntryPoint;
  /** The hash, or the identifier, the ledger gave the transaction. */
  readonly transactionHash: string;
  /**
   * `mined`: the transaction went through. `reverted`: the contract
   * refused it, and its gas is spent all the same.
   */
  readonly status: "mined" | "reverted";
  /** The gas the transaction used; absent where the ledger meters no gas. */
  readonly gasUsed?: number;
  /**
   * The time from the send to the reading of the receipt, in milliseconds;
   * absent where a transaction settles at once.
   */
  readonly receiptMs?: number;
}

/**
 * Plain, point-in-time read of an escrow: what the escrow holds, taken off
 * the port once so that synchronous code never touches the live ledger.
 */
export interface EscrowSnapshot {
  readonly activationCount: number;
  /** True only while the escrow is prepared and not committed. */
  readonly isPrepared: boolean;
  readonly isCommitted: boolean;
  /** The endorsed pair the escrow was prepared with; empty labels before that. */
  readonly cStar: string;
  readonly dStar: string;
  /** The number of the plan's transactions; 0 before the escrow is prepared. */
  readonly leafCount: number;
  readonly depth: number;
  /** What the escrow stores for each entry of the plan; fixed at its deployment. */
  readonly migrationGranularity: EscrowGranularity;
  /** The members that prepared the tuple the escrow is prepared with, in order. */
  readonly preparers: readonly string[];
  /** The number of staged leaves at the time of the read, with an entry or with a bit. */
  readonly stagedCount: number;
  /** True while the escrow is prepared and every leaf of the plan is staged. */
  readonly fullyStaged: boolean;
  /** The members that approved, in the order of their approvals. */
  readonly approvals: readonly string[];
  /** What the escrow recorded when it committed; null before that. */
  readonly commitRecord: EscrowCommitRecord | null;
  /** Final state at the time of the read; null when nothing was committed. */
  readonly finalState: ReadonlyMap<string, string> | null;
  /** The entries the escrow holds: staged at packed and digest, claimed at packed digest. */
  readonly stagedEntries: readonly EscrowEntry[];
}

/** Reads an {@link EscrowSnapshot} off a target ledger (fifteen awaited reads). */
export async function readEscrowSnapshot(
  target: ITargetLedger,
): Promise<EscrowSnapshot> {
  const isPrepared = await target.isPrepared();
  const isCommitted = await target.isCommitted();
  const activationCount = await target.activationCount();
  const preparedPair = await target.preparedPair();
  const leafCount = await target.leafCount();
  const depth = await target.depth();
  const migrationGranularity = await target.migrationGranularity();
  const preparers = await target.preparers(
    preparedPair.cStar,
    preparedPair.dStar,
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
    isPrepared,
    isCommitted,
    cStar: preparedPair.cStar,
    dStar: preparedPair.dStar,
    leafCount,
    depth,
    migrationGranularity,
    preparers,
    stagedCount,
    fullyStaged,
    approvals,
    commitRecord,
    finalState,
    stagedEntries,
  };
}

/**
 * The deployment of an escrow: the members that may prepare and approve, and
 * how many distinct ones prepare the escrow and let a commit through. Fixed
 * when the escrow is deployed (the constructor of the contract, InitEscrow
 * in the chaincode).
 */
export interface EscrowDeployment {
  /** Simulation signer routing, member id -> controller address. */
  readonly controllerKeys?: Readonly<Record<string, string>>;
  readonly migratorAddress?: string;
  /** In the simulator, reserve the instance but do not deploy before Agreement. */
  readonly deferDeployment?: boolean;
  /**
   * Members that returned target controllers. The authorization set is
   * fixed before Agreement endorsements, not derived from those endorsements.
   */
  readonly committee: readonly string[];
  /** The distinct prepares that prepare the escrow and approvals a commit needs: Q_e. */
  readonly quorum: number;
  /**
   * What the escrow stores for each migrated entry: the migration
   * granularity of the configuration of the run, handed down when the
   * escrow is deployed. The latest value of each key ("packed") when the
   * deployment names none.
   */
  readonly migrationGranularity?: MigrationGranularity;
}

export interface InMemoryTargetLedgerOptions extends EscrowDeployment {
  readonly ledgerId: string;
}

/** Transport translation only: never used to construct the trusted readback. */
export class TargetControllers {
  private readonly members: Map<string, string>;
  constructor(private readonly keys?: Readonly<Record<string, string>>) {
    this.members = new Map(
      Object.entries(keys ?? {}).map(([id, key]) => [key, id]),
    );
  }
  public key(id: string): string {
    if (!this.keys) return id;
    if (!Object.hasOwn(this.keys, id))
      throw new EscrowDisciplineError(
        "not-a-member",
        `Unknown controller for ${id}`,
      );
    return this.keys[id];
  }
  public member(key: string): string {
    return this.members.get(key) ?? key;
  }
  public record(record: EscrowCommitRecord | null): EscrowCommitRecord | null {
    return (
      record && {
        ...record,
        approvers: record.approvers.map((key) => this.member(key)),
      }
    );
  }
}

/**
 * In-memory mock of the migration escrow. It holds the state of
 * escrow-rules.ts and applies the rules' functions to it, entry point for
 * entry point; the only thing it adds is the screening of malformed
 * arguments (the contract's ABI and the chaincode's parsing do that), so a
 * hostile call is a typed refusal and never a raw TypeError.
 *
 * The escrow records the migration granularity of its deployment: what it
 * stores for each entry of the plan. It stores the latest value of each
 * key, its digest, or a bit the users redeem; a deployment naming the
 * whole history is refused.
 */
export class InMemoryTargetLedger implements ITargetLedger {
  public readonly ledgerId: string;
  public readonly migratorAddress: string;
  private readonly controllers: TargetControllers;
  private state: EscrowState;
  private activations = 0;

  constructor(options: InMemoryTargetLedgerOptions) {
    this.ledgerId = options.ledgerId;
    this.migratorAddress = options.migratorAddress ?? `${this.ledgerId}/escrow`;
    this.controllers = new TargetControllers(options.controllerKeys);
    // Refused before the escrow exists, like a committee it cannot be
    // deployed with: the escrow would record a granularity it does not store.
    const granularity =
      options.migrationGranularity ?? DEFAULT_MIGRATION_GRANULARITY;
    const created = createEscrow(
      options.committee.map((id) => this.controllers.key(id)),
      options.quorum,
      granularity as EscrowGranularity,
    );
    if (typeof created === "string") {
      // The deployment is refused before the escrow exists: it cannot be
      // prepared with this committee and quorum, or it would store what it
      // does not store.
      throw new EscrowDisciplineError(
        created,
        `escrow ${this.ledgerId} cannot be deployed (${created}): it needs distinct members and a quorum between one and all, and a granularity it stores`,
      );
    }
    this.state = created;
  }

  public async inspectMigrator(): Promise<IMigratorInspection> {
    return {
      migratorAddress: this.migratorAddress,
      approverKeys: [...this.state.members],
      threshold: this.state.quorum,
      fresh:
        this.state.phase === "OPEN" &&
        Object.keys(this.state.preparers).length === 0,
      runtimeCodeDigest: simulatedRuntimeCodeDigest(),
    };
  }

  private controllerCommit(): IControllerCommit {
    const { commit } = this.state;
    return {
      ledgerId: this.ledgerId,
      migratorAddress: this.migratorAddress,
      commit: commit ? { ...commit, approvers: [...commit.approvers] } : null,
    };
  }

  public async readControllerCommit(): Promise<IControllerCommit> {
    return this.controllerCommit();
  }

  public async readControllerActions(): Promise<IControllerActions> {
    const { preparers, phase, cStar, dStar, approvals } = this.state;
    return {
      ...this.controllerCommit(),
      prepares: Object.values(preparers).map(({ members, ...tuple }) => ({
        ...tuple,
        controllers: [...members],
      })),
      approvals:
        phase === "OPEN" ? null : { cStar, dStar, controllers: [...approvals] },
    };
  }

  /** prepare: records that the member prepares the tuple, once per member and tuple. */
  public async prepare(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    this.apply(
      prepareEscrow(
        keccak256Hashing,
        this.state,
        cStar,
        dStar,
        leafCount,
        depth,
        this.controllers.key(memberId),
      ),
    );
  }

  /** stage: one transaction of the plan, verified against d*. */
  public async stage(
    cStar: string,
    dStar: string,
    transaction: StagedCall,
  ): Promise<void> {
    if (!areLabels(cStar, dStar)) {
      this.refuse("labels-mismatch");
    }
    if (!isStagedTransaction(transaction)) {
      this.refuse("invalid-entry");
    }
    // The escrow keeps the transaction, not the proof it verified it with.
    this.apply(
      stageEscrow(
        keccak256Hashing,
        this.state,
        cStar,
        dStar,
        transaction.index,
        entryOf(transaction),
        transaction.proof,
      ),
    );
  }

  /** stageBatch: a block of the plan's entries, with one proof of its root against d*. */
  public async stageBatch(
    cStar: string,
    dStar: string,
    batch: StagedPlanBatch,
  ): Promise<void> {
    if (!areLabels(cStar, dStar)) {
      this.refuse("labels-mismatch");
    }
    if (!isStagedBatch(batch)) {
      this.refuse("invalid-batch");
    }
    this.apply(
      stageBatchEscrow(keccak256Hashing, this.state, cStar, dStar, batch),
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
    this.apply(
      approveEscrow(this.state, cStar, dStar, this.controllers.key(memberId)),
    );
  }

  /**
   * commit: the single activation of the staged plan. The escrow takes no
   * argument it cannot verify: the record must name the prepared pair, and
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

  /** claim: at packed digest after the commit, one entry with the proof of its leaf. */
  public async claim(
    cStar: string,
    dStar: string,
    transaction: StagedCall,
  ): Promise<void> {
    if (!areLabels(cStar, dStar)) {
      this.refuse("labels-mismatch");
    }
    if (!isStagedTransaction(transaction)) {
      this.refuse("invalid-entry");
    }
    this.apply(
      claimEscrow(
        keccak256Hashing,
        this.state,
        cStar,
        dStar,
        transaction.index,
        entryOf(transaction),
        transaction.proof,
      ),
    );
  }

  public async preparedPair(): Promise<PreparedPair> {
    return { cStar: this.state.cStar, dStar: this.state.dStar };
  }

  public async preparers(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    return preparersOf(keccak256Hashing, this.state, {
      cStar,
      dStar,
      leafCount,
      depth,
    }).map((key) => this.controllers.member(key));
  }

  public async leafCount(): Promise<number> {
    return this.state.leafCount;
  }

  public async depth(): Promise<number> {
    return this.state.depth;
  }

  public async migrationGranularity(): Promise<EscrowGranularity> {
    return this.state.migrationGranularity;
  }

  public async stagedCount(): Promise<number> {
    return stagedCountOf(this.state);
  }

  public async isStaged(leafIndex: number): Promise<boolean> {
    return isStaged(this.state, leafIndex);
  }

  public async claimedCount(): Promise<number> {
    return claimedCountOf(this.state);
  }

  public async isClaimed(leafIndex: number): Promise<boolean> {
    return isClaimed(this.state, leafIndex);
  }

  public async fullyStaged(): Promise<boolean> {
    return this.state.phase === "PREPARED" && escrowFullyStaged(this.state);
  }

  public async approvals(): Promise<readonly string[]> {
    return this.state.approvals.map((key) => this.controllers.member(key));
  }

  public async commitRecord(): Promise<EscrowCommitRecord | null> {
    return this.controllers.record(this.state.commit ?? null);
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

  public async isPrepared(): Promise<boolean> {
    return this.state.phase === "PREPARED";
  }

  public async isCommitted(): Promise<boolean> {
    return this.state.phase === "COMMITTED";
  }

  public async activationCount(): Promise<number> {
    return this.activations;
  }

  /**
   * The escrow's state as the rules hold it. Not part of the port: a plain
   * accessor for the simulated ledgers, which expose it as one read. It is
   * the live state, whose records the rules write in place: a caller that
   * keeps it clones it first (cloneEscrowState).
   */
  public escrowState(): EscrowState {
    return this.state;
  }

  /**
   * The migration granularity the escrow was deployed with: what it stores
   * for each entry of the plan. Not part of the port: a plain read for the
   * simulated ledgers.
   */
  public get recordedGranularity(): EscrowGranularity {
    return this.state.migrationGranularity;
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
    const stagedCount = stagedCountOf(this.state);
    switch (violation) {
      case "invalid-committee":
        return "the committee needs distinct members and a quorum between one and all";
      case "already-prepared":
        return "that member prepared the tuple already";
      case "invalid-prepare":
        return "prepare needs bytes32 labels, at least one transaction, and the depth of a tree with that many leaves";
      case "staging-after-commit":
        return "the escrow is committed and closed";
      case "staging-before-prepared":
      case "commit-before-prepared":
        return "the escrow is not prepared";
      case "already-committed":
        return "staged state cannot be activated twice";
      case "labels-mismatch":
        return `the labels are not the pair the escrow is prepared with (${this.state.cStar}, ${this.state.dStar})`;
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
      case "invalid-granularity":
        return "the escrow stores the latest value of each key, its digest, or a bit the users redeem; no history is replayed";
      case "invalid-batch":
        return "a block starts at a multiple of its size, holds a power of two of entries inside the plan, and names its leaves and keys at digest only";
      case "stage-form-not-allowed":
        return `one transaction with its proof is staged under packed, a block under digest and packed digest, and an entry is claimed at packed digest only (the escrow stores ${this.state.migrationGranularity})`;
      case "claim-before-commit":
        return "entries are claimed after the commit";
      case "already-claimed":
        return "that entry was claimed already";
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
function isStagedTransaction(transaction: unknown): transaction is StagedCall {
  if (transaction === null || typeof transaction !== "object") {
    return false;
  }
  const candidate = transaction as StagedCall;
  return (
    Number.isInteger(candidate.layer) &&
    typeof candidate.key === "string" &&
    typeof candidate.value === "string" &&
    Number.isInteger(candidate.index) &&
    Array.isArray(candidate.proof)
  );
}

/** The entry a staged transaction writes: its layer, key and value. */
function entryOf(transaction: StagedCall): EscrowEntry {
  return {
    layer: transaction.layer,
    key: transaction.key,
    value: transaction.value,
  };
}

/** Whether a call's argument has the shape of a block of the plan. */
function isStagedBatch(batch: unknown): batch is StagedPlanBatch {
  if (batch === null || typeof batch !== "object") {
    return false;
  }
  const candidate = batch as StagedPlanBatch;
  return (
    Number.isInteger(candidate.firstIndex) &&
    Number.isInteger(candidate.blockSize) &&
    typeof candidate.blockRoot === "string" &&
    Array.isArray(candidate.entries) &&
    candidate.entries.every((entry) => typeof entry === "string") &&
    Array.isArray(candidate.proof)
  );
}
