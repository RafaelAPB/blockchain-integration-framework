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
import {
  EscrowResult,
  EscrowState,
  approveEscrow,
  armEscrow,
  armsOf,
  commitEscrow,
  createEscrow,
  deliveredState,
  escrowFullyStaged,
  isStaged,
  stageEscrow,
  stagedGet,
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
 *                   delivered by one commit (InitEscrow, Arm, Stage,
 *                   Approve, Commit). Staged state is never readable as
 *                   final state before the commit; the delivered state is
 *                   read through the escrow's own views, never from the
 *                   plain keys.
 *
 * The escrow applies the rules of escrow-rules.ts, the verbatim copy of the
 * protocol core's rules that the Solidity escrow implements as well:
 *
 *   InitEscrow  fixes the committee (the member identities) and the quorum;
 *               once, at deployment.
 *   Arm         records that the calling member arms the tuple (c*, d*,
 *               leafCount, depth); the first tuple that the quorum of
 *               distinct members arms arms the escrow.
 *   Stage       verifies one plan transaction against the tree with root
 *               d* and stores it at its leaf index; a resubmission changes
 *               nothing.
 *   Approve     records one approval of (c*, d*) per member identity.
 *   Commit      once the quorum is reached and every leaf of the plan is
 *               staged, makes the staged entries the final state (FinalGet,
 *               FinalGetAll); no work is done per entry.
 *
 * Discipline violations are thrown as errors whose message starts with the
 * violation name of the rules (e.g. "staging-before-armed: ..."), the name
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
      : bytes.toString("utf8");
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
      : stored.toString("utf8");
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
   * Fixes the committee of the escrow, i.e., the client identities of the
   * members that may approve, and the quorum of approvals a commit needs.
   * Once, at deployment.
   */
  @Transaction()
  @Returns("boolean")
  public async InitEscrow(
    ctx: Context,
    membersJson: string,
    quorum: string,
  ): Promise<boolean> {
    if (await this.escrowIsConfigured(ctx)) {
      throw new Error(
        "escrow-already-configured: the committee and the quorum are fixed once, at deployment",
      );
    }
    const state = createEscrow(
      this.parseStringArray(membersJson, "members"),
      this.parseCount(quorum, "quorum"),
    );
    if (typeof state === "string") {
      throw new Error(
        "invalid-committee: the committee needs distinct members and a quorum between one and all",
      );
    }
    await this.saveEscrow(ctx, state);
    return true;
  }

  /**
   * Records that the calling member arms the tuple (c*, d*, leafCount,
   * depth), once per member and tuple. The first tuple that the quorum of
   * distinct members arms arms the escrow; an arm of another tuple counts
   * for nothing.
   */
  @Transaction()
  @Returns("boolean")
  public async Arm(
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
      armEscrow(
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
   * Stages one transaction of the plan after verifying that its leaf is the
   * one at `leafIndex` of the tree with root d*, and stores it. A
   * resubmission of the same transaction changes nothing.
   */
  @Transaction()
  @Returns("boolean")
  public async Stage(
    ctx: Context,
    cStar: string,
    dStar: string,
    leafIndex: string,
    layer: string,
    key: string,
    value: string,
    proofJson: string,
  ): Promise<boolean> {
    const state = await this.loadEscrow(ctx);
    await this.apply(
      ctx,
      stageEscrow(
        keccak256Hashing,
        state,
        cStar,
        dStar,
        this.parseCount(leafIndex, "leafIndex"),
        { layer: this.parseCount(layer, "layer"), key, value },
        this.parseStringArray(proofJson, "proof"),
      ),
    );
    return true;
  }

  /** Records the approval of the armed pair by the calling member, once. */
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
   * The single activation of the staged plan: once the quorum is reached and
   * every leaf of the plan is staged, the staged entries become the final
   * state and the commit is recorded. No work is done per entry.
   */
  @Transaction()
  @Returns("boolean")
  public async Commit(ctx: Context): Promise<boolean> {
    const state = await this.loadEscrow(ctx);
    const committed = commitEscrow(state);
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
      : bytes.toString("utf8");
  }

  /** Final (activated) state as `{"k":"v"}`, or "" before the commit. */
  @Transaction(false)
  @Returns("string")
  public async FinalGetAll(ctx: Context): Promise<string> {
    const state = await this.loadEscrow(ctx);
    return state.phase === "COMMITTED"
      ? JSON.stringify(deliveredState(state))
      : "";
  }

  /** The final value of a key, or "" (until the commit, and when absent). */
  @Transaction(false)
  @Returns("string")
  public async FinalGet(ctx: Context, key: string): Promise<string> {
    const state = await this.loadEscrow(ctx);
    return state.phase === "COMMITTED"
      ? stagedGet(keccak256Hashing, state, key) ?? ""
      : "";
  }

  /** The number of final entries: 0 until the commit. */
  @Transaction(false)
  @Returns("string")
  public async FinalCount(ctx: Context): Promise<string> {
    const state = await this.loadEscrow(ctx);
    return String(state.phase === "COMMITTED" ? state.leafCount : 0);
  }

  /** The key of the final entry at a leaf index, in the order of the leaf indices. */
  @Transaction(false)
  @Returns("string")
  public async FinalKeyAt(ctx: Context, leafIndex: string): Promise<string> {
    const state = await this.loadEscrow(ctx);
    const entry = state.staged[this.parseCount(leafIndex, "leafIndex")];
    if (state.phase !== "COMMITTED" || entry === undefined) {
      throw new Error(
        `invalid-entry: no final entry at leaf index ${leafIndex}`,
      );
    }
    return entry.key;
  }

  /** The value staged for a key, or "" (publicly checkable, never final before the commit). */
  @Transaction(false)
  @Returns("string")
  public async StagedGet(ctx: Context, key: string): Promise<string> {
    return stagedGet(keccak256Hashing, await this.loadEscrow(ctx), key) ?? "";
  }

  /** The staged transaction at a leaf as `{"layer","key","value"}`, or "". */
  @Transaction(false)
  @Returns("string")
  public async StagedEntry(ctx: Context, leafIndex: string): Promise<string> {
    const state = await this.loadEscrow(ctx);
    const entry = state.staged[this.parseCount(leafIndex, "leafIndex")];
    return entry === undefined ? "" : JSON.stringify(entry);
  }

  /** Whether the leaf at an index is staged. */
  @Transaction(false)
  @Returns("string")
  public async IsStaged(ctx: Context, leafIndex: string): Promise<string> {
    return String(
      isStaged(
        await this.loadEscrow(ctx),
        this.parseCount(leafIndex, "leafIndex"),
      ),
    );
  }

  /** The members that armed the tuple, as a JSON array; none when no member did. */
  @Transaction(false)
  @Returns("string")
  public async Arms(
    ctx: Context,
    cStar: string,
    dStar: string,
    leafCount: string,
    depth: string,
  ): Promise<string> {
    const state = await this.loadEscrow(ctx);
    return JSON.stringify(
      armsOf(keccak256Hashing, state, {
        cStar,
        dStar,
        leafCount: this.parseCount(leafCount, "leafCount"),
        depth: this.parseCount(depth, "depth"),
      }),
    );
  }

  @Transaction(false)
  @Returns("string")
  public async IsArmed(ctx: Context): Promise<string> {
    return String((await this.loadEscrow(ctx)).phase === "ARMED");
  }

  @Transaction(false)
  @Returns("string")
  public async IsCommitted(ctx: Context): Promise<string> {
    return String((await this.loadEscrow(ctx)).phase === "COMMITTED");
  }

  /** Number of staged transactions, by leaf index (publicly checkable). */
  @Transaction(false)
  @Returns("string")
  public async StagedCount(ctx: Context): Promise<string> {
    return String(Object.keys((await this.loadEscrow(ctx)).staged).length);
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
      : bytes.toString("utf8");
  }

  /** The escrow state as JSON (committee, arms, staged entries, approvals). */
  @Transaction(false)
  @Returns("string")
  public async EscrowStateJson(ctx: Context): Promise<string> {
    return JSON.stringify(await this.loadEscrow(ctx));
  }

  // ---- Internals -----------------------------------------------------------

  private async loadEscrow(ctx: Context): Promise<EscrowState> {
    const bytes = await ctx.stub.getState(ESCROW_STATE_NAME);
    if (bytes === undefined || bytes.length === 0) {
      throw new Error(
        "staging-before-armed: the escrow is not configured; InitEscrow fixes the committee at deployment",
      );
    }
    return JSON.parse(bytes.toString("utf8")) as EscrowState;
  }

  private async escrowIsConfigured(ctx: Context): Promise<boolean> {
    const bytes = await ctx.stub.getState(ESCROW_STATE_NAME);
    return bytes !== undefined && bytes.length > 0;
  }

  private async saveEscrow(ctx: Context, state: EscrowState): Promise<void> {
    await ctx.stub.putState(
      ESCROW_STATE_NAME,
      Buffer.from(JSON.stringify(state), "utf8"),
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
          value: result.value.value.toString("utf8"),
        });
      }
      result = await iterator.next();
    }
    return leaves;
  }

  private async statusIs(ctx: Context, status: string): Promise<boolean> {
    const bytes = await ctx.stub.getState(STATUS_NAME);
    return bytes !== undefined && bytes.toString("utf8") === status;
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
