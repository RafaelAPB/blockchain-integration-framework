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
 * Every instance holds, at each height, what a contract that implements
 * IMigrationCapable holds there: the last snapshot it took (the root of its
 * entries, their number, and the height of the transaction), and whether it
 * was closed, at which height (the freeze and the decommission of the
 * contracts: both refuse further writes).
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

import { merkleRootOf } from "../../cryptography/merkle";
import { MigrationGranularity } from "../../protocol/ares-cfg";
import {
  EscrowEntry,
  StagedPlanBatch,
  stagedInDeliveryOrder,
} from "../../migration/escrow-rules";
import {
  EscrowDeployment,
  EscrowDisciplineError,
  InMemoryTargetLedger,
  TargetControllers,
  StagedCall,
} from "../../migration/target-ledger";

/** Lifecycle of one KV namespace: open, frozen during migration, or burned post-migration. */
export type KvNamespaceStatus = "OPEN" | "FROZEN" | "MIGRATED";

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

/**
 * The refusal of a simulated contract: its transaction reverts, and nothing
 * of it is applied. `reason` names the refusal, as the violations of the
 * escrow are named; the contract on a node reverts with its own error
 * (NamespaceMigrated(), WriteAfterDecommission(), NotTheIssuer(), ...).
 */
export class SimulatedRevert extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "SimulatedRevert";
  }
}

/** A snapshot, as a contract that implements IMigrationCapable records it. */
export interface SimulatedSnapshot {
  /** The root of the tree over the entries at the height of the snapshot; 64 hexadecimal characters, without a 0x prefix. */
  readonly root: string;
  /** The number of the entries the snapshot committed. */
  readonly entryCount: number;
  /** The height of the transaction that took the snapshot. */
  readonly height: number;
}

/** What one instance holds at a height. */
interface InstanceSnapshot {
  /** The entries of the instance at that height. */
  readonly entries: Map<string, string>;
  /** Whether the instance is currently frozen (paused for migration, reversible via unfreeze). */
  readonly frozen: boolean;
  /** The height at which the current freeze was taken; null while open or closed. */
  readonly frozenAt: number | null;
  /** Whether the instance was closed by that height (decommissioned / Fabric burned): it refuses further writes for good. */
  readonly closed: boolean;
  /** The height at which the instance was closed; null while it is open. */
  readonly closedAt: number | null;
  /** The last snapshot the instance committed by that height; null when it took none. */
  readonly snapshot: SimulatedSnapshot | null;
}

/** One change of the entries of an instance, applied as one transaction. */
export interface SimulatedEntryChange {
  /** The name of the entry point in the records of the ledger. */
  readonly method: string;
  /** The entries written: a key and its value. */
  readonly set: Readonly<Record<string, string>>;
  /** The keys removed. */
  readonly delete: readonly string[];
  /** The bytes of key and value the transaction persists. */
  readonly writtenBytes: number;
  /** The storage slots the transaction writes (gas model input). */
  readonly storageWrites: number;
}

interface InstanceState {
  readonly name: string;
  /** What the instance holds at each block height; index == height. */
  readonly snapshots: InstanceSnapshot[];
}

export interface SimulatedKvLedgerCoreOptions {
  readonly ledgerId: string;
  /** Names of the deployed instances: the KV namespaces, and the holders of the tokens. */
  readonly kvInstanceNames: readonly string[];
  /**
   * The escrow deployed on the ledger: its committee, its quorum and the
   * migration granularity it stores the plan's records at. A ledger deployed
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

/** The state of an instance before its first transaction: empty and open. */
function openSnapshot(): InstanceSnapshot {
  return {
    entries: new Map<string, string>(),
    frozen: false,
    frozenAt: null,
    closed: false,
    closedAt: null,
    snapshot: null,
  };
}

export class SimulatedKvLedgerCore {
  public readonly ledgerId: string;
  private readonly instances = new Map<string, InstanceState>();
  private escrowLedger: InMemoryTargetLedger | null = null;
  private readonly deployment?: EscrowDeployment;
  private readonly txRecords: SimulatedTxRecord[] = [];
  private txCounter = 0;
  /** The entries the escrow enumerates, with the height they were read at: one sort a height. */
  private deliveryOrder: {
    readonly height: number;
    readonly entries: readonly EscrowEntry[];
  } | null = null;

  constructor(options: SimulatedKvLedgerCoreOptions) {
    this.ledgerId = options.ledgerId;
    for (const name of options.kvInstanceNames) {
      this.instances.set(name, {
        name,
        snapshots: [openSnapshot()],
      });
    }
    this.deployment = options.escrow;
    if (this.deployment && !this.deployment.deferDeployment)
      this.deployMigrator();
  }

  public deployMigrator(): void {
    if (this.escrowLedger) return; // Attach; never reset an existing instance.
    const deployment = this.deployment;
    if (!deployment)
      throw new Error("No simulated migrator deployment reserved");
    const controllers = new TargetControllers(deployment.controllerKeys);
    this.escrowLedger = new InMemoryTargetLedger({
      ledgerId: this.ledgerId,
      migratorAddress: deployment.migratorAddress,
      committee: deployment.committee.map((id) => controllers.key(id)),
      quorum: deployment.quorum,
      migrationGranularity: deployment.migrationGranularity,
    });
  }

  // ---- Heights and commitments ------------------------------------------

  /** Current (latest) simulated block height. */
  public get currentHeight(): number {
    return this.firstInstance().snapshots.length - 1;
  }

  /** Entries of one instance at `height`. */
  public instanceEntriesAt(
    instanceName: string,
    height: number,
  ): ReadonlyMap<string, string> {
    return this.snapshotAt(instanceName, height).entries;
  }

  /**
   * The last snapshot one instance committed by `height`; null when it took
   * none by then.
   */
  public instanceSnapshotAt(
    instanceName: string,
    height: number,
  ): SimulatedSnapshot | null {
    return this.snapshotAt(instanceName, height).snapshot;
  }

  /** Whether one instance is currently frozen (paused for migration) at `height`. */
  public instanceFrozenAt(instanceName: string, height: number): boolean {
    return this.snapshotAt(instanceName, height).frozen;
  }

  /**
   * The height at which one instance was frozen, as known at `height`; null
   * while open or once unfrozen / closed.
   */
  public instanceFreezeAt(instanceName: string, height: number): number | null {
    return this.snapshotAt(instanceName, height).frozenAt;
  }

  /** Whether one instance was closed (decommissioned / Fabric burned) by `height`. */
  public instanceClosedAt(instanceName: string, height: number): boolean {
    return this.snapshotAt(instanceName, height).closed;
  }

  /**
   * The height at which one instance was closed, as known at `height`; null
   * while it is open.
   */
  public instanceClosureAt(
    instanceName: string,
    height: number,
  ): number | null {
    return this.snapshotAt(instanceName, height).closedAt;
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
   * instance's own contract-maintained root. View acceptance (I3)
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
    let writtenBytes = 0;
    for (const [key, value] of Object.entries(writes)) {
      writtenBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    }
    return this.write(instanceName, "putBatch", "put", {
      set: writes,
      delete: [],
      writtenBytes,
      storageWrites: Object.keys(writes).length,
    });
  }

  /**
   * Applies one change to the entries of one instance as one transaction and
   * appends a block: the writes and the removals of a token's transfer, in
   * the place of the put of the KV store. Refused once the instance is
   * closed (burn-on-source).
   */
  public async writeEntries(
    instanceName: string,
    change: SimulatedEntryChange,
  ): Promise<SimulatedTxRecord> {
    return this.write(instanceName, change.method, change.method, change);
  }

  /** Burn-on-source for Fabric ares-kv: marks one KV namespace MIGRATED and refuses further writes. */
  public async freeze(instanceName: string): Promise<SimulatedTxRecord> {
    const instance = this.instanceState(instanceName);
    this.assertNotClosed(instance);
    return this.closeWith(instance, "freeze");
  }

  /**
   * IMigratable.freeze: pauses application writes on one instance while
   * keeping snapshot and decommission available. A call on a frozen instance
   * changes nothing; refused once closed.
   */
  public async freezeInstance(
    instanceName: string,
  ): Promise<SimulatedTxRecord> {
    const instance = this.instanceState(instanceName);
    this.assertNotDecommissioned(instance);
    const latest = this.latest(instance);
    if (latest.frozen) {
      return this.appendBlock(instance, "freeze", {
        method: "freeze",
        writtenBytes: 0,
        storageWrites: 0,
        applyTo: [],
        mutate: () => undefined,
      });
    }
    const height = this.nextHeight();
    return this.appendBlock(instance, "freeze", {
      method: "freeze",
      writtenBytes: 0,
      storageWrites: 2,
      applyTo: [instance],
      mutate: () =>
        this.push(instance, {
          ...latest,
          frozen: true,
          frozenAt: height,
        }),
    });
  }

  /**
   * IMigratable.unfreeze: resumes application writes on a frozen instance.
   * A call on an open instance changes nothing; refused once closed.
   */
  public async unfreezeInstance(
    instanceName: string,
  ): Promise<SimulatedTxRecord> {
    const instance = this.instanceState(instanceName);
    this.assertNotDecommissioned(instance);
    const latest = this.latest(instance);
    if (!latest.frozen) {
      return this.appendBlock(instance, "unfreeze", {
        method: "unfreeze",
        writtenBytes: 0,
        storageWrites: 0,
        applyTo: [],
        mutate: () => undefined,
      });
    }
    return this.appendBlock(instance, "unfreeze", {
      method: "unfreeze",
      writtenBytes: 0,
      storageWrites: 1,
      applyTo: [instance],
      mutate: () =>
        this.push(instance, {
          ...latest,
          frozen: false,
          frozenAt: null,
        }),
    });
  }

  /**
   * decommission: closes the instance for good, at the height of this
   * transaction. A call on a closed instance changes nothing, as the
   * contract's.
   */
  public async close(instanceName: string): Promise<SimulatedTxRecord> {
    const instance = this.instanceState(instanceName);
    if (this.latest(instance).closed) {
      // The transaction exists, and writes nothing.
      return this.appendBlock(instance, "decommission", {
        method: "decommission",
        writtenBytes: 0,
        storageWrites: 0,
        applyTo: [],
        mutate: () => undefined,
      });
    }
    return this.closeWith(instance, "decommission");
  }

  /**
   * snapshot: the instance commits the root of its entries and their number
   * at the height of this transaction (while open or frozen). Refused once
   * it is closed.
   */
  public async recordSnapshot(
    instanceName: string,
  ): Promise<SimulatedTxRecord> {
    const instance = this.instanceState(instanceName);
    this.assertNotDecommissioned(instance);
    const latest = this.latest(instance);
    const height = this.nextHeight();
    const snapshot: SimulatedSnapshot = {
      root: this.rootOfEntries(latest.entries),
      entryCount: latest.entries.size,
      height,
    };
    return this.appendBlock(instance, "snapshot", {
      method: "snapshot",
      writtenBytes: 0,
      storageWrites: 3,
      applyTo: [instance],
      mutate: () => this.push(instance, { ...latest, snapshot }),
    });
  }

  /**
   * Records one transaction that writes no entry of any instance, and
   * appends a block: the approval of an allowance, which is not an entry of
   * a namespace.
   */
  public async recordTransaction(
    label: string,
    method: string,
    writtenBytes: number,
    storageWrites: number,
  ): Promise<SimulatedTxRecord> {
    return this.appendBlock(this.firstInstance(), label, {
      method,
      writtenBytes,
      storageWrites,
      applyTo: [],
      mutate: () => undefined,
    });
  }

  /** Lifecycle status of one KV namespace at `height` (latest when omitted). */
  public status(
    instanceName: string,
    height = this.currentHeight,
  ): KvNamespaceStatus {
    const snap = this.snapshotAt(instanceName, height);
    if (snap.closed) {
      return "MIGRATED";
    }
    return snap.frozen ? "FROZEN" : "OPEN";
  }

  // ---- Migration escrow role ----------------------------------------------
  // Delegated to the core's InMemoryTargetLedger, which applies the rules of
  // escrow-rules.ts: the simulated ledger enforces exactly the discipline
  // the protocol core models, and holds no copy of it.

  /** prepare: records that a member prepares the tuple; the quorum of distinct members prepares the escrow. */
  public async escrowPrepare(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<SimulatedTxRecord> {
    const escrow = this.deployedEscrow();
    return this.appendBlock(this.escrowAnchor(), "escrowPrepare", {
      method: "prepare",
      writtenBytes:
        Buffer.byteLength(memberId) +
        Buffer.byteLength(cStar) +
        Buffer.byteLength(dStar),
      storageWrites: 3,
      applyTo: [],
      mutate: () => escrow.prepare(memberId, cStar, dStar, leafCount, depth),
    });
  }

  /** stage: one transaction of the plan, verified by the escrow. */
  public async escrowStage(
    cStar: string,
    dStar: string,
    transaction: StagedCall,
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

  /**
   * stageBatch: one block of the plan with one proof, verified by the escrow
   * (digest and packed digest). Its cost is one proof for many entries; at
   * digest the block carries the body of each of them.
   */
  public async escrowStageBatch(
    cStar: string,
    dStar: string,
    batch: StagedPlanBatch,
  ): Promise<SimulatedTxRecord> {
    const escrow = this.deployedEscrow();
    const writtenBytes =
      Buffer.byteLength(cStar) +
      Buffer.byteLength(dStar) +
      batch.entries.reduce((sum, entry) => sum + Buffer.byteLength(entry), 0) +
      batch.proof.reduce((sum, sibling) => sum + Buffer.byteLength(sibling), 0);
    return this.appendBlock(this.escrowAnchor(), "escrowStageBatch", {
      method: "stageBatch",
      writtenBytes,
      // At packed digest the block sets the bits of one word and moves the
      // staged count; at digest it writes one entry per leaf.
      storageWrites: batch.entries.length === 0 ? 2 : 2 * batch.blockSize,
      applyTo: [],
      mutate: () => escrow.stageBatch(cStar, dStar, batch),
    });
  }

  /**
   * claim: at packed digest and after the commit, one entry with the proof
   * of its leaf, which the escrow verifies and writes as final.
   */
  public async escrowClaim(
    cStar: string,
    dStar: string,
    transaction: StagedCall,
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
    return this.appendBlock(this.escrowAnchor(), "escrowClaim", {
      method: "claim",
      writtenBytes,
      storageWrites: 2,
      applyTo: [],
      mutate: () => escrow.claim(cStar, dStar, transaction),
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
        const prepared = escrow.escrowState();
        return escrow.commit({
          cStar: prepared.cStar,
          dStar: prepared.dStar,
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
        "staging-before-prepared",
        `SimulatedKvLedgerCore(${this.ledgerId}): no escrow is deployed on this ledger`,
      );
    }
    return this.escrowLedger;
  }

  /**
   * The migration granularity the escrow deployed on this ledger stores the
   * plan's records at; null when the ledger holds no escrow.
   */
  public get migrationGranularity(): MigrationGranularity | null {
    return this.escrowLedger?.recordedGranularity ?? null;
  }

  /**
   * The entries the escrow holds in the order it enumerates them, by leaf
   * index: what its views read when they name one entry at a time (the key
   * at a position, and the count of the final entries). The order is sorted
   * once per height, not once per read: every transaction of the escrow
   * appends a block, so at one height the escrow holds one state, and a
   * query changes nothing. The entries are the escrow's own objects: they
   * are read, never kept past a transaction.
   */
  public escrowEntriesInDeliveryOrder(): readonly EscrowEntry[] {
    const height = this.currentHeight;
    if (this.deliveryOrder?.height !== height) {
      this.deliveryOrder = {
        height,
        entries: stagedInDeliveryOrder(this.deployedEscrow().escrowState()),
      };
    }
    return this.deliveryOrder.entries;
  }

  /** Applies one change to the entries of one instance as one transaction; the block it appends carries `method`. */
  private async write(
    instanceName: string,
    label: string,
    method: string,
    change: Pick<
      SimulatedEntryChange,
      "set" | "delete" | "writtenBytes" | "storageWrites"
    >,
  ): Promise<SimulatedTxRecord> {
    const instance = this.instanceState(instanceName);
    this.assertNotClosed(instance);
    this.assertNotFrozen(instance);
    const next = new Map(this.latest(instance).entries);
    for (const [key, value] of Object.entries(change.set)) {
      if (key.length === 0) {
        throw new Error(
          `SimulatedKvLedgerCore(${this.ledgerId}): empty keys are not storable`,
        );
      }
      next.set(key, value);
    }
    for (const key of change.delete) {
      next.delete(key);
    }
    return this.appendBlock(instance, label, {
      method,
      writtenBytes: change.writtenBytes,
      storageWrites: change.storageWrites,
      applyTo: [instance],
      mutate: () =>
        this.push(instance, { ...this.latest(instance), entries: next }),
    });
  }

  /** Closes one instance at the height of the transaction that closes it. */
  private async closeWith(
    instance: InstanceState,
    method: "freeze" | "decommission",
  ): Promise<SimulatedTxRecord> {
    const height = this.nextHeight();
    return this.appendBlock(instance, method, {
      method,
      writtenBytes: 0,
      storageWrites: method === "freeze" ? 1 : 2,
      applyTo: [instance],
      mutate: () =>
        this.push(instance, {
          ...this.latest(instance),
          frozen: false,
          frozenAt: null,
          closed: true,
          closedAt: height,
        }),
    });
  }

  private snapshotAt(instanceName: string, height: number): InstanceSnapshot {
    const instance = this.instanceState(instanceName);
    const snapshot = instance.snapshots[height];
    if (snapshot === undefined) {
      throw new Error(
        `SimulatedKvLedgerCore(${this.ledgerId}): instance ${instance.name} has no height ${height} (current ${this.currentHeight})`,
      );
    }
    return snapshot;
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

  /** What an instance holds at its latest height. */
  private latest(instance: InstanceState): InstanceSnapshot {
    return instance.snapshots[
      instance.snapshots.length - 1
    ] as InstanceSnapshot;
  }

  /** Appends what an instance holds at the next height. */
  private push(instance: InstanceState, snapshot: InstanceSnapshot): void {
    instance.snapshots.push(snapshot);
  }

  /** The height the next transaction appends. */
  private nextHeight(): number {
    return this.currentHeight + 1;
  }

  private firstInstance(): InstanceState {
    const first = this.sortedInstanceNames()[0];
    if (first === undefined) {
      throw new Error(
        `SimulatedKvLedgerCore(${this.ledgerId}): no KV instances configured`,
      );
    }
    return this.instanceState(first);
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
    // The commitment alone: no caller of this core reads a proof of the
    // tree, so its leaves are not proven one by one.
    return merkleRootOf(
      [...entries.entries()].map(([key, value]) => ({ key, value })),
    );
  }

  private assertNotClosed(instance: InstanceState): void {
    if (this.latest(instance).closed) {
      throw new SimulatedRevert(
        "namespace-migrated",
        `SimulatedKvLedgerCore(${this.ledgerId}): namespace ${instance.name} is MIGRATED and refuses further writes (burn-on-source)`,
      );
    }
  }

  private assertNotDecommissioned(instance: InstanceState): void {
    if (this.latest(instance).closed) {
      throw new SimulatedRevert(
        "write-after-decommission",
        `SimulatedKvLedgerCore(${this.ledgerId}): instance ${instance.name} is decommissioned`,
      );
    }
  }

  private assertNotFrozen(instance: InstanceState): void {
    if (this.latest(instance).frozen) {
      throw new SimulatedRevert(
        "write-while-frozen",
        `SimulatedKvLedgerCore(${this.ledgerId}): instance ${instance.name} is FROZEN and refuses writes`,
      );
    }
  }

  /**
   * The escrow shares block heights with the KV namespaces: any instance's
   * snapshot chain length is the ledger height.
   */
  private escrowAnchor(): InstanceState {
    return this.firstInstance();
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
        this.push(instance, this.latest(instance));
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
