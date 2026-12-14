/*
 * In-memory mock of the source ledger: a key/value state with heights,
 * Merkle state roots, and (mock) private-data collections.
 *
 * This is the mock seam standing in for a real source blockchain (e.g.
 * Fabric or Ethereum): it implements the ISourceLedgerAnchor port and
 * produces readers that sign views exactly as Algorithm 2 (extractView)
 * prescribes. Decommissioning (burn-on-source) freezes the whole ledger:
 * from then on it refuses further blocks. No network, no docker, no
 * persistence.
 */

import {
  ISourceLedgerAnchor,
  ILedgerReader,
  SignedView,
  SourceDecommission,
  SourceNamespaceFreeze,
  ViewEntry,
  entryForPolicy,
  sourceDecommissionOf,
} from "../views/ledger-reader";
import { signLedgerSnapshot } from "../views/bungee-view";
import {
  MerkleProof,
  MerkleTree,
  buildMerkleTree,
} from "../cryptography/merkle";
import {
  AresConfig,
  digestConfig,
  endorsedNotaryKey,
  proofFormatOf,
  validateApplicationScope,
} from "../protocol/ares-cfg";
import {
  MemberKeyPair,
  notarizationDigest,
  signDigestHex,
} from "../cryptography/crypto";
import { AresExtractionError, EntryNotarization } from "../views/ledger-reader";
import { waitForCutOff } from "../views/confirmation-wait";

/**
 * A state of one visibility tree at one height. Every state the ledger
 * hands out has no prototype: a key named like a member of Object.prototype
 * ("constructor", "__proto__", ...) is an entry like any other, and a key
 * the state does not hold reads as undefined.
 */
type StateMap = Readonly<Record<string, string>>;

/** The collections of a height, by name; without a prototype, like a state. */
type Collections = Readonly<Record<string, StateMap>>;

/**
 * A state without a prototype holding the entries of `writes` over those
 * of `previous`.
 */
function stateFrom(
  previous: StateMap | undefined,
  writes: Readonly<Record<string, string>>,
): Record<string, string> {
  const state: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(previous ?? {})) {
    state[key] = value;
  }
  for (const [key, value] of Object.entries(writes)) {
    state[key] = value;
  }
  return state;
}

/** Which visibility tree a reader reads from: public state or a collection. */
export type ReaderVisibility =
  | { readonly kind: "public" }
  | { readonly kind: "collection"; readonly name: string };

interface HeightSnapshot {
  readonly publicState: StateMap;
  readonly collections: Collections;
}

export interface InMemoryLedgerOptions {
  readonly ledgerId: string;
}

interface ReaderOptions {
  readonly readerId: string;
  readonly keyPair: MemberKeyPair;
  readonly visibility: ReaderVisibility;
  /**
   * The key pair the reader notarizes with: a reader that holds it signs
   * every entry of the views it extracts under the proof format
   * "notarization". The one who notarizes is no party apart from the
   * members: it is the reader of the node of the member that holds the
   * migrator role, with a key pair of its own, and that member is trusted
   * for what its reader read. The harness of the tests gives the same key
   * pair to every reader, as one process reading for the whole committee.
   */
  readonly notary?: MemberKeyPair;
}

/**
 * Deterministic mock source ledger. Heights grow from 0 (genesis); every
 * appendBlock produces the next height. State roots are Merkle roots over
 * the sorted key/value state.
 */
export class InMemoryLedger implements ISourceLedgerAnchor {
  public readonly ledgerId: string;
  private readonly snapshots: HeightSnapshot[] = [];
  private readonly treeCache = new Map<string, MerkleTree>();
  private frozen = false;

  constructor(options: InMemoryLedgerOptions) {
    this.ledgerId = options.ledgerId;
    this.snapshots.push({
      publicState: stateFrom(undefined, {}),
      collections: Object.create(null),
    });
  }

  /** Current (latest) height of the mock ledger. */
  public get currentHeight(): number {
    return this.snapshots.length - 1;
  }

  /** True once the ledger was decommissioned (burn-on-source). */
  public get isFrozen(): boolean {
    return this.frozen;
  }

  /**
   * Appends one block of writes and returns the new height. Collection
   * writes use a separate key namespace per collection name, modelling
   * Fabric-style private data collections. Refused once the ledger is
   * decommissioned.
   */
  public appendBlock(
    writes: Readonly<Record<string, string>>,
    collectionWrites?: Readonly<Record<string, StateMap>>,
  ): number {
    if (this.frozen) {
      throw new Error(
        `InMemoryLedger(${this.ledgerId}) is MIGRATED and refuses further blocks (burn-on-source)`,
      );
    }
    const previous = this.snapshots[this.snapshots.length - 1];
    const publicState = stateFrom(previous.publicState, writes);
    const collections: Record<string, StateMap> = Object.create(null);
    for (const [name, state] of Object.entries(previous.collections)) {
      collections[name] = state;
    }
    if (collectionWrites !== undefined) {
      for (const [collection, entries] of Object.entries(collectionWrites)) {
        collections[collection] = stateFrom(
          Object.hasOwn(collections, collection)
            ? collections[collection]
            : undefined,
          entries,
        );
      }
    }
    this.snapshots.push({ publicState, collections });
    return this.currentHeight;
  }

  /** Public state at `height` (throws for unknown heights). */
  public publicStateAt(height: number): StateMap {
    return this.snapshotAt(height).publicState;
  }

  /** State of one collection at `height`, or null when it does not exist. */
  public collectionStateAt(height: number, name: string): StateMap | null {
    const collections = this.snapshotAt(height).collections;
    return Object.hasOwn(collections, name) ? collections[name] ?? null : null;
  }

  private snapshotAt(height: number): HeightSnapshot {
    const snapshot = this.snapshots[height];
    if (snapshot === undefined) {
      throw new Error(
        `InMemoryLedger(${this.ledgerId}) has no height ${height} (current: ${this.currentHeight})`,
      );
    }
    return snapshot;
  }

  /**
   * Merkle tree of one visibility tree at `height` (with per-key proofs).
   * Internal seam used by the ledger's own readers; part of the mock only.
   */
  public treeFor(height: number, visibility: ReaderVisibility): MerkleTree {
    const cacheKey =
      visibility.kind === "public"
        ? `public@${height}`
        : `collection:${visibility.name}@${height}`;
    const cached = this.treeCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const snapshot = this.snapshotAt(height);
    const state: StateMap | undefined =
      visibility.kind === "public"
        ? snapshot.publicState
        : snapshot.collections[visibility.name];
    const entries = Object.entries(state ?? {}).map(([key, value]) => ({
      key,
      value,
    }));
    const tree = buildMerkleTree(entries);
    this.treeCache.set(cacheKey, tree);
    return tree;
  }

  /** Root of the visibility tree at `height`; null when tree is unknown. */
  public visibilityStateRootAt(
    height: number,
    visibility: ReaderVisibility,
  ): string | null {
    if (height < 0 || height > this.currentHeight) {
      return null;
    }
    if (visibility.kind === "collection") {
      const exists = Object.hasOwn(
        this.snapshotAt(height).collections,
        visibility.name,
      );
      if (!exists) {
        return null;
      }
    }
    return this.treeFor(height, visibility).root;
  }

  /** @inheritdoc ISourceLedgerAnchor: all roots committed at `height`. */
  public async committedStateRootsAt(
    height: number,
  ): Promise<readonly string[]> {
    if (height < 0 || height > this.currentHeight) {
      return [];
    }
    const snapshot = this.snapshotAt(height);
    const roots: string[] = [this.treeFor(height, { kind: "public" }).root];
    for (const name of Object.keys(snapshot.collections).sort()) {
      roots.push(this.treeFor(height, { kind: "collection", name }).root);
    }
    return roots;
  }

  /**
   * @inheritdoc ISourceLedgerAnchor
   *
   * Freezes the whole ledger (the public state and every collection), then
   * proves the freeze by attempting one further block, which must be
   * refused. One namespace is reported per visibility tree; the mock records
   * no transactions, so no freeze carries an id. Idempotent.
   */
  public async decommission(): Promise<SourceDecommission> {
    this.frozen = true;
    let furtherWriteRefused = false;
    try {
      this.appendBlock({});
    } catch {
      furtherWriteRefused = true;
    }
    const latest = this.snapshots[this.snapshots.length - 1];
    const namespaces: SourceNamespaceFreeze[] = [
      "public",
      ...Object.keys(latest.collections).sort(),
    ].map((namespace) => ({
      namespace,
      frozen: true,
      freezeTxId: null,
      furtherWriteRefused,
    }));
    return sourceDecommissionOf(this.ledgerId, namespaces);
  }

  /**
   * Creates a reader (Consortium A) over this ledger with the given
   * visibility. The reader signs its view headers with its own key pair;
   * given the notary's key pair too, it notarizes the entries of the views
   * it extracts under the proof format "notarization".
   */
  public createReader(options: ReaderOptions): ILedgerReader {
    return new InMemoryLedgerReader(this, options);
  }
}

class InMemoryLedgerReader implements ILedgerReader {
  constructor(
    private readonly ledger: InMemoryLedger,
    private readonly options: ReaderOptions,
  ) {}

  public get readerId(): string {
    return this.options.readerId;
  }

  public get sourceLedgerId(): string {
    return this.ledger.ledgerId;
  }

  /**
   * Algorithm 2 (extractView): reads every key of the scope visible to this
   * reader at the cut-off height (partial views when the visibility is a
   * collection), commits the view by a Merkle root and signs the header.
   * Each entry carries the proof of the configuration's format: its Merkle
   * inclusion proof, or the notary's signature over the entry under the
   * height and the state root of the header, on this ledger, in the run of
   * the configuration (digest(cfg), which the reader knows here, as it is
   * handed the configuration it extracts for).
   */
  public async extractView(
    cfg: AresConfig,
    deadline?: number,
  ): Promise<SignedView> {
    validateApplicationScope(cfg);
    const height = cfg.cutoffHeight;
    // No view of a height the source has not confirmed deep enough.
    await waitForCutOff(cfg, () => this.ledger.currentHeight, deadline);
    // Set under the notarization format only: a reader that holds no key
    // pair of the notary refuses to extract a view in that format.
    const notary = this.notaryFor(cfg);
    const tree = this.ledger.treeFor(height, this.options.visibility);
    const state =
      this.options.visibility.kind === "public"
        ? this.ledger.publicStateAt(height)
        : this.ledger.collectionStateAt(height, this.options.visibility.name) ??
          {};
    const entries: ViewEntry[] = [];
    for (const key of cfg.scope) {
      // A key is in the state only as its own entry: "constructor" or
      // "__proto__" absent from the state must not read as a member of the
      // state object's prototype.
      if (!Object.hasOwn(state, key)) {
        // The key is not in this reader's visibility: it contributes a
        // partial view (paper: readers that hold partial state).
        continue;
      }
      const value = state[key];
      const proof: MerkleProof = tree.proofs[key];
      if (proof === undefined) {
        throw new Error(
          `reader ${this.options.readerId}: missing inclusion proof for key ${key}`,
        );
      }
      const entry = entryForPolicy(cfg, key, value, proof);
      entries.push(
        notary === undefined
          ? entry
          : {
              ...entry,
              // The Merkle proof is not what proves the entry under the
              // notarization format: the path is left empty.
              proof: { key: proof.key, leafHash: proof.leafHash, path: [] },
              notarization: this.notarize(cfg, tree.root, entry, notary),
            },
      );
    }
    return signLedgerSnapshot(
      cfg,
      this.readerId,
      this.sourceLedgerId,
      height,
      tree.root,
      entries,
      this.options.keyPair,
      notary?.publicKey,
    );
  }

  /**
   * The notary the views of `cfg` are proven by: none under the Merkle
   * format. Under the notarization format it is the key pair the reader
   * holds, and a reader that holds none refuses the extraction with the
   * typed {@link AresExtractionError}: it cannot sign a view in that format.
   */
  private notaryFor(cfg: AresConfig): MemberKeyPair | undefined {
    if (proofFormatOf(cfg) !== "notarization") {
      return undefined;
    }
    const notary = this.options.notary;
    if (notary === undefined) {
      throw new AresExtractionError(
        `reader ${this.options.readerId} cannot extract a view in the proof format notarization: it holds no key pair of the notary`,
      );
    }
    if (cfg.notary?.memberId !== notary.memberId) {
      throw new AresExtractionError(
        "reader's notary is not the designated member",
      );
    }
    endorsedNotaryKey(cfg, notary.publicKey);
    return notary;
  }

  /** The notary's signature over one entry of a view of `cfg`, under the height and the state root of the view's header, on this ledger. */
  private notarize(
    cfg: AresConfig,
    stateRoot: string,
    entry: ViewEntry,
    notary: MemberKeyPair,
  ): EntryNotarization {
    return {
      notaryId: notary.memberId,
      signature: signDigestHex(
        notarizationDigest({
          cfgDigest: digestConfig(cfg),
          ledgerId: this.ledger.ledgerId,
          height: cfg.cutoffHeight,
          stateRoot,
          notaryId: notary.memberId,
          ...entry,
        }),
        notary.privateKey,
      ),
    };
  }
}
