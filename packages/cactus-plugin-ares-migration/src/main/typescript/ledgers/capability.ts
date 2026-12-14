/*
 * A contract that implements IMigratable (or its IMigrationCapable alias) as
 * the source of a migration, whatever the ledger it runs on: on an EVM node
 * through JSON-RPC (JsonRpcCapability), or in the simulated Besu ledger (the
 * capability its SimulatedBesuLedger hands out).
 *
 * The contract freezes and unfreezes its write path around a migration, takes
 * a snapshot of its state (while open or frozen), which commits the root of
 * its entries and their number at the height of that transaction, and closes
 * its write path for good when it is decommissioned. Its state is read with
 * getAll, in the wire format of the KV store: the keys and the values of its
 * entries in the order of the sorted keys, and the root of the tree over
 * them.
 *
 * Two classes stand on that surface:
 *
 *  - CapabilityReader is the ILedgerReader of a member: it extracts the view
 *    of the scope at the cut-off height and proves every entry against the
 *    root of the tree over the entries of the source, which is the root the
 *    run takes for the root of the source state;
 *  - CapabilityAnchor is the ISourceLedgerAnchor of the run: it publishes
 *    that root for a height, freezes and unfreezes the contracts when asked,
 *    and decommissions them after target commit, proving each closure with a
 *    write that must be refused.
 *
 * A reader never signs state it cannot recommit, nor state that is not the
 * one the snapshot committed: for every contract, the tree of the protocol
 * core, over the entries the contract holds, must give the root the contract
 * published and the root of its snapshot. The two constructions are the same
 * (merkle.ts and AresKvTree.sol); the node suites check that they stay so.
 *
 * One contract can be the whole source: its keys are the keys of the scope,
 * and the root of the view is the root of its snapshot. A scope can span
 * several contracts as well: their keys are then qualified by the name of
 * the contract (a key that several domains admit is qualified in the scope),
 * and the root of the view is the root of the tree over the qualified
 * entries of all of them. The anchor derives that root at a height from
 * contracts whose snapshot there is the root of their own entries.
 */

import { AresConfig, validateApplicationScope } from "../protocol/ares-cfg";
import { MemberKeyPair } from "../cryptography/crypto";
import { signLedgerSnapshot } from "../views/bungee-view";
import {
  AresExtractionError,
  ILedgerReader,
  ISourceLedgerAnchor,
  SignedView,
  SourceDecommission,
  SourceNamespaceFreeze,
  ViewEntry,
  entryForPolicy,
  sourceDecommissionOf,
} from "../views/ledger-reader";
import { waitForCutOff } from "../views/confirmation-wait";
import {
  MerkleTree,
  buildMerkleTree,
  merkleRootOf,
} from "../cryptography/merkle";

/** What a contract holds at a height: its entries and the root of the tree over them. */
export interface CapabilityState {
  /** The keys of the entries, in the order of the sorted keys. */
  readonly keys: readonly string[];
  /** The values of the entries, index-aligned with the keys. */
  readonly values: readonly string[];
  /** The root of the tree over the entries, as the contract publishes it: 64 hexadecimal characters, without a 0x prefix. */
  readonly root: string;
  /** The entries by key. */
  readonly entries: ReadonlyMap<string, string>;
}

/** The snapshot a contract committed. */
export interface CapabilitySnapshot {
  /** Whether a snapshot was taken. */
  readonly taken: boolean;
  /** The root of the snapshot, 0x-prefixed; null when no snapshot was taken. */
  readonly root: string | null;
  readonly entryCount: number;
  /** The height of the transaction that took the snapshot; 0 when none was taken. */
  readonly height: number;
}

/** What a sent transaction returns: its hash, as the decommission record names it. */
export interface CapabilityReceipt {
  readonly transactionHash: string;
}

/** One source namespace after unfreezing. */
export interface SourceNamespaceUnfreeze {
  /** The namespace (contract instance) that was unfrozen. */
  readonly namespace: string;
  /** True when the source reports the namespace open (`!isFrozen() && !isDecommissioned()`). */
  readonly unfrozen: boolean;
  /** Transaction that unfroze the namespace; null when none was needed. */
  readonly unfreezeTxId: string | null;
}

/**
 * The surface of a contract that implements IMigratable (and its
 * IMigrationCapable alias), as the reader and the anchor use it: its state,
 * its reversible freeze/unfreeze, its snapshot, its permanent decommission,
 * and the write that proves a freeze or a closure.
 */
export interface IMigratableContract {
  readonly ledgerId: string;
  /** The contract as its ledger names it: an address on a node, an instance in a simulation. */
  readonly contractId: string;
  /** The number of the latest block of the ledger of the contract. */
  blockNumber(): Promise<bigint>;
  /** The state the contract holds at a height; at the latest block when no height is given. */
  state(height?: number): Promise<CapabilityState>;
  /** The snapshot the contract committed at a height; at the latest block when no height is given. */
  snapshotState(height?: number): Promise<CapabilitySnapshot>;
  /** Whether the contract is currently frozen, at a height or at the latest block. */
  isFrozen(height?: number): Promise<boolean>;
  /** Whether the contract is decommissioned, at a height or at the latest block. */
  isDecommissioned(height?: number): Promise<boolean>;
  /** Freezes the contract so application writes are paused. A call on a frozen contract changes nothing; refused once decommissioned. */
  freeze(): Promise<CapabilityReceipt>;
  /** Unfreezes a frozen contract so application writes resume. A call on an open contract changes nothing; refused once decommissioned. */
  unfreeze(): Promise<CapabilityReceipt>;
  /** Takes the snapshot (allowed while open or frozen). Refused once the contract is decommissioned. */
  snapshot(): Promise<CapabilityReceipt>;
  /** Decommissions the contract. A call on a decommissioned contract changes nothing. */
  decommission(): Promise<CapabilityReceipt>;
  /** Sends the write that a freeze or a closure must refuse. */
  probeWrite(): Promise<CapabilityReceipt>;
  /** Whether an error is the refusal of a write after decommission, and nothing else. */
  isRefusal(error: unknown): boolean;
  /** Whether an error is the refusal of a write while frozen, and nothing else. */
  isFrozenRefusal(error: unknown): boolean;
}

/** Primary alias matching the Solidity {@link IMigratable} interface name. */
export type IMigratable = IMigratableContract;

/** Compatibility alias for {@link IMigratableContract}. */
export type MigrationCapableContract = IMigratableContract;

/** A contract of a source of several, with the domain that qualifies its keys. */
export interface CapabilityDomain {
  /** The domain of the contract: the keys of the scope read `<domain>/<key>`. */
  readonly domain: string;
  readonly contract: IMigratableContract;
}

/** Alias of {@link CapabilityDomain} under the Migratable naming. */
export type MigratableDomain = CapabilityDomain;

/** The source of a scope: one contract, or several whose keys the domain qualifies. */
export type CapabilitySource =
  | { readonly contract: IMigratableContract }
  | { readonly contracts: readonly CapabilityDomain[] };

/** Alias of {@link CapabilitySource} under the Migratable naming. */
export type MigratableSource = CapabilitySource;

/** A contract of the source with the domain that qualifies its keys; none for a source of one contract. */
interface SourceContract {
  readonly domain: string | null;
  readonly contract: MigrationCapableContract;
}

/** The key of an entry of a contract in the scope: qualified by the domain, or the key of the contract alone. */
function keyOf(domain: string | null, key: string): string {
  return domain === null ? key : `${domain}/${key}`;
}

/** The contracts of a source, checked: named, distinct by domain, and on one ledger. */
function sourceContractsOf(
  source: CapabilitySource,
  who: string,
): readonly SourceContract[] {
  if ("contract" in source) {
    return [{ domain: null, contract: source.contract }];
  }
  const contracts = source.contracts;
  if (contracts.length === 0) {
    throw new Error(`${who}: a source of several contracts names none`);
  }
  const domains = new Set<string>();
  for (const { domain } of contracts) {
    if (domain.length === 0 || domain.includes("/") || domains.has(domain)) {
      throw new Error(
        `${who}: the domain "${domain}" is empty, contains a slash, or names two contracts`,
      );
    }
    domains.add(domain);
  }
  const ledgers = new Set(contracts.map((entry) => entry.contract.ledgerId));
  if (ledgers.size !== 1) {
    throw new Error(
      `${who}: the contracts of a source are on one ledger, not on ${[...ledgers].join(", ")}`,
    );
  }
  return contracts.map((entry) => ({
    domain: entry.domain,
    contract: entry.contract,
  }));
}

/** A snapshot that was taken: its root is set. */
type TakenSnapshot = CapabilitySnapshot & { readonly root: string };

/** The snapshot a contract holds at a height; null when it holds none there. */
async function snapshotTakenAt(
  contract: MigrationCapableContract,
  height: number,
): Promise<TakenSnapshot | null> {
  const { taken, root, ...rest } = await contract.snapshotState(height);
  return taken && root !== null ? { ...rest, taken, root } : null;
}

/** What a contract holds at a height, held against its snapshot: its entries, or the reason it is not the state the snapshot committed. */
type CommittedEntries =
  | {
      readonly ok: true;
      readonly entries: ReadonlyArray<{ key: string; value: string }>;
      /** The root of the tree over the entries of the contract, which the snapshot and the contract were held to. */
      readonly root: string;
    }
  | { readonly ok: false; readonly reason: string };

/** The entries a contract holds, qualified as the scope reads them. */
function entriesOf(
  domain: string | null,
  state: CapabilityState,
): Array<{ key: string; value: string }> {
  return state.keys.map((key, index) => ({
    key: keyOf(domain, key),
    value: state.values[index] as string,
  }));
}

/**
 * Checks that the snapshot of a contract is the state it holds: the root it
 * publishes is the root of the tree over its entries, and the root and the
 * count of the snapshot are those of that tree. Returns its entries,
 * qualified as the scope reads them.
 *
 * `root` is the root of the tree over the entries of the contract under the
 * keys it holds them at, for a caller that built that tree already; a caller
 * that has no tree gets the commitment alone, computed here without the
 * proof of any leaf.
 */
function committedEntriesOf(
  domain: string | null,
  contract: MigrationCapableContract,
  snapshot: TakenSnapshot,
  state: CapabilityState,
  height: number,
  root: string = merkleRootOf(entriesOf(null, state)),
): CommittedEntries {
  // A contract that publishes a root its entries do not give commits nothing.
  if (root !== state.root) {
    return {
      ok: false,
      reason: `the root the contract ${contract.contractId} publishes (${state.root}) is not the root of the tree over its entries (${root})`,
    };
  }
  // Nor state that is not the one the snapshot committed.
  if (
    snapshot.root !== `0x${root}` ||
    snapshot.entryCount !== state.entries.size
  ) {
    return {
      ok: false,
      reason: `the snapshot of the contract ${contract.contractId} (root ${snapshot.root}, ${snapshot.entryCount} entries) is not the state it holds at height ${height} (root 0x${root}, ${state.entries.size} entries)`,
    };
  }
  return { ok: true, entries: entriesOf(domain, state), root };
}

export type CapabilityReaderOptions = {
  readonly readerId: string;
  readonly keyPair: MemberKeyPair;
} & CapabilitySource;

/**
 * The reader of a member over a source of contracts that implement
 * IMigrationCapable.
 */
export class CapabilityReader implements ILedgerReader {
  readonly readerId: string;
  private readonly ledgerId: string;
  private readonly keyPair: MemberKeyPair;
  private readonly contracts: readonly SourceContract[];

  constructor(options: CapabilityReaderOptions) {
    this.readerId = options.readerId;
    this.keyPair = options.keyPair;
    this.contracts = sourceContractsOf(options, `reader ${options.readerId}`);
    this.ledgerId = this.sourceLedgerOf(this.contracts);
  }

  public get sourceLedgerId(): string {
    return this.ledgerId;
  }

  /**
   * Algorithm 2 (extractView): reads the entries each contract holds at the
   * cut-off height, checks that the snapshot of each is the state it holds
   * there, and signs the view of the scope, every entry proven against the
   * root of the tree over all of them. That root is the state root of the
   * header: the root the source committed.
   */
  public async extractView(
    cfg: AresConfig,
    deadline?: number,
  ): Promise<SignedView> {
    validateApplicationScope(cfg);
    const height = cfg.cutoffHeight;
    // The contracts belong to one ledger, but one binding's node may lag.
    // Observe their lowest tip under one deadline, without rounding bigint
    // block numbers or confusing the tip with the snapshot/receipt block.
    await waitForCutOff(
      cfg,
      async () => {
        const tips = await Promise.all(
          this.contracts.map(({ contract }) => contract.blockNumber()),
        );
        return tips.reduce((low, tip) => (tip < low ? tip : low));
      },
      deadline,
    );
    // An honest reader never signs state it cannot recommit, nor state that
    // is not the one the snapshot committed. One contract is the whole
    // source: the tree over its entries is built once, and that one tree is
    // held against the snapshot and proves every entry of the view.
    const alone =
      this.contracts.length === 1 && this.contracts[0].domain === null;
    const source: Array<{ key: string; value: string }> = [];
    let whole: MerkleTree | null = null;
    for (const { domain, contract } of this.contracts) {
      const snapshot = await snapshotTakenAt(contract, height);
      if (snapshot === null) {
        throw new AresExtractionError(
          `reader ${this.readerId}: the contract ${contract.contractId} committed no snapshot at height ${height}`,
        );
      }
      const state = await contract.state(height);
      const tree = alone ? buildMerkleTree(entriesOf(domain, state)) : null;
      const committed = committedEntriesOf(
        domain,
        contract,
        snapshot,
        state,
        height,
        tree?.root,
      );
      if (!committed.ok) {
        throw new AresExtractionError(
          `reader ${this.readerId}: ${committed.reason}; refusing to sign`,
        );
      }
      whole = tree;
      source.push(...committed.entries);
    }
    const tree = whole ?? buildMerkleTree(source);
    const byKey = new Map(source.map((entry) => [entry.key, entry.value]));
    const entries: ViewEntry[] = [];
    for (const key of cfg.scope) {
      const value = byKey.get(key);
      const proof = tree.proofs[key];
      // A key of the scope the source does not hold is not an entry of the
      // view: it has nothing to migrate.
      if (value === undefined || proof === undefined) {
        continue;
      }
      entries.push(entryForPolicy(cfg, key, value, proof));
    }
    return signLedgerSnapshot(
      cfg,
      this.readerId,
      this.sourceLedgerId,
      height,
      tree.root,
      entries,
      this.keyPair,
    );
  }

  private sourceLedgerOf(contracts: readonly SourceContract[]): string {
    const first = contracts[0];
    if (first === undefined) {
      throw new Error(`reader ${this.readerId}: the source names no contract`);
    }
    return first.contract.ledgerId;
  }
}

export type CapabilityAnchorOptions = CapabilitySource & {
  /** How the contract is named in the decommission record of the run: its identifier when omitted; for a source of several, the domain of each contract. */
  readonly name?: string;
};

/**
 * The anchor of a run over a source of contracts that implement
 * IMigrationCapable.
 */
export class CapabilityAnchor implements ISourceLedgerAnchor {
  readonly ledgerId: string;
  private readonly contracts: readonly SourceContract[];
  private readonly name: string | undefined;

  constructor(options: CapabilityAnchorOptions) {
    this.contracts = sourceContractsOf(options, "the anchor");
    this.name = options.name;
    const first = this.contracts[0];
    if (first === undefined) {
      throw new Error("the anchor: the source names no contract");
    }
    this.ledgerId = first.contract.ledgerId;
  }

  /**
   * The root the source committed at a height: the root of the tree over the
   * entries of every contract there, each held to its snapshot. None when a
   * contract holds no snapshot at that height, or when the height is yet to
   * come.
   */
  public async committedStateRootsAt(
    height: number,
  ): Promise<readonly string[]> {
    const first = this.contracts[0];
    if (
      first === undefined ||
      BigInt(height) > (await first.contract.blockNumber())
    ) {
      return [];
    }
    const source: Array<{ key: string; value: string }> = [];
    const roots: string[] = [];
    for (const { domain, contract } of this.contracts) {
      const snapshot = await snapshotTakenAt(contract, height);
      if (snapshot === null) {
        return [];
      }
      const committed = committedEntriesOf(
        domain,
        contract,
        snapshot,
        await contract.state(height),
        height,
      );
      // A contract whose snapshot is not the state it holds commits nothing
      // the run can stand on.
      if (!committed.ok) {
        throw new Error(`the anchor: ${committed.reason}`);
      }
      source.push(...committed.entries);
      roots.push(committed.root);
    }
    // One contract is the whole source: the root it was held to its
    // snapshot with is the root of the source, and no tree is built again.
    return [
      roots.length === 1 && first.domain === null
        ? (roots[0] as string)
        : merkleRootOf(source),
    ];
  }

  /**
   * Freezes every contract in the source so application writes are paused,
   * and proves each freeze with a probe write that must be refused with
   * WriteWhileFrozen. A contract that is already frozen is left alone, so a
   * repeated call is harmless.
   */
  public async freeze(): Promise<SourceDecommission> {
    const namespaces: SourceNamespaceFreeze[] = [];
    for (const { domain, contract } of this.contracts) {
      namespaces.push(
        await this.freezeContract(
          domain ?? this.name ?? contract.contractId,
          contract,
        ),
      );
    }
    return sourceDecommissionOf(this.ledgerId, namespaces);
  }

  /**
   * Unfreezes every frozen contract in the source so application writes
   * resume. A contract that is already open is left alone; rejects if a
   * contract was already decommissioned.
   */
  public async unfreeze(): Promise<readonly SourceNamespaceUnfreeze[]> {
    const results: SourceNamespaceUnfreeze[] = [];
    for (const { domain, contract } of this.contracts) {
      const namespace = domain ?? this.name ?? contract.contractId;
      let unfreezeTxId: string | null = null;
      if (await contract.isFrozen()) {
        unfreezeTxId = (await contract.unfreeze()).transactionHash;
      }
      const frozen = await contract.isFrozen();
      const decommissioned = await contract.isDecommissioned();
      results.push({
        namespace,
        unfrozen: !frozen && !decommissioned,
        unfreezeTxId,
      });
    }
    return results;
  }

  /**
   * Decommissions every contract and proves each closure: the probe write
   * must be refused, with the error of the closure. A contract that is
   * decommissioned already is left alone, so a repeated call is harmless.
   * Rejects when a call cannot be sent.
   */
  public async decommission(): Promise<SourceDecommission> {
    const namespaces: SourceNamespaceFreeze[] = [];
    for (const { domain, contract } of this.contracts) {
      namespaces.push(
        await this.close(domain ?? this.name ?? contract.contractId, contract),
      );
    }
    return sourceDecommissionOf(this.ledgerId, namespaces);
  }

  /** Freezes one contract unless it is already frozen, and proves the freeze. */
  private async freezeContract(
    namespace: string,
    contract: IMigratableContract,
  ): Promise<SourceNamespaceFreeze> {
    let freezeTxId: string | null = null;
    if (!(await contract.isFrozen())) {
      freezeTxId = (await contract.freeze()).transactionHash;
    }
    let furtherWriteRefused = false;
    try {
      await contract.probeWrite();
    } catch (error) {
      furtherWriteRefused = contract.isFrozenRefusal(error);
    }
    return {
      namespace,
      frozen: await contract.isFrozen(),
      freezeTxId,
      furtherWriteRefused,
    };
  }

  /** Decommissions one contract unless it is already, and proves the closure. */
  private async close(
    namespace: string,
    contract: IMigratableContract,
  ): Promise<SourceNamespaceFreeze> {
    let freezeTxId: string | null = null;
    if (!(await contract.isDecommissioned())) {
      freezeTxId = (await contract.decommission()).transactionHash;
    }
    let furtherWriteRefused = false;
    try {
      await contract.probeWrite();
    } catch (error) {
      furtherWriteRefused = contract.isRefusal(error);
    }
    return {
      namespace,
      frozen: await contract.isDecommissioned(),
      freezeTxId,
      furtherWriteRefused,
    };
  }
}

export {
  CapabilityReader as MigratableReader,
  CapabilityAnchor as MigratableAnchor,
};
export type {
  CapabilityReaderOptions as MigratableReaderOptions,
  CapabilityAnchorOptions as MigratableAnchorOptions,
};
