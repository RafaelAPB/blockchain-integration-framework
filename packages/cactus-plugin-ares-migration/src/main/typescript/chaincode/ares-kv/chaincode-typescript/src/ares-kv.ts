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
 * The ares-kv chaincode: one TypeScript chaincode deployed per namespace,
 * implementing both roles of the migration (besu<->fabric evaluation):
 *
 *  KV store role  - a string-key/string-value namespace whose contract-
 *                   maintained Merkle root is refreshed on every write
 *                   (Put/Get/GetAll/GetRoot), plus a burn-on-source
 *                   Freeze() that marks the namespace MIGRATED and refuses
 *                   further writes.
 *  Escrow role    - the migration escrow: the contract in which the writers
 *                   stage the endorsed plan and through which the plan is
 *                   delivered by one commit (InitEscrow, Prepare, StoreBatch,
 *                   Approve, Commit, Claim). Staged state is never readable as
 *                   final state before the commit; the delivered state is
 *                   read through the escrow's own views, never from the
 *                   plain keys.
 *
 * The escrow applies the rules of escrow-rules.ts, the verbatim copy of the
 * protocol core's rules that the Solidity escrow implements as well:
 *
 *   InitEscrow  fixes the committee (the member identities), the quorum and
 *               the migration granularity, once, at deployment.
 *   Prepare     records that the calling member prepares the tuple (c*, d*,
 *               leafCount, depth); the first tuple that the quorum of
 *               distinct members prepares the escrow.
 *   Stage       verifies one plan transaction against the tree with root
 *               d* and stores it at its leaf index; a resubmission changes
 *               nothing. The form of the level packed.
 *   StageBatch  verifies one block of the plan, several transactions with
 *               one proof, against d*: at digest it stores the key and the
 *               leaf digest of each transaction, at packed digest one bit
 *               per leaf. The form of the levels digest and packed digest.
 *   Approve     records one approval of (c*, d*) per member identity.
 *   Commit      once the quorum is reached and every leaf of the plan is
 *               staged, makes the staged entries the final state (FinalGet,
 *               FinalGetAll); no work is done per entry.
 *   Claim       at packed digest, after the commit: verifies one transaction
 *               against d* and writes it as final; the call of its user.
 *
 * The delivered entries are enumerated in the order of the leaf indices,
 * whatever the order of the claims.
 *
 * Discipline violations are thrown as errors whose message starts with the
 * violation name of the rules (e.g. "staging-before-prepared: ..."), the name
 * the Solidity escrow reverts with, so callers map rejections precisely.
 *
 * Key layout inside one deployment's namespace:
 *   plain keys          - business KV entries of the KV-store role; these,
 *                         and only these, enter the KV Merkle tree.
 *   composite keys      - escrow staging and metadata; never part of the KV
 *                         tree.
 *   reserved plain keys - "ares.status", "ares.activations",
 *                         "ares.commitRecord", "ares.escrow": escrow
 *                         lifecycle state, filtered out of the KV tree.
 */

const STATUS_NAME = "ares.status";
const ACTIVATIONS_NAME = "ares.activations";
const COMMIT_RECORD_NAME = "ares.commitRecord";
const ESCROW_STATE_NAME = "ares.escrow";
const META_OBJECT_TYPE = "ares.meta";
const ROOT_META_ATTRIBUTE = "root";
const STAGED_OBJECT_TYPE = "ares.staged";
const CLAIMED_OBJECT_TYPE = "ares.claimed";
const KEY_LEAF_OBJECT_TYPE = "ares.keyLeaf";
const STATUS_OPEN = "OPEN";
const STATUS_MIGRATED = "MIGRATED";

@Info({
  title: "AresKV",
  description:
    "Ares migration KV namespace and escrow chaincode (besu<->fabric evaluation)",
})
export class AresKV extends Contract {
  constructor() {
    super();
  }

  // ---- KV store role -------------------------------------------------------

  /** Writes one key and rebuilds the namespace Merkle root. */
  @Transaction()
  @Returns("boolean")
  public async Put(ctx: Context, key: string, value: string): Promise<boolean> {
    await this.assertNotMigrated(ctx);
    if (key.length === 0) {
      throw new Error("invalid-entry: empty keys are not storable");
    }
    await ctx.stub.putState(key, Buffer.from(value, "utf8"));
    await this.refreshRoot(ctx);
    return true;
  }

  /** Reads one key (empty string when absent). */
  @Transaction(false)
  @Returns("string")
  public async Get(ctx: Context, key: string): Promise<string> {
    const bytes = await ctx.stub.getState(key);
    return bytes === undefined || bytes.length === 0
      ? ""
      : Buffer.from(bytes).toString("utf8");
  }

  /**
   * Returns every plain key/value entry plus the contract-maintained root:
   * `{"entries":{...},"root":"..."}`. Readers rebuild the tree locally and
   * must verify equality with `root` before signing a view.
   */
  @Transaction(false)
  @Returns("string")
  public async GetAll(ctx: Context): Promise<string> {
    const leaves = await this.plainLeaves(ctx);
    // Without a prototype: a key named like a member of Object.prototype
    // is an entry like any other.
    const entries: Record<string, string> = Object.create(null);
    for (const leaf of leaves) {
      entries[leaf.key] = leaf.value;
    }
    return JSON.stringify({ entries, root: merkleRootOf(leaves) });
  }

  /** The stored contract-maintained namespace Merkle root. */
  @Transaction(false)
  @Returns("string")
  public async GetRoot(ctx: Context): Promise<string> {
    const stored = await ctx.stub.getState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ROOT_META_ATTRIBUTE]),
    );
    return stored === undefined || stored.length === 0
      ? merkleRootOf(await this.plainLeaves(ctx))
      : Buffer.from(stored).toString("utf8");
  }

  /**
   * Burn-on-source: marks the namespace MIGRATED and refuses further writes.
   */
  @Transaction()
  @Returns("boolean")
  public async Freeze(ctx: Context): Promise<boolean> {
    if (await this.statusIs(ctx, STATUS_MIGRATED)) {
      throw new Error("already-migrated: namespace is already MIGRATED");
    }
    await ctx.stub.putState(STATUS_NAME, Buffer.from(STATUS_MIGRATED, "utf8"));
    return true;
  }

  /** Namespace lifecycle: OPEN or MIGRATED (post-freeze). */
  @Transaction(false)
  @Returns("string")
  public async Status(ctx: Context): Promise<string> {
    return (await this.statusIs(ctx, STATUS_MIGRATED))
      ? STATUS_MIGRATED
      : STATUS_OPEN;
  }

  // ---- Migration escrow role ----------------------------------------------

  /**
   * Fixes the approvers of the escrow: the client identities of the members
   * of the agreement record of the run, the only ones that may prepare and
   * approve (the escrow refuses any other as not a member), the quorum of
   * prepares that prepares the escrow and of approvals a commit needs, and
   * the migration granularity: what the escrow stores for each entry of the
   * plan, as "packed", "digest" or "packed-digest". Once, at deployment.
   */
  @Transaction()
  @Returns("boolean")
  public async InitEscrow(
    ctx: Context,
    membersJson: string,
    quorum: string,
    granularity: string,
    globalTimeoutHeight = "",
  ): Promise<boolean> {
    if (await this.escrowIsConfigured(ctx)) {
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
    await this.saveEscrow(ctx, state);
    return true;
  }

  /** The level the escrow stores, as InitEscrow named it. */
  @Transaction(false)
  @Returns("string")
  public async Granularity(ctx: Context): Promise<string> {
    return (await this.loadEscrow(ctx)).migrationGranularity;
  }

  /** The global timeout height delta_G configured at deployment. */
  @Transaction(false)
  @Returns("string")
  public async GlobalTimeout(ctx: Context): Promise<string> {
    return String((await this.loadEscrow(ctx)).globalTimeoutHeight);
  }

  /**
   * Records that the calling member prepares the tuple (c*, d*, leafCount,
   * depth), once per member and tuple. The first tuple that the quorum of
   * distinct members prepares the escrow; an prepare of another tuple counts
   * for nothing.
   */
  @Transaction()
  @Returns("boolean")
  public async Prepare(
    ctx: Context,
    cStar: string,
    dStar: string,
    leafCount: string,
    depth: string,
  ): Promise<boolean> {
    const member = ctx.clientIdentity.getID();
    const state = await this.loadEscrow(ctx);
    await this.apply(
      ctx,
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
   * Stores one aligned batch of the plan (from 1 entry upwards) with one
   * Merkle proof against P_root (`dStar`) at every granularity. Each staged
   * entry is persisted under its own composite key rather than rewriting one
   * blob.
   */
  @Transaction()
  @Returns("boolean")
  public async StoreBatch(
    ctx: Context,
    cStar: string,
    dStar: string,
    firstIndex: string,
    blockSize: string,
    blockRoot: string,
    entriesJson: string,
    proofJson: string,
  ): Promise<boolean> {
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
    const state = await this.loadEscrowSlice(ctx, indices, keys);
    await this.apply(
      ctx,
      storeBatchEscrow(keccak256Hashing, state, cStar, dStar, {
        firstIndex: first,
        blockSize: size,
        blockRoot,
        entries,
        proof: this.parseStringArray(proofJson, "proof"),
      }),
    );
    return true;
  }

  /**
   * At packed digest, after the commit: verifies one transaction of the plan
   * against the tree with root d* and writes it under its own composite key.
   */
  @Transaction()
  @Returns("boolean")
  public async Claim(
    ctx: Context,
    cStar: string,
    dStar: string,
    leafIndex: string,
    layer: string,
    key: string,
    value: string,
    proofJson: string,
  ): Promise<boolean> {
    const index = this.parseCount(leafIndex, "leafIndex");
    const state = await this.loadEscrowSlice(ctx, [index], [key], true);
    await this.apply(
      ctx,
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

  /** Records the approval of the prepared pair by the calling member, once. */
  @Transaction()
  @Returns("boolean")
  public async Approve(
    ctx: Context,
    cStar: string,
    dStar: string,
  ): Promise<boolean> {
    const member = ctx.clientIdentity.getID();
    const state = await this.loadEscrow(ctx);
    await this.apply(ctx, approveEscrow(state, cStar, dStar, member));
    return true;
  }

  /**
   * The single O(1) activation of the staged plan: once the quorum is reached
   * and every leaf of the plan is staged, the staged entries become the final
   * state and the commit is recorded. No work is done per entry.
   */
  @Transaction()
  @Returns("boolean")
  public async Commit(ctx: Context, currentHeight = ""): Promise<boolean> {
    const state = await this.loadEscrow(ctx);
    const height =
      currentHeight.length === 0
        ? undefined
        : this.parseCount(currentHeight, "currentHeight");
    const committed = commitEscrow(state, height);
    if (!committed.ok) {
      throw new Error(`${committed.violation}: the commit was refused`);
    }
    await ctx.stub.putState(
      COMMIT_RECORD_NAME,
      Buffer.from(JSON.stringify(committed.state.commit), "utf8"),
    );
    await ctx.stub.putState(ACTIVATIONS_NAME, Buffer.from("1", "utf8"));
    await this.apply(ctx, committed);
    return true;
  }

  /** Number of commit activations recorded (0 before commit, exactly 1 after). */
  @Transaction(false)
  @Returns("string")
  public async ActivationCount(ctx: Context): Promise<string> {
    const bytes = await ctx.stub.getState(ACTIVATIONS_NAME);
    return bytes === undefined || bytes.length === 0
      ? "0"
      : Buffer.from(bytes).toString("utf8");
  }

  /** Final (activated) state as `{"k":"v"}`, or "" before the commit. */
  @Transaction(false)
  @Returns("string")
  public async FinalGetAll(ctx: Context): Promise<string> {
    const meta = await this.loadEscrow(ctx);
    if (meta.phase !== "COMMITTED") {
      return "";
    }
    const state = await this.loadFullEscrow(ctx, meta);
    return JSON.stringify(deliveredState(state));
  }

  /** The final value of a key, or "" (until the commit, and when absent). O(1) composite-key lookup. */
  @Transaction(false)
  @Returns("string")
  public async FinalGet(ctx: Context, key: string): Promise<string> {
    const meta = await this.loadEscrow(ctx);
    if (meta.phase !== "COMMITTED" || key.length === 0) {
      return "";
    }
    const state = await this.loadEscrowSlice(
      ctx,
      [],
      [key],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    return stagedGet(keccak256Hashing, state, key) ?? "";
  }

  /** IMigratedState.finalHas: "true" once committed when `key` holds a final entry. */
  @Transaction(false)
  @Returns("string")
  public async FinalHas(ctx: Context, key: string): Promise<string> {
    const meta = await this.loadEscrow(ctx);
    if (meta.phase !== "COMMITTED" || key.length === 0) {
      return "false";
    }
    const state = await this.loadEscrowSlice(
      ctx,
      [],
      [key],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    return String(finalHas(keccak256Hashing, state, key));
  }

  /** IMigratedState.finalVerify: O(1) verification of `(key, layer, value)` against committed state. */
  @Transaction(false)
  @Returns("string")
  public async FinalVerify(
    ctx: Context,
    key: string,
    layer: string,
    value: string,
  ): Promise<string> {
    const meta = await this.loadEscrow(ctx);
    const layerNum = this.parseCount(layer, "layer");
    if (meta.phase !== "COMMITTED" || key.length === 0) {
      return "false";
    }
    const state = await this.loadEscrowSlice(
      ctx,
      [],
      [key],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    return String(finalVerify(keccak256Hashing, state, key, layerNum, value));
  }

  /**
   * The number of final entries: 0 until the commit; then the number of the
   * plan's transactions, or at packed digest the number the users claimed.
   */
  @Transaction(false)
  @Returns("string")
  public async FinalCount(ctx: Context): Promise<string> {
    const state = await this.loadEscrow(ctx);
    if (state.phase !== "COMMITTED") {
      return "0";
    }
    return String(
      state.migrationGranularity === "packed-digest"
        ? claimedCountOf(state)
        : state.leafCount,
    );
  }

  /**
   * The key of the final entry at a position: the leaf of that index at
   * packed and digest; at packed digest the claimed leaf of that rank among
   * the claimed leaves, in the order of their indices.
   */
  @Transaction(false)
  @Returns("string")
  public async FinalKeyAt(ctx: Context, position: string): Promise<string> {
    const meta = await this.loadEscrow(ctx);
    const at = this.parseCount(position, "position");
    if (meta.phase !== "COMMITTED") {
      throw new Error(`invalid-entry: no final entry at position ${position}`);
    }
    const state = await this.loadFullEscrow(ctx, meta);
    const entries = stagedInDeliveryOrder(state);
    if (at >= entries.length) {
      throw new Error(`invalid-entry: no final entry at position ${position}`);
    }
    return entries[at]?.key ?? "";
  }

  /** The value staged for a key, or "" (publicly checkable, never final before the commit). O(1) composite-key lookup. */
  @Transaction(false)
  @Returns("string")
  public async StagedGet(ctx: Context, key: string): Promise<string> {
    if (key.length === 0) {
      return "";
    }
    const meta = await this.loadEscrow(ctx);
    const state = await this.loadEscrowSlice(
      ctx,
      [],
      [key],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    return stagedGet(keccak256Hashing, state, key) ?? "";
  }

  /**
   * The entry a leaf holds as `{"layer","key","value"}`, or "": at digest the
   * value is the leaf digest; at packed digest nothing until the user claims.
   */
  @Transaction(false)
  @Returns("string")
  public async StagedEntry(ctx: Context, leafIndex: string): Promise<string> {
    const meta = await this.loadEscrow(ctx);
    const at = this.parseCount(leafIndex, "leafIndex");
    const state = await this.loadEscrowSlice(
      ctx,
      [at],
      [],
      meta.migrationGranularity === "packed-digest",
      meta,
    );
    const entry = state.staged[at] ?? state.claimed[at];
    return entry === undefined ? "" : JSON.stringify(entry);
  }

  /** The number of entries the users claimed; 0 under another granularity. */
  @Transaction(false)
  @Returns("string")
  public async ClaimedCount(ctx: Context): Promise<string> {
    return String(claimedCountOf(await this.loadEscrow(ctx)));
  }

  /** Whether the entry of a leaf was claimed. */
  @Transaction(false)
  @Returns("string")
  public async IsClaimed(ctx: Context, leafIndex: string): Promise<string> {
    const meta = await this.loadEscrow(ctx);
    const at = this.parseCount(leafIndex, "leafIndex");
    const state = await this.loadEscrowSlice(ctx, [at], [], true, meta);
    return String(isClaimed(state, at));
  }

  /** Whether the leaf at an index is staged. */
  @Transaction(false)
  @Returns("string")
  public async IsStaged(ctx: Context, leafIndex: string): Promise<string> {
    const meta = await this.loadEscrow(ctx);
    const at = this.parseCount(leafIndex, "leafIndex");
    const state = await this.loadEscrowSlice(ctx, [at], [], false, meta);
    return String(isStaged(state, at));
  }

  /** The members that prepared the tuple, as a JSON array; none when no member did. */
  @Transaction(false)
  @Returns("string")
  public async Preparers(
    ctx: Context,
    cStar: string,
    dStar: string,
    leafCount: string,
    depth: string,
  ): Promise<string> {
    const state = await this.loadEscrow(ctx);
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
  public async IsPrepared(ctx: Context): Promise<string> {
    return String((await this.loadEscrow(ctx)).phase === "PREPARED");
  }

  @Transaction(false)
  @Returns("string")
  public async IsCommitted(ctx: Context): Promise<string> {
    return String((await this.loadEscrow(ctx)).phase === "COMMITTED");
  }

  /** Number of staged leaves: with an entry, or with a bit at packed digest. */
  @Transaction(false)
  @Returns("string")
  public async StagedCount(ctx: Context): Promise<string> {
    return String(stagedCountOf(await this.loadEscrow(ctx)));
  }

  /** Whether every leaf of the plan is staged, i.e., the staged set is the plan. */
  @Transaction(false)
  @Returns("string")
  public async FullyStaged(ctx: Context): Promise<string> {
    return String(escrowFullyStaged(await this.loadEscrow(ctx)));
  }

  /** Number of distinct member approvals recorded. */
  @Transaction(false)
  @Returns("string")
  public async ApprovalCount(ctx: Context): Promise<string> {
    return String((await this.loadEscrow(ctx)).approvals.length);
  }

  /** The recorded commit, or "" when the escrow never committed. */
  @Transaction(false)
  @Returns("string")
  public async GetCommitRecord(ctx: Context): Promise<string> {
    const bytes = await ctx.stub.getState(COMMIT_RECORD_NAME);
    return bytes === undefined || bytes.length === 0
      ? ""
      : Buffer.from(bytes).toString("utf8");
  }

  /** The escrow state as JSON (committee, prepares, staged entries, approvals). */
  @Transaction(false)
  @Returns("string")
  public async EscrowStateJson(ctx: Context): Promise<string> {
    return JSON.stringify(await this.loadFullEscrow(ctx));
  }

  // ---- Internals -----------------------------------------------------------

  /** Loads O(1) escrow header metadata (without per-leaf composite entries). */
  private async loadEscrow(ctx: Context): Promise<EscrowState> {
    const bytes = await ctx.stub.getState(ESCROW_STATE_NAME);
    if (bytes === undefined || bytes.length === 0) {
      throw new Error(
        "staging-before-prepared: the escrow is not configured; InitEscrow fixes the committee at deployment",
      );
    }
    return JSON.parse(Buffer.from(bytes).toString("utf8")) as EscrowState;
  }

  /**
   * Hydrates only the composite keys needed for a single Stage, StageBatch,
   * Claim, FinalGet, StagedGet, IsStaged, IsClaimed, or StagedEntry call.
   */
  private async loadEscrowSlice(
    ctx: Context,
    indices: readonly number[],
    keys: readonly string[],
    withClaimed = false,
    preloaded?: EscrowState,
  ): Promise<EscrowState> {
    const meta = preloaded ?? (await this.loadEscrow(ctx));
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
        ctx.stub.createCompositeKey(KEY_LEAF_OBJECT_TYPE, [keyId]),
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
        ctx.stub.createCompositeKey(STAGED_OBJECT_TYPE, [String(idx)]),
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
          ctx.stub.createCompositeKey(CLAIMED_OBJECT_TYPE, [String(idx)]),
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

  /** Reconstructs the complete EscrowState across all leaf indices for bulk views. */
  private async loadFullEscrow(
    ctx: Context,
    preloaded?: EscrowState,
  ): Promise<EscrowState> {
    const meta = preloaded ?? (await this.loadEscrow(ctx));
    const indices = Array.from({ length: meta.leafCount }, (_, idx) => idx);
    const slice = await this.loadEscrowSlice(ctx, indices, [], true, meta);
    const keyLeaf: Record<string, number> = {};
    for (const [idx, entry] of Object.entries(slice.staged)) {
      keyLeaf[keyIdOf(keccak256Hashing, entry.key)] = Number(idx);
    }
    for (const [idx, entry] of Object.entries(slice.claimed)) {
      keyLeaf[keyIdOf(keccak256Hashing, entry.key)] = Number(idx);
    }
    return { ...slice, keyLeaf };
  }

  private async escrowIsConfigured(ctx: Context): Promise<boolean> {
    const bytes = await ctx.stub.getState(ESCROW_STATE_NAME);
    return bytes !== undefined && bytes.length > 0;
  }

  private async saveEscrow(ctx: Context, state: EscrowState): Promise<void> {
    for (const [idx, entry] of Object.entries(state.staged)) {
      await ctx.stub.putState(
        ctx.stub.createCompositeKey(STAGED_OBJECT_TYPE, [idx]),
        Buffer.from(JSON.stringify(entry), "utf8"),
      );
    }
    for (const [idx, flag] of Object.entries(state.stagedLeaves)) {
      if (flag) {
        await ctx.stub.putState(
          ctx.stub.createCompositeKey(STAGED_OBJECT_TYPE, [idx]),
          Buffer.from("1", "utf8"),
        );
      }
    }
    for (const [idx, entry] of Object.entries(state.claimed)) {
      await ctx.stub.putState(
        ctx.stub.createCompositeKey(CLAIMED_OBJECT_TYPE, [idx]),
        Buffer.from(JSON.stringify(entry), "utf8"),
      );
    }
    for (const [keyId, idx] of Object.entries(state.keyLeaf)) {
      await ctx.stub.putState(
        ctx.stub.createCompositeKey(KEY_LEAF_OBJECT_TYPE, [keyId]),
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
      ESCROW_STATE_NAME,
      Buffer.from(JSON.stringify(header), "utf8"),
    );
  }

  /** Stores the state of an accepted call; throws the name of a refused one. */
  private async apply(ctx: Context, result: EscrowResult): Promise<void> {
    if (!result.ok) {
      throw new Error(`${result.violation}: the call was refused`);
    }
    if (result.changed) {
      await this.saveEscrow(ctx, result.state);
    }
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

  /**
   * Whether a state key is composite-key encoded (escrow staging / metadata).
   * Fabric encodes composite keys with the minimum unicode rune as prefix
   * and separator; business keys of the plain-KV model never contain it.
   */
  private isCompositeKey(key: string): boolean {
    return key.codePointAt(0) === 0;
  }

  /**
   * Plain (non-composite, non-reserved) leaves of the namespace: exactly the
   * entries the KV Merkle tree commits (and, in an escrow deployment, the
   * post-commit live state).
   */
  private async plainLeaves(
    ctx: Context,
  ): Promise<Array<{ key: string; value: string }>> {
    const reserved = new Set([
      STATUS_NAME,
      ACTIVATIONS_NAME,
      COMMIT_RECORD_NAME,
      ESCROW_STATE_NAME,
    ]);
    const leaves: Array<{ key: string; value: string }> = [];
    const iterator = await ctx.stub.getStateByRange("", "");
    let result = await iterator.next();
    while (!result.done) {
      const key = result.value.key;
      if (!this.isCompositeKey(key) && !reserved.has(key)) {
        leaves.push({
          key,
          value: Buffer.from(result.value.value).toString("utf8"),
        });
      }
      result = await iterator.next();
    }
    return leaves;
  }

  private async statusIs(ctx: Context, status: string): Promise<boolean> {
    const bytes = await ctx.stub.getState(STATUS_NAME);
    return (
      bytes !== undefined && Buffer.from(bytes).toString("utf8") === status
    );
  }

  private async assertNotMigrated(ctx: Context): Promise<void> {
    if (await this.statusIs(ctx, STATUS_MIGRATED)) {
      throw new Error(
        "namespace-migrated: this namespace is MIGRATED and refuses further writes (burn-on-source)",
      );
    }
  }

  /**
   * Recomputes and stores the namespace root under a metadata composite key
   * (composite keys never enter the tree, so the commitment stays a fixed
   * point). Rebuilding is O(n) per write: an accepted MVP cost for the
   * evaluation's namespace sizes. TODO-MVP: incremental updates if needed.
   */
  private async refreshRoot(ctx: Context): Promise<void> {
    const root = merkleRootOf(await this.plainLeaves(ctx));
    await ctx.stub.putState(
      ctx.stub.createCompositeKey(META_OBJECT_TYPE, [ROOT_META_ATTRIBUTE]),
      Buffer.from(root, "utf8"),
    );
  }
}
