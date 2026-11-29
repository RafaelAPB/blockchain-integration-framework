/*
 * In-process simulation core shared by the (also simulated) besu and fabric
 * ledger facades: plain string-key/string-value namespaces with per-height
 * snapshots, contract-maintained Merkle roots, a burn-on-source freeze flag,
 * and a migration escrow whose discipline is delegated to the protocol
 * core's own InMemoryTargetLedger so the two can never drift apart.
 *
 * Every state-mutating operation is one transaction and appends one block
 * height (putBatch appends one block for many writes), which gives the
 * evaluation harness honest transaction counts, written-byte accounting, and
 * height-addressable state roots.
 *
 * The mutating operations are asynchronous: the escrow discipline they
 * delegate to is the protocol core's own asynchronous InMemoryTargetLedger,
 * which applies the rules of escrow-rules.ts. A transaction still mutates
 * before any height advances, so a refused transaction is atomic.
 *
 * TODO-MVP: simulation only. The real facades must translate these
 * operations into connector calls (invokeContract/transact) against deployed
 * AresKVStore/AresEscrow instances; see ledgers/besu/besu-client.ts and
 * ledgers/fabric/fabric-client.ts for the documented real-impl shapes.
 */

import { buildMerkleTree } from "../../merkle";
import { MigrationDetail } from "../../ares-cfg";
import { StagedPlanTransaction } from "../../plan-digest";
import {
  EscrowDeployment,
  EscrowDisciplineError,
  InMemoryTargetLedger,
} from "../../target-ledger";

/** Lifecycle of one KV namespace: open for writes, or burned post-migration. */
export type KvNamespaceStatus = "OPEN" | "MIGRATED";

/** One recorded transaction of the simulated ledger. */
export interface SimulatedTxRecord {
  readonly txId: string;
  readonly height: number;
  readonly contractId: string;
  readonly method: string;
  /** Bytes of key+value payload persisted by the transaction. */
  readonly writtenBytes: number;
  /** Number of storage slots the transaction wrote (gas model input). */
  readonly storageWrites: number;
}

interface InstanceState {
  readonly name: string;
  /** One entry per block height; index == height. */
  readonly snapshots: Array<Map<string, string>>;
  frozen: boolean;
}

export interface SimulatedKvLedgerCoreOptions {
  readonly ledgerId: string;
  /** Namespace names of the deployed KV contract instances. */
  readonly kvInstanceNames: readonly string[];
  /**
   * The escrow deployed on the ledger: its committee, its quorum and the
   * migration detail it stores the plan's records at. A ledger deployed
   * without one holds no escrow, and every escrow transaction on it is
   * refused.
   */
  readonly escrow?: EscrowDeployment;
}

/**
 * Namespaced key of an entry: `<instanceName>/<key>`. The whole-migration
 * state root (the "namespace root") is the Merkle root over these keys.
 */
export function namespacedKey(instanceName: string, key: string): string {
  return `${instanceName}/${key}`;
}

/** Deterministic pseudo-transaction id (monotonic counter + method). */
function nextTxId(counter: number, method: string): string {
  return `tx-${counter.toString().padStart(8, "0")}-${method}`;
}

export class SimulatedKvLedgerCore {
  public readonly ledgerId: string;
  private readonly instances = new Map<string, InstanceState>();
  private readonly escrowLedger: InMemoryTargetLedger | null;
  private readonly txRecords: SimulatedTxRecord[] = [];
  private txCounter = 0;

  constructor(options: SimulatedKvLedgerCoreOptions) {
    this.ledgerId = options.ledgerId;
    for (const name of options.kvInstanceNames) {
      this.instances.set(name, {
        name,
        snapshots: [new Map<string, string>()],
        frozen: false,
      });
    }
    this.escrowLedger =
      options.escrow === undefined
        ? null
        : new InMemoryTargetLedger({
            ledgerId: options.ledgerId,
            committee: options.escrow.committee,
            quorum: options.escrow.quorum,
            migrationDetail: options.escrow.migrationDetail,
          });
  }

  // ---- Heights and commitments ------------------------------------------

  /** Current (latest) simulated block height. */
  public get currentHeight(): number {
    return this.instanceState(this.firstInstanceName()).snapshots.length - 1;
  }

  /** Entries of one KV instance at `height`. */
  public instanceEntriesAt(
    instanceName: string,
    height: number,
  ): ReadonlyMap<string, string> {
    const instance = this.instanceState(instanceName);
    const snapshot = instance.snapshots[height];
    if (snapshot === undefined) {
      throw new Error(
        `SimulatedKvLedgerCore(${this.ledgerId}): instance ${instanceName} has no height ${height} (current ${this.currentHeight})`,
      );
    }
    return snapshot;
  }

  /** Contract-maintained Merkle root of one KV instance at `height`. */
  public instanceRootAt(instanceName: string, height: number): string {
    return this.rootOfEntries(this.instanceEntriesAt(instanceName, height));
  }

  /**
   * Namespace root at `height`: Merkle root over every entry of every KV
   * instance under its namespaced key. This is the state root signed by
   * readers in their view headers and published by state anchors.
   */
  public namespaceRootAt(height: number): string {
    return this.rootOfEntries(this.namespacedEntriesAt(height));
  }

  /**
   * All state roots committed at `height`: the namespace root plus each
   * instance's own contract-maintained root. View acceptance (Invariant 2)
   * accepts a header state root that appears in this list.
   */
  public committedRootsAt(height: number): readonly string[] {
    const roots = [this.namespaceRootAt(height)];
    for (const name of this.sortedInstanceNames()) {
      roots.push(this.instanceRootAt(name, height));
    }
    return roots;
  }

  // ---- KV store role ------------------------------------------------------

  /**
   * Writes one batch of entries into one KV instance and appends a block.
   * Refused once the namespace is frozen (burn-on-source).
   */
  public async putBatch(
    instanceName: string,
    writes: Readonly<Record<string, string>>,
  ): Promise<SimulatedTxRecord> {
    const instance = this.instanceState(instanceName);
    this.assertNotFrozen(instance);
    const next = new Map(instance.snapshots[instance.snapshots.length - 1]);
    let writtenBytes = 0;
    for (const [key, value] of Object.entries(writes)) {
      if (key.length === 0) {
        throw new Error(
          `SimulatedKvLedgerCore(${this.ledgerId}): empty keys are not storable`,
        );
      }
      next.set(key, value);
      writtenBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    }
    return this.appendBlock(instance, "putBatch", {
      method: "put",
      writtenBytes,
      storageWrites: Object.keys(writes).length,
      applyTo: [instance],
      mutate: () => instance.snapshots.push(next),
    });
  }

  /** Freezes one KV namespace: marks it MIGRATED and refuses further writes. */
  public async freeze(instanceName: string): Promise<SimulatedTxRecord> {
    const instance = this.instanceState(instanceName);
    this.assertNotFrozen(instance);
    return this.appendBlock(instance, "freeze", {
      method: "freeze",
      writtenBytes: 0,
      storageWrites: 1,
      applyTo: [instance],
      mutate: () => {
        instance.frozen = true;
      },
    });
  }

  /** Burn-on-source status of one KV namespace. */
  public status(instanceName: string): KvNamespaceStatus {
    return this.instanceState(instanceName).frozen ? "MIGRATED" : "OPEN";
  }

  // ---- Migration escrow role ----------------------------------------------
  // Delegated to the core's InMemoryTargetLedger, which applies the rules of
  // escrow-rules.ts: the simulated ledger enforces exactly the discipline
  // the protocol core models, and holds no copy of it.

  /** arm: records that a member arms the tuple; the quorum of distinct members arms the escrow. */
  public async escrowArm(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<SimulatedTxRecord> {
    const escrow = this.deployedEscrow();
    return this.appendBlock(this.escrowAnchor(), "escrowArm", {
      method: "arm",
      writtenBytes:
        Buffer.byteLength(memberId) +
        Buffer.byteLength(cStar) +
        Buffer.byteLength(dStar),
      storageWrites: 3,
      applyTo: [],
      mutate: () => escrow.arm(memberId, cStar, dStar, leafCount, depth),
    });
  }

  /** stage: one transaction of the plan, verified by the escrow. */
  public async escrowStage(
    cStar: string,
    dStar: string,
    transaction: StagedPlanTransaction,
  ): Promise<SimulatedTxRecord> {
    const escrow = this.deployedEscrow();
    const writtenBytes =
      Buffer.byteLength(cStar) +
      Buffer.byteLength(dStar) +
      Buffer.byteLength(transaction.key) +
      Buffer.byteLength(transaction.value) +
      transaction.proof.reduce(
        (sum, sibling) => sum + Buffer.byteLength(sibling),
        0,
      );
    return this.appendBlock(this.escrowAnchor(), "escrowStage", {
      method: "stage",
      writtenBytes,
      storageWrites: 2,
      applyTo: [],
      mutate: () => escrow.stage(cStar, dStar, transaction),
    });
  }

  /** approve: one approval of the endorsed pair, by one member. */
  public async escrowApprove(
    memberId: string,
    cStar: string,
    dStar: string,
  ): Promise<SimulatedTxRecord> {
    const escrow = this.deployedEscrow();
    return this.appendBlock(this.escrowAnchor(), "escrowApprove", {
      method: "approve",
      writtenBytes:
        Buffer.byteLength(memberId) +
        Buffer.byteLength(cStar) +
        Buffer.byteLength(dStar),
      storageWrites: 1,
      applyTo: [],
      mutate: () => escrow.approve(memberId, cStar, dStar),
    });
  }

  /**
   * The single activation of the staged plan. The wire carries no argument:
   * the escrow takes nothing it cannot verify, and the cost of the commit
   * does not grow with the plan.
   */
  public async escrowCommit(): Promise<SimulatedTxRecord> {
    const escrow = this.deployedEscrow();
    return this.appendBlock(this.escrowAnchor(), "escrowCommit", {
      method: "commit",
      writtenBytes: 0,
      storageWrites: 3,
      applyTo: [],
      mutate: () => {
        const armed = escrow.escrowState();
        return escrow.commit({
          cStar: armed.cStar,
          dStar: armed.dStar,
          cStarEndorsements: [],
          dStarEndorsements: [],
          finalCheckpoint: "",
        });
      },
    });
  }

  // ---- Accounting ------------------------------------------------------------

  /** All recorded transactions, in order. */
  public transactions(): readonly SimulatedTxRecord[] {
    return [...this.txRecords];
  }

  /** Total transaction count. */
  public get txCount(): number {
    return this.txRecords.length;
  }

  /** Total persisted key+value bytes across all transactions. */
  public get writtenBytes(): number {
    return this.txRecords.reduce((sum, tx) => sum + tx.writtenBytes, 0);
  }

  // ---- Internals ----------------------------------------------------------------

  /**
   * The escrow deployed on this ledger. A ledger deployed without one
   * holds no escrow, and refuses every escrow call, as the chaincode does
   * before InitEscrow. The facades read their escrow views off it, so the
   * simulation answers exactly what the protocol core's escrow would.
   */
  public deployedEscrow(): InMemoryTargetLedger {
    if (this.escrowLedger === null) {
      throw new EscrowDisciplineError(
        "staging-before-armed",
        `SimulatedKvLedgerCore(${this.ledgerId}): no escrow is deployed on this ledger`,
      );
    }
    return this.escrowLedger;
  }

  /**
   * The migration detail the escrow deployed on this ledger stores the
   * plan's records at; null when the ledger holds no escrow.
   */
  public get migrationDetail(): MigrationDetail | null {
    return this.escrowLedger?.migrationDetail ?? null;
  }

  private instanceState(instanceName: string): InstanceState {
    const instance = this.instances.get(instanceName);
    if (instance === undefined) {
      throw new Error(
        `SimulatedKvLedgerCore(${this.ledgerId}): unknown KV instance ${instanceName}`,
      );
    }
    return instance;
  }

  private firstInstanceName(): string {
    const first = this.sortedInstanceNames()[0];
    if (first === undefined) {
      throw new Error(
        `SimulatedKvLedgerCore(${this.ledgerId}): no KV instances configured`,
      );
    }
    return first;
  }

  private sortedInstanceNames(): readonly string[] {
    return [...this.instances.keys()].sort();
  }

  private namespacedEntriesAt(height: number): Map<string, string> {
    const namespaced = new Map<string, string>();
    for (const name of this.sortedInstanceNames()) {
      for (const [key, value] of this.instanceEntriesAt(name, height)) {
        namespaced.set(namespacedKey(name, key), value);
      }
    }
    return namespaced;
  }

  private rootOfEntries(entries: ReadonlyMap<string, string>): string {
    return buildMerkleTree(
      [...entries.entries()].map(([key, value]) => ({ key, value })),
    ).root;
  }

  private assertNotFrozen(instance: InstanceState): void {
    if (instance.frozen) {
      throw new Error(
        `SimulatedKvLedgerCore(${this.ledgerId}): namespace ${instance.name} is MIGRATED and refuses further writes (burn-on-source)`,
      );
    }
  }

  /**
   * The escrow shares block heights with the KV namespaces: any instance's
   * snapshot chain length is the ledger height.
   */
  private escrowAnchor(): InstanceState {
    return this.instanceState(this.firstInstanceName());
  }

  private async appendBlock(
    anchor: InstanceState,
    label: string,
    spec: {
      method: string;
      writtenBytes: number;
      storageWrites: number;
      applyTo: readonly InstanceState[];
      /** Applies the transaction: synchronously, or through the escrow's promise. */
      mutate: (() => void) | (() => Promise<void>);
    },
  ): Promise<SimulatedTxRecord> {
    // Mutate first: a discipline violation (e.g. staging after commit) must
    // reject BEFORE any height advances, keeping failed transactions atomic.
    await spec.mutate();
    // Carry every non-mutated instance's state forward one height (the
    // escrow's own state is not snapshotted: always read at latest height).
    for (const instance of this.instances.values()) {
      if (!spec.applyTo.includes(instance)) {
        instance.snapshots.push(
          instance.snapshots[instance.snapshots.length - 1],
        );
      }
    }
    const height = anchor.snapshots.length - 1;
    const txId = nextTxId(this.txCounter, spec.method);
    this.txCounter += 1;
    const record: SimulatedTxRecord = {
      txId,
      height,
      contractId: label,
      method: spec.method,
      writtenBytes: spec.writtenBytes,
      storageWrites: spec.storageWrites,
    };
    this.txRecords.push(record);
    return record;
  }
}
