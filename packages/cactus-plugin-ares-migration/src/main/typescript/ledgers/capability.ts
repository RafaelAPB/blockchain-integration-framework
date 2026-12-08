/*
 * A contract that implements IMigrationCapable as the source of a migration,
 * whatever the ledger it runs on: on an EVM node through JSON-RPC
 * (JsonRpcCapability), or in the simulated Besu ledger (the capability its
 * SimulatedBesuLedger hands out).
 *
 * The contract takes a snapshot of its state, which commits the root of its
 * entries and their number at the height of that transaction; the contract
 * closes its write path when it is decommissioned. Its state is read with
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
 *    that root for a height, and it decommissions the contracts, proving
 *    each closure with a write that must be refused.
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

import { AresConfig } from "../ares-cfg";
import { MemberKeyPair, signDigestHex } from "../crypto";
import {
  AresExtractionError,
  ILedgerReader,
  ISourceLedgerAnchor,
  SignedView,
  SourceDecommission,
  SourceNamespaceFreeze,
  ViewEntry,
  ViewHeader,
  assertCutOffConfirmed,
  sourceDecommissionOf,
  viewHeaderDigest,
} from "../ledger-reader";
import { MerkleTree, buildMerkleTree, merkleRootOf } from "../merkle";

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

/**
 * The surface of a contract that implements IMigrationCapable, as the reader
 * and the anchor use it: its state, its snapshot, its decommission, and the
 * write that proves the closure.
 */
export interface MigrationCapableContract {
  readonly ledgerId: string;
  /** The contract as its ledger names it: an address on a node, an instance in a simulation. */
  readonly contractId: string;
  /** The number of the latest block of the ledger of the contract. */
  blockNumber(): Promise<bigint>;
  /** The state the contract holds at a height; at the latest block when no height is given. */
  state(height?: number): Promise<CapabilityState>;
  /** The snapshot the contract committed at a height; at the latest block when no height is given. */
  snapshotState(height?: number): Promise<CapabilitySnapshot>;
  /** Whether the contract is decommissioned, at a height or at the latest block. */
  isDecommissioned(height?: number): Promise<boolean>;
  /** Takes the snapshot. Refused once the contract is decommissioned. */
  snapshot(): Promise<CapabilityReceipt>;
  /** Decommissions the contract. A call on a decommissioned contract changes nothing. */
  decommission(): Promise<CapabilityReceipt>;
  /** Sends the write that the closure must refuse. */
  probeWrite(): Promise<CapabilityReceipt>;
  /** Whether an error is that refusal, and nothing else. */
  isRefusal(error: unknown): boolean;
}

/** A contract of a source of several, with the domain that qualifies its keys. */
export interface CapabilityDomain {
  /** The domain of the contract: the keys of the scope read `<domain>/<key>`. */
  readonly domain: string;
  readonly contract: MigrationCapableContract;
}

/** The source of a scope: one contract, or several whose keys the domain qualifies. */
export type CapabilitySource =
  | { readonly contract: MigrationCapableContract }
  | { readonly contracts: readonly CapabilityDomain[] };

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
    if (domain.length === 0 || domains.has(domain)) {
      throw new Error(
        `${who}: the domain "${domain}" is empty, or names two contracts`,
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

/**
 * Whether a view holds exactly the entries of the source: every key of the
 * source is in it, and no key twice. Its tree is then the tree of the
 * source, whose root the header needs.
 */
function holdsEveryEntry(
  entries: ReadonlyArray<{ readonly key: string }>,
  source: ReadonlyArray<{ readonly key: string }>,
): boolean {
  return (
    entries.length === source.length &&
    new Set(entries.map((entry) => entry.key)).size === entries.length
  );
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
  public async extractView(cfg: AresConfig): Promise<SignedView> {
    const height = cfg.cutoffHeight;
    // No view of a height the source has not confirmed deep enough.
    for (const { contract } of this.contracts) {
      assertCutOffConfirmed(cfg, Number(await contract.blockNumber()));
    }
    // An honest reader never signs state it cannot recommit, nor state that
    // is not the one the snapshot committed. One contract is the whole
    // source: the tree over its entries is built once, and that one tree is
    // held against the snapshot and proves every entry of the view.
    const alone = this.contracts.length === 1;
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
      entries.push({ key, value, proof });
    }
    const header: ViewHeader = {
      readerId: this.readerId,
      height,
      stateRoot: tree.root,
      // A scope that holds every key of the source has for its view the
      // tree of the source; a narrower one has its own tree, of its
      // entries alone.
      viewRoot: holdsEveryEntry(entries, source)
        ? tree.root
        : merkleRootOf(
            entries.map((entry) => ({ key: entry.key, value: entry.value })),
          ),
    };
    return {
      header,
      signature: signDigestHex(
        viewHeaderDigest(header),
        this.keyPair.privateKey,
      ),
      entries,
    };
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
    return [roots.length === 1 ? (roots[0] as string) : merkleRootOf(source)];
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

  /** Decommissions one contract unless it is already, and proves the closure. */
  private async close(
    namespace: string,
    contract: MigrationCapableContract,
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
