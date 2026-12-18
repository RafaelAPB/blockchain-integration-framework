// SPDX-License-Identifier: Apache-2.0

import {
  Context,
  Info,
  Returns,
  Transaction,
  Contract,
} from "fabric-contract-api";
import { merkleRootOf } from "./merkle";
import { keccak256Hashing } from "./hashing";
import { readPlanBody } from "./plan-digest";
import {
  DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
  ESCROW_GRANULARITIES,
  EscrowEntry,
  EscrowResult,
  EscrowState,
  approveEscrow,
  claimEscrow,
  claimedCountOf,
  commitEscrow,
  createEscrow,
  deliveredState,
  escrowFullyStaged,
  finalHas,
  finalVerify,
  isClaimed,
  isStaged,
  keyIdOf,
  prepareEscrow,
  preparersOf,
  storeBatchEscrow,
  stagedCountOf,
  stagedGet,
  stagedInDeliveryOrder,
} from "./escrow-rules";

/**
 * @title AresKV
 *
 * Multi-tenant TypeScript Fabric chaincode implementing both roles of Ares
 * state migration so a single chaincode deployment per block serves every KV
 * namespace and every escrow instance across runs without key collisions:
 *
 *  KV store role  - string-key/string-value namespaces (`ares.kv` composite
 *                   keys prefixed by `namespace`) with contract-maintained
 *                   Keccak-256 Merkle roots (`Put`, `PutBatch`, `Get`,
 *                   `GetAll`, `GetRoot`), source cut-off `Snapshot` /
 *                   `Unfreeze` (`FROZEN`), and burn-on-source `Freeze`
 *                   (`MIGRATED`).
 *  Escrow role    - namespaced migration escrows (`InitEscrow`, `Prepare`,
 *                   `StoreBatch`, `Approve`, `Commit`, `Claim` + views),
 *                   delegating all state transitions to the verbatim copy of
 *                   `escrow-rules.ts`.
 */

const KV_OBJECT_TYPE = "ares.kv";
const META_OBJECT_TYPE = "ares.meta";
const ESCROW_OBJECT_TYPE = "ares.escrow";
const STAGED_OBJECT_TYPE = "ares.staged";
const CLAIMED_OBJECT_TYPE = "ares.claimed";
const KEY_LEAF_OBJECT_TYPE = "ares.keyLeaf";

const ROOT_META_ATTR = "root";
const STATUS_META_ATTR = "status";
const SNAPSHOT_META_ATTR = "snapshot";

const ESCROW_STATE_ATTR = "state";
const COMMIT_RECORD_ATTR = "commitRecord";
const ACTIVATIONS_ATTR = "activations";

const STATUS_OPEN = "OPEN";
const STATUS_FROZEN = "FROZEN";
const STATUS_MIGRATED = "MIGRATED";

@Info({
  title: "AresKV",
  description: "Multi-tenant Ares migration KV namespace and escrow chaincode",
})
export class AresKV extends Contract {
  constructor() {
    super();
  }

  /** Returns the caller's exact Fabric clientIdentity ID string. */
  @Transaction(false)
  @Returns("string")
  public async WhoAmI(ctx: Context): Promise<string> {
    return ctx.clientIdentity.getID();
  }

  // ---- KV store role -------------------------------------------------------

  /** Writes one key in `namespace` and refreshes the namespace Merkle root. */
  @Transaction()
  @Returns("boolean")
  public async Put(
    ctx: Context,
    namespace: string,
    key: string,
    value: string,
  ): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    await this.assertWritable(ctx, ns);
    this.checkPlainKey(key);
    const leaves = await this.plainLeavesMap(ctx, ns);
    leaves.set(key, value);
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(KV_OBJECT_TYPE, [ns, key]),
      Buffer.from(value, "utf8"),
    );
    await this.writeRootFromMap(ctx, ns, leaves);
    return true;
  }

  /**
   * Writes a batch of keys (`{"k":"v",...}`) in `namespace` in one transaction
   * and rebuilds the namespace Merkle root once over the merged entries.
   */
  @Transaction()
  @Returns("boolean")
  public async PutBatch(
    ctx: Context,
    namespace: string,
    entriesJson: string,
  ): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    await this.assertWritable(ctx, ns);
    const batch = this.parseStringRecord(entriesJson, "entriesJson");
    const pairs = Object.entries(batch);
    const leaves = await this.plainLeavesMap(ctx, ns);
    for (const [key, value] of pairs) {
      this.checkPlainKey(key);
      leaves.set(key, value);
      await ctx.stub.putState(
        ctx.stub.createCompositeKey(KV_OBJECT_TYPE, [ns, key]),
        Buffer.from(value, "utf8"),
      );
    }
    await this.writeRootFromMap(ctx, ns, leaves);
    return true;
  }

  /** Reads one key in `namespace` (empty string when absent). */
  @Transaction(false)
  @Returns("string")
  public async Get(
    ctx: Context,
    namespace: string,
    key: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    if (key.length === 0 || this.hasForbiddenRune(key)) {
      return "";
    }
    const bytes = await ctx.stub.getState(
      ctx.stub.createCompositeKey(KV_OBJECT_TYPE, [ns, key]),
    );
    return bytes === undefined || bytes.length === 0
      ? ""
      : Buffer.from(bytes).toString("utf8");
  }

  /**
   * Returns every key/value entry in `namespace` plus the contract-maintained
   * Merkle root: `{"entries":{...},"root":"..."}`.
   */
  @Transaction(false)
  @Returns("string")
  public async GetAll(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const leaves = await this.plainLeaves(ctx, ns);
    const entries: Record<string, string> = Object.create(null);
    for (const leaf of leaves) {
      entries[leaf.key] = leaf.value;
    }
    return JSON.stringify({ entries, root: merkleRootOf(leaves) });
  }

  /** The stored contract-maintained Merkle root of `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async GetRoot(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const stored = await ctx.stub.getState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, ROOT_META_ATTR]),
    );
    return stored === undefined || stored.length === 0
      ? merkleRootOf(await this.plainLeaves(ctx, ns))
      : Buffer.from(stored).toString("utf8");
  }

  /**
   * Source cut-off freeze + root commitment: freezes `namespace` (`FROZEN`),
   * computes and pins its Merkle root, and returns `{"root","entryCount","txId"}`.
   */
  @Transaction()
  @Returns("string")
  public async Snapshot(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const currentStatus = await this.readStatus(ctx, ns);
    if (currentStatus === STATUS_MIGRATED) {
      throw new Error("already-migrated: namespace is already MIGRATED");
    }
    const leaves = await this.plainLeaves(ctx, ns);
    const root = merkleRootOf(leaves);
    const snapshot = {
      root,
      entryCount: leaves.length,
      txId: ctx.stub.getTxID(),
    };
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, ROOT_META_ATTR]),
      Buffer.from(root, "utf8"),
    );
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, STATUS_META_ATTR]),
      Buffer.from(STATUS_FROZEN, "utf8"),
    );
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, SNAPSHOT_META_ATTR]),
      Buffer.from(JSON.stringify(snapshot), "utf8"),
    );
    return JSON.stringify(snapshot);
  }

  /** Returns the recorded `Snapshot` metadata JSON for `namespace`, or `""` if none. */
  @Transaction(false)
  @Returns("string")
  public async GetSnapshot(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const bytes = await ctx.stub.getState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, SNAPSHOT_META_ATTR]),
    );
    return bytes === undefined || bytes.length === 0
      ? ""
      : Buffer.from(bytes).toString("utf8");
  }

  /** Lifts a temporary `FROZEN` snapshot lock on abort; refuses if permanently `MIGRATED`. */
  @Transaction()
  @Returns("boolean")
  public async Unfreeze(ctx: Context, namespace: string): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    if ((await this.readStatus(ctx, ns)) === STATUS_MIGRATED) {
      throw new Error("already-migrated: namespace is permanently MIGRATED");
    }
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, STATUS_META_ATTR]),
      Buffer.from(STATUS_OPEN, "utf8"),
    );
    return true;
  }

  /**
   * Burn-on-source decommission: permanently marks `namespace` `MIGRATED` and
   * refuses all further writes.
   */
  @Transaction()
  @Returns("boolean")
  public async Freeze(ctx: Context, namespace: string): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    if ((await this.readStatus(ctx, ns)) === STATUS_MIGRATED) {
      throw new Error("already-migrated: namespace is already MIGRATED");
    }
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, STATUS_META_ATTR]),
      Buffer.from(STATUS_MIGRATED, "utf8"),
    );
    return true;
  }

  /** Namespace lifecycle: `OPEN`, `FROZEN`, or `MIGRATED`. */
  @Transaction(false)
  @Returns("string")
  public async Status(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return this.readStatus(ctx, ns);
  }

  // ---- Migration escrow role ----------------------------------------------

  /**
   * Configures the escrow instance under `namespace` once: fixes the member
   * client identities, quorum, granularity, and optional `globalTimeoutHeight`.
   */
  @Transaction()
  @Returns("boolean")
  public async InitEscrow(
    ctx: Context,
    namespace: string,
    membersJson: string,
    quorum: string,
    granularity: string,
    globalTimeoutHeight: string,
  ): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    if (await this.escrowIsConfigured(ctx, ns)) {
      throw new Error(
        "escrow-already-configured: the committee, the quorum and the granularity are fixed once, at deployment",
      );
    }
    const level = ESCROW_GRANULARITIES.find(
      (candidate) => candidate === granularity,
    );
    if (level === undefined) {
      throw new Error(
        `invalid-granularity: ${granularity} is not a level the escrow stores (${ESCROW_GRANULARITIES.join(", ")})`,
      );
    }
    const timeout =
      globalTimeoutHeight.length === 0
        ? DEFAULT_GLOBAL_TIMEOUT_HEIGHT
        : this.parseCount(globalTimeoutHeight, "globalTimeoutHeight");
    const state = createEscrow(
      this.parseStringArray(membersJson, "members"),
      this.parseCount(quorum, "quorum"),
      level,
      timeout,
    );
    if (typeof state === "string") {
      throw new Error(`${state}: the escrow configuration was refused`);
    }
    await this.saveEscrow(ctx, ns, state);
    return true;
  }

  /** The level the escrow under `namespace` stores, as InitEscrow named it. */
  @Transaction(false)
  @Returns("string")
  public async Granularity(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return (await this.loadEscrow(ctx, ns)).migrationGranularity;
  }

  /** The global timeout height delta_G configured for `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async GlobalTimeout(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return String((await this.loadEscrow(ctx, ns)).globalTimeoutHeight);
  }

  /**
   * Records that the calling member prepares `(c*, d*, leafCount, depth)` on
   * escrow `namespace`.
   */
  @Transaction()
  @Returns("boolean")
  public async Prepare(
    ctx: Context,
    namespace: string,
    cStar: string,
    dStar: string,
    leafCount: string,
    depth: string,
  ): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    const member = ctx.clientIdentity.getID();
    const state = await this.loadEscrow(ctx, ns);
    await this.apply(
      ctx,
      ns,
      prepareEscrow(
        keccak256Hashing,
        state,
        cStar,
        dStar,
        this.parseCount(leafCount, "leafCount"),
        this.parseCount(depth, "depth"),
        member,
      ),
    );
    return true;
  }

  /**
   * Stores one aligned batch of the plan with one Merkle proof against `dStar`
   * on escrow `namespace`.
   */
  @Transaction()
  @Returns("boolean")
  public async StoreBatch(
    ctx: Context,
    namespace: string,
    cStar: string,
    dStar: string,
    firstIndex: string,
    blockSize: string,
    blockRoot: string,
    entriesJson: string,
    proofJson: string,
  ): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    const first = this.parseCount(firstIndex, "firstIndex");
    const size = this.parseCount(blockSize, "blockSize");
    const entries = this.parseStringArray(entriesJson, "entries");
    const indices =
      size <= 4096
        ? Array.from({ length: size }, (_, offset) => first + offset)
        : [];
    const keys: string[] = [];
    for (const raw of entries) {
      const parsed = readPlanBody(keccak256Hashing, raw);
      if (parsed !== undefined) {
        keys.push(parsed.key);
      }
    }
    const state = await this.loadEscrowSlice(ctx, ns, indices, keys);
    const result = storeBatchEscrow(keccak256Hashing, state, cStar, dStar, {
      firstIndex: first,
      blockSize: size,
      blockRoot,
      entries,
      proof: this.parseStringArray(proofJson, "proof"),
    });
    await this.apply(ctx, ns, result);
    return result.ok ? result.changed : false;
  }

  /**
   * At packed digest, after the commit: verifies one transaction of the plan
   * against `dStar` and writes it under its own composite key in `namespace`.
   */
  @Transaction()
  @Returns("boolean")
  public async Claim(
    ctx: Context,
    namespace: string,
    cStar: string,
    dStar: string,
    leafIndex: string,
    layer: string,
    key: string,
    value: string,
    proofJson: string,
  ): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    const index = this.parseCount(leafIndex, "leafIndex");
    const state = await this.loadEscrowSlice(ctx, ns, [index], [key], true);
    await this.apply(
      ctx,
      ns,
      claimEscrow(
        keccak256Hashing,
        state,
        cStar,
        dStar,
        index,
        { layer: this.parseCount(layer, "layer"), key, value },
        this.parseStringArray(proofJson, "proof"),
      ),
    );
    return true;
  }

  /** Records the approval of `(c*, d*)` by the calling member on `namespace`. */
  @Transaction()
  @Returns("boolean")
  public async Approve(
    ctx: Context,
    namespace: string,
    cStar: string,
    dStar: string,
  ): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    const member = ctx.clientIdentity.getID();
    const state = await this.loadEscrow(ctx, ns);
    await this.apply(ctx, ns, approveEscrow(state, cStar, dStar, member));
    return true;
  }

  /**
   * O(1) activation of the staged plan on `namespace`.
   */
  @Transaction()
  @Returns("boolean")
  public async Commit(ctx: Context, namespace: string): Promise<boolean> {
    return this.commitAt(ctx, namespace, undefined);
  }

  /**
   * O(1) activation of the staged plan on `namespace` checked against `currentHeight`.
   */
  @Transaction()
  @Returns("boolean")
  public async CommitAtHeight(
    ctx: Context,
    namespace: string,
    currentHeight: string,
  ): Promise<boolean> {
    const height =
      currentHeight.length === 0
        ? undefined
        : this.parseCount(currentHeight, "currentHeight");
    return this.commitAt(ctx, namespace, height);
  }

  private async commitAt(
    ctx: Context,
    namespace: string,
    height: number | undefined,
  ): Promise<boolean> {
    const ns = this.checkNamespace(namespace);
    const state = await this.loadEscrow(ctx, ns);
    const committed = commitEscrow(state, height);
    if (!committed.ok) {
      throw new Error(`${committed.violation}: the commit was refused`);
    }
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(ESCROW_OBJECT_TYPE, [ns, COMMIT_RECORD_ATTR]),
      Buffer.from(JSON.stringify(committed.state.commit), "utf8"),
    );
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(ESCROW_OBJECT_TYPE, [ns, ACTIVATIONS_ATTR]),
      Buffer.from("1", "utf8"),
    );
    await this.apply(ctx, ns, committed);
    return true;
  }

  /** Number of commit activations recorded on `namespace` (0 or 1). */
  @Transaction(false)
  @Returns("string")
  public async ActivationCount(
    ctx: Context,
    namespace: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const bytes = await ctx.stub.getState(
      ctx.stub.createCompositeKey(ESCROW_OBJECT_TYPE, [ns, ACTIVATIONS_ATTR]),
    );
    return bytes === undefined || bytes.length === 0
      ? "0"
      : Buffer.from(bytes).toString("utf8");
  }

  /** Final (activated) state of `namespace` as `{"k":"v"}`, or `""` before commit. */
  @Transaction(false)
  @Returns("string")
  public async FinalGetAll(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    if (meta.phase !== "COMMITTED") {
      return "";
    }
    const state = await this.loadFullEscrow(ctx, ns, meta);
    return JSON.stringify(deliveredState(state));
  }

  /** The final value of `key` in `namespace`, or `""`. O(1) composite-key lookup. */
  @Transaction(false)
  @Returns("string")
  public async FinalGet(
    ctx: Context,
    namespace: string,
    key: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    if (meta.phase !== "COMMITTED" || key.length === 0) {
      return "";
    }
    const state = await this.loadEscrowSlice(
      ctx,
      ns,
      [],
      [key],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    return stagedGet(keccak256Hashing, state, key) ?? "";
  }

  /** IMigratedState.finalHas on `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async FinalHas(
    ctx: Context,
    namespace: string,
    key: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    if (meta.phase !== "COMMITTED" || key.length === 0) {
      return "false";
    }
    const state = await this.loadEscrowSlice(
      ctx,
      ns,
      [],
      [key],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    return String(finalHas(keccak256Hashing, state, key));
  }

  /** IMigratedState.finalVerify on `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async FinalVerify(
    ctx: Context,
    namespace: string,
    key: string,
    layer: string,
    value: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    const layerNum = this.parseCount(layer, "layer");
    if (meta.phase !== "COMMITTED" || key.length === 0) {
      return "false";
    }
    const state = await this.loadEscrowSlice(
      ctx,
      ns,
      [],
      [key],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    return String(finalVerify(keccak256Hashing, state, key, layerNum, value));
  }

  /** Number of final entries in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async FinalCount(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const state = await this.loadEscrow(ctx, ns);
    if (state.phase !== "COMMITTED") {
      return "0";
    }
    return String(
      state.migrationGranularity === "packed-digest"
        ? claimedCountOf(state)
        : state.leafCount,
    );
  }

  /** Key of the final entry at `position` in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async FinalKeyAt(
    ctx: Context,
    namespace: string,
    position: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    const at = this.parseCount(position, "position");
    if (meta.phase !== "COMMITTED") {
      throw new Error(`invalid-entry: no final entry at position ${position}`);
    }
    const state = await this.loadFullEscrow(ctx, ns, meta);
    const entries = stagedInDeliveryOrder(state);
    if (at >= entries.length) {
      throw new Error(`invalid-entry: no final entry at position ${position}`);
    }
    return entries[at]?.key ?? "";
  }

  /** Staged value for `key` in `namespace`, or `""`. */
  @Transaction(false)
  @Returns("string")
  public async StagedGet(
    ctx: Context,
    namespace: string,
    key: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    if (key.length === 0) {
      return "";
    }
    const meta = await this.loadEscrow(ctx, ns);
    const state = await this.loadEscrowSlice(
      ctx,
      ns,
      [],
      [key],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    return stagedGet(keccak256Hashing, state, key) ?? "";
  }

  /** Entry at `leafIndex` in `namespace` as `{"layer","key","value"}`, or `""`. */
  @Transaction(false)
  @Returns("string")
  public async StagedEntry(
    ctx: Context,
    namespace: string,
    leafIndex: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    const at = this.parseCount(leafIndex, "leafIndex");
    const state = await this.loadEscrowSlice(
      ctx,
      ns,
      [at],
      [],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    const entry = state.staged[at] ?? state.claimed[at];
    return entry === undefined ? "" : JSON.stringify(entry);
  }

  /** Number of claimed entries in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async ClaimedCount(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return String(claimedCountOf(await this.loadEscrow(ctx, ns)));
  }

  /** Whether `leafIndex` was claimed in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async IsClaimed(
    ctx: Context,
    namespace: string,
    leafIndex: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    const at = this.parseCount(leafIndex, "leafIndex");
    const state = await this.loadEscrowSlice(ctx, ns, [at], [], true, meta);
    return String(isClaimed(state, at));
  }

  /** Whether `leafIndex` is staged in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async IsStaged(
    ctx: Context,
    namespace: string,
    leafIndex: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    const at = this.parseCount(leafIndex, "leafIndex");
    const state = await this.loadEscrowSlice(ctx, ns, [at], [], false, meta);
    return String(isStaged(state, at));
  }

  /** Batch staged check (`JSON` boolean array) for `[firstIndex, firstIndex + count)` in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async IsStagedBatch(
    ctx: Context,
    namespace: string,
    firstIndex: string,
    count: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const meta = await this.loadEscrow(ctx, ns);
    const first = this.parseCount(firstIndex, "firstIndex");
    const size = this.parseCount(count, "count");
    const indices = Array.from({ length: size }, (_, offset) => first + offset);
    const state = await this.loadEscrowSlice(ctx, ns, indices, [], false, meta);
    return JSON.stringify(indices.map((idx) => isStaged(state, idx)));
  }

  /** Members that prepared `(c*, d*, leafCount, depth)` in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async Preparers(
    ctx: Context,
    namespace: string,
    cStar: string,
    dStar: string,
    leafCount: string,
    depth: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const state = await this.loadEscrow(ctx, ns);
    return JSON.stringify(
      preparersOf(keccak256Hashing, state, {
        cStar,
        dStar,
        leafCount: this.parseCount(leafCount, "leafCount"),
        depth: this.parseCount(depth, "depth"),
      }),
    );
  }

  @Transaction(false)
  @Returns("string")
  public async IsPrepared(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return String((await this.loadEscrow(ctx, ns)).phase === "PREPARED");
  }

  @Transaction(false)
  @Returns("string")
  public async IsCommitted(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return String((await this.loadEscrow(ctx, ns)).phase === "COMMITTED");
  }

  /** Number of staged leaves in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async StagedCount(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return String(stagedCountOf(await this.loadEscrow(ctx, ns)));
  }

  /** Whether every leaf of the plan is staged in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async FullyStaged(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return String(escrowFullyStaged(await this.loadEscrow(ctx, ns)));
  }

  /** Number of distinct member approvals recorded in `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async ApprovalCount(ctx: Context, namespace: string): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return String((await this.loadEscrow(ctx, ns)).approvals.length);
  }

  /** Recorded commit JSON in `namespace`, or `""` before commit. */
  @Transaction(false)
  @Returns("string")
  public async GetCommitRecord(
    ctx: Context,
    namespace: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    const bytes = await ctx.stub.getState(
      ctx.stub.createCompositeKey(ESCROW_OBJECT_TYPE, [ns, COMMIT_RECORD_ATTR]),
    );
    return bytes === undefined || bytes.length === 0
      ? ""
      : Buffer.from(bytes).toString("utf8");
  }

  /** Full escrow state as JSON for `namespace`. */
  @Transaction(false)
  @Returns("string")
  public async EscrowStateJson(
    ctx: Context,
    namespace: string,
  ): Promise<string> {
    const ns = this.checkNamespace(namespace);
    return JSON.stringify(await this.loadFullEscrow(ctx, ns));
  }

  // ---- Internals -----------------------------------------------------------

  private hasForbiddenRune(text: string): boolean {
    return text.includes("\u0000") || text.includes("\u{10FFFF}");
  }

  private checkNamespace(namespace: string): string {
    if (namespace.length === 0 || this.hasForbiddenRune(namespace)) {
      throw new Error("invalid-namespace: namespace must be non-empty UTF-8");
    }
    return namespace;
  }

  private checkPlainKey(key: string): void {
    if (key.length === 0 || this.hasForbiddenRune(key)) {
      throw new Error("invalid-entry: empty or control-rune keys are refused");
    }
  }

  /** Loads O(1) escrow header metadata for `namespace`. */
  private async loadEscrow(ctx: Context, ns: string): Promise<EscrowState> {
    const bytes = await ctx.stub.getState(
      ctx.stub.createCompositeKey(ESCROW_OBJECT_TYPE, [ns, ESCROW_STATE_ATTR]),
    );
    if (bytes === undefined || bytes.length === 0) {
      throw new Error(
        "staging-before-prepared: the escrow is not configured; InitEscrow fixes the committee at deployment",
      );
    }
    return JSON.parse(Buffer.from(bytes).toString("utf8")) as EscrowState;
  }

  /**
   * Hydrates only the composite keys needed for a single StoreBatch, Claim,
   * FinalGet, StagedGet, IsStaged, IsClaimed, or StagedEntry call on `ns`.
   */
  private async loadEscrowSlice(
    ctx: Context,
    ns: string,
    indices: readonly number[],
    keys: readonly string[],
    withClaimed = false,
    preloaded?: EscrowState,
  ): Promise<EscrowState> {
    const meta = preloaded ?? (await this.loadEscrow(ctx, ns));
    const staged: Record<number, EscrowEntry> = {};
    const stagedLeaves: Record<number, boolean> = {};
    const claimed: Record<number, EscrowEntry> = {};
    const keyLeaf: Record<string, number> = {};
    const allIndices = new Set<number>(indices);
    for (const rawKey of keys) {
      if (rawKey.length === 0) {
        continue;
      }
      const keyId = keyIdOf(keccak256Hashing, rawKey);
      const ownerBytes = await ctx.stub.getState(
        ctx.stub.createCompositeKey(KEY_LEAF_OBJECT_TYPE, [ns, keyId]),
      );
      if (ownerBytes !== undefined && ownerBytes.length > 0) {
        const ownerIdx = Number(Buffer.from(ownerBytes).toString("utf8"));
        keyLeaf[keyId] = ownerIdx;
        allIndices.add(ownerIdx);
      }
    }
    for (const idx of allIndices) {
      if (!Number.isInteger(idx) || idx < 0) {
        continue;
      }
      const stagedBytes = await ctx.stub.getState(
        ctx.stub.createCompositeKey(STAGED_OBJECT_TYPE, [ns, String(idx)]),
      );
      if (stagedBytes !== undefined && stagedBytes.length > 0) {
        const raw = Buffer.from(stagedBytes).toString("utf8");
        if (raw === "1") {
          stagedLeaves[idx] = true;
        } else {
          staged[idx] = JSON.parse(raw) as EscrowEntry;
        }
      }
      if (withClaimed) {
        const claimedBytes = await ctx.stub.getState(
          ctx.stub.createCompositeKey(CLAIMED_OBJECT_TYPE, [ns, String(idx)]),
        );
        if (claimedBytes !== undefined && claimedBytes.length > 0) {
          claimed[idx] = JSON.parse(
            Buffer.from(claimedBytes).toString("utf8"),
          ) as EscrowEntry;
        }
      }
    }
    return {
      ...meta,
      staged,
      stagedLeaves,
      claimed,
      keyLeaf,
    };
  }

  /** Reconstructs the complete EscrowState across all leaf indices for `ns`. */
  private async loadFullEscrow(
    ctx: Context,
    ns: string,
    preloaded?: EscrowState,
  ): Promise<EscrowState> {
    const meta = preloaded ?? (await this.loadEscrow(ctx, ns));
    const indices = Array.from({ length: meta.leafCount }, (_, idx) => idx);
    const slice = await this.loadEscrowSlice(ctx, ns, indices, [], true, meta);
    const keyLeaf: Record<string, number> = {};
    for (const [idx, entry] of Object.entries(slice.staged)) {
      keyLeaf[keyIdOf(keccak256Hashing, entry.key)] = Number(idx);
    }
    for (const [idx, entry] of Object.entries(slice.claimed)) {
      keyLeaf[keyIdOf(keccak256Hashing, entry.key)] = Number(idx);
    }
    return { ...slice, keyLeaf };
  }

  private async escrowIsConfigured(ctx: Context, ns: string): Promise<boolean> {
    const bytes = await ctx.stub.getState(
      ctx.stub.createCompositeKey(ESCROW_OBJECT_TYPE, [ns, ESCROW_STATE_ATTR]),
    );
    return bytes !== undefined && bytes.length > 0;
  }

  private async saveEscrow(
    ctx: Context,
    ns: string,
    state: EscrowState,
  ): Promise<void> {
    for (const [idx, entry] of Object.entries(state.staged)) {
      await ctx.stub.putState(
        ctx.stub.createCompositeKey(STAGED_OBJECT_TYPE, [ns, idx]),
        Buffer.from(JSON.stringify(entry), "utf8"),
      );
    }
    for (const [idx, flag] of Object.entries(state.stagedLeaves)) {
      if (flag) {
        await ctx.stub.putState(
          ctx.stub.createCompositeKey(STAGED_OBJECT_TYPE, [ns, idx]),
          Buffer.from("1", "utf8"),
        );
      }
    }
    for (const [idx, entry] of Object.entries(state.claimed)) {
      await ctx.stub.putState(
        ctx.stub.createCompositeKey(CLAIMED_OBJECT_TYPE, [ns, idx]),
        Buffer.from(JSON.stringify(entry), "utf8"),
      );
    }
    for (const [keyId, idx] of Object.entries(state.keyLeaf)) {
      await ctx.stub.putState(
        ctx.stub.createCompositeKey(KEY_LEAF_OBJECT_TYPE, [ns, keyId]),
        Buffer.from(String(idx), "utf8"),
      );
    }
    const header: EscrowState = {
      ...state,
      staged: {},
      stagedLeaves: {},
      claimed: {},
      keyLeaf: {},
    };
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(ESCROW_OBJECT_TYPE, [ns, ESCROW_STATE_ATTR]),
      Buffer.from(JSON.stringify(header), "utf8"),
    );
  }

  /** Stores the state of an accepted call; throws the name of a refused one. */
  private async apply(
    ctx: Context,
    ns: string,
    result: EscrowResult,
  ): Promise<void> {
    if (!result.ok) {
      throw new Error(`${result.violation}: the call was refused`);
    }
    if (result.changed) {
      await this.saveEscrow(ctx, ns, result.state);
    }
  }

  /** A JSON object mapping string keys to string values. */
  private parseStringRecord(
    json: string,
    field: string,
  ): Record<string, string> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      throw new Error(`invalid-entry: ${field} is not JSON (${String(error)})`);
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.values(parsed as Record<string, unknown>).some(
        (v) => typeof v !== "string",
      )
    ) {
      throw new Error(`invalid-entry: ${field} is not a JSON string map`);
    }
    return parsed as Record<string, string>;
  }

  /** A JSON array of strings, or an error that names the violation. */
  private parseStringArray(json: string, field: string): string[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      throw new Error(`invalid-entry: ${field} is not JSON (${String(error)})`);
    }
    if (
      !Array.isArray(parsed) ||
      parsed.some((item: unknown) => typeof item !== "string")
    ) {
      throw new Error(`invalid-entry: ${field} is not a JSON string array`);
    }
    return parsed as string[];
  }

  /** A non-negative integer given as a decimal string. */
  private parseCount(text: string, field: string): number {
    if (!/^\d+$/.test(text)) {
      throw new Error(`invalid-entry: ${field} is not a non-negative integer`);
    }
    return Number(text);
  }

  /** Reads all committed plain KV entries of `ns` via partial composite key scan. */
  private async plainLeaves(
    ctx: Context,
    ns: string,
  ): Promise<Array<{ key: string; value: string }>> {
    const leaves: Array<{ key: string; value: string }> = [];
    const iterator = await ctx.stub.getStateByPartialCompositeKey(
      KV_OBJECT_TYPE,
      [ns],
    );
    try {
      let result = await iterator.next();
      while (!result.done) {
        const { attributes } = ctx.stub.splitCompositeKey(result.value.key);
        const plainKey = attributes[1];
        if (plainKey !== undefined) {
          leaves.push({
            key: plainKey,
            value: Buffer.from(result.value.value).toString("utf8"),
          });
        }
        result = await iterator.next();
      }
    } finally {
      await iterator.close();
    }
    return leaves;
  }

  private async plainLeavesMap(
    ctx: Context,
    ns: string,
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (const leaf of await this.plainLeaves(ctx, ns)) {
      map.set(leaf.key, leaf.value);
    }
    return map;
  }

  private async writeRootFromMap(
    ctx: Context,
    ns: string,
    leavesMap: ReadonlyMap<string, string>,
  ): Promise<void> {
    const leaves = Array.from(leavesMap, ([key, value]) => ({ key, value }));
    const root = merkleRootOf(leaves);
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, ROOT_META_ATTR]),
      Buffer.from(root, "utf8"),
    );
  }

  private async readStatus(ctx: Context, ns: string): Promise<string> {
    const bytes = await ctx.stub.getState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ns, STATUS_META_ATTR]),
    );
    if (bytes === undefined || bytes.length === 0) {
      return STATUS_OPEN;
    }
    return Buffer.from(bytes).toString("utf8");
  }

  private async assertWritable(ctx: Context, ns: string): Promise<void> {
    const status = await this.readStatus(ctx, ns);
    if (status === STATUS_MIGRATED) {
      throw new Error(
        "namespace-migrated: this namespace is MIGRATED and refuses further writes (burn-on-source)",
      );
    }
    if (status === STATUS_FROZEN) {
      throw new Error(
        "namespace-frozen: this namespace is FROZEN at a migration snapshot and refuses writes",
      );
    }
  }
}
