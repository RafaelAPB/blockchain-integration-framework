/*
 * Migration plan and checkpoints (Protocol Migration; I6).
 *
 * The plan groups the consolidated view into DAG layers of independent
 * transactions. Under the migration granularity "packed" (the default) the
 * final state of each key is written once and keys are mutually
 * independent, so each layer carries one write and layers execute in key
 * order. A transaction writes the value of a source key under the key the
 * identity map id of the configuration maps it to. Under "digest" and
 * "packed-digest" the same transactions are staged by blocks with one
 * proof per block. At digest a transaction holds the digest of the value
 * in place of the value: the value does not reach the target, and the
 * escrow computes each leaf from what it stores, so that the identifier of
 * a key is bound to the leaf stored under it. Under "full" the causal
 * history of each key would be replayed; the mock source keeps only final
 * state, so "full" is not implemented (documented limitation/roadmap).
 *
 * The plan digest d* (plan-digest.ts) is the Merkle root over the leaves of
 * the plan's transactions, sorted as bytes: it commits to the set of the
 * transactions, not to their order. buildPlanWithDigest derives the plan
 * and its tree together, so the driver and the judge compose them the same
 * way.
 *
 * The plan is staged in batches, one write to the escrow each: a layer at
 * packed (one transaction per entry), and at digest and packed digest a
 * block of the plan tree (several entries with one proof), the largest
 * aligned one at each step up to the batch size of the configuration.
 * After each confirmed batch a checkpoint is recorded, each from the one
 * before it and from the batch it closes:
 *   checkpoint_i = digest({ previous: P, batch: B_i })
 * where B_i is the digest of the batch and P is c* for the first batch and
 * checkpoint_(i-1) after (I6: checkpoint integrity). A checkpoint
 * commits to c*, to the order of the batches up to its own and to each of
 * their digests: a batch that is reordered, dropped or replaced changes
 * every checkpoint from it on. They are audit evidence; this driver does
 * not implement crash recovery.
 */

import {
  AresConfig,
  MigrationGranularity,
  batchSizeOf,
  configuredGranularityOf,
  targetKeyOf,
  validateApplicationScope,
  validateIdentityMap,
} from "../protocol/ares-cfg";
import { ConsolidatedView, migratedEntriesOf } from "../views/merge";
import { entryMatchesPolicy } from "../views/ledger-reader";
import { keccak256Hex } from "../cryptography/canonical";
import {
  Hashing,
  PlanTransaction,
  PlanTree,
  StagedPlanTransaction,
  buildPlanTree,
  planBlock,
  planBlockSize,
  planBodyHex,
  planLeafHash,
} from "./plan-digest";
import { keccak256Hashing } from "../cryptography/hashing";
import {
  EscrowGranularity,
  StagedPlanBatch,
  singleEntryBatch,
} from "./escrow-rules";
import type { ITargetBatchLimits, ITargetLedger } from "./target-ledger";

/**
 * The digest of a value, as text: `0x` and 64 hex digits, the keccak-256 of
 * the UTF-8 bytes of the value. It is what a plan transaction holds as its
 * value at digest.
 */
export function digestOfValue(hashing: Hashing, value: string): string {
  const digest = hashing.keccak256([
    new Uint8Array(Buffer.from(value, "utf8")),
  ]);
  return `0x${Buffer.from(digest).toString("hex")}`;
}

/**
 * The body of the transaction that writes `value` under `key` at `layer`
 * under a granularity: the key and the value at packed and packed digest,
 * where the escrow verifies and stores the value; the key and the digest of
 * the value at digest, where the escrow stores a digest and never sees the
 * value. A plan, its tree and the leaves the escrow computes all read the
 * body through this one function.
 */
export function planTransactionOf(
  hashing: Hashing,
  layer: number,
  key: string,
  value: string,
  granularity: MigrationGranularity,
): PlanTransaction {
  return {
    layer,
    key,
    value: granularity === "digest" ? digestOfValue(hashing, value) : value,
  };
}

/** One DAG layer of the migration plan. */
export interface PlanLayer {
  readonly index: number;
  /** The transactions of the layer; each carries the layer's index. */
  readonly transactions: readonly PlanTransaction[];
  /** digest(L): the layer's commitment. */
  readonly layerDigest: string;
}

/** Typed failure of migration planning (fail-closed public entry point). */
export class AresPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresPlanError";
  }
}

/** The plan with its digest: the layers, their transactions, and the tree whose root is d*. */
export interface MigrationPlan {
  readonly layers: readonly PlanLayer[];
  /** Every transaction of the plan, layer by layer in plan order. */
  readonly transactions: readonly PlanTransaction[];
  /** d*, the depth of its tree, and each transaction's leaf index and proof. */
  readonly tree: PlanTree;
}

/**
 * The checkpoint of a batch (I6): the digest of the checkpoint
 * before it and of the digest of the batch. The first batch of a plan
 * follows c* alone. One hash a batch, whatever the batch's place in the
 * plan.
 */
export function checkpointDigest(
  previousCheckpoint: string,
  batchDigest: string,
): string {
  return keccak256Hex({
    previous: previousCheckpoint,
    batch: batchDigest,
  });
}

function layerDigestOf(
  index: number,
  transactions: readonly PlanTransaction[],
): string {
  // The layer's commitment is over its writes; the layer index is the
  // commitment's own field.
  return keccak256Hex({
    kind: "plan-layer",
    index,
    entries: transactions.map(({ key, value }) => ({ key, value })),
  });
}

/**
 * The key a source key is written under on the target: its image by the
 * identity map id of the configuration, itself when the map does not name
 * it. A key named like a member of Object.prototype is mapped only when the
 * map holds it as its own entry.
 */
export { targetKeyOf };

/**
 * Plan(view*, D, l, id) for the mock: one singleton layer per key of the
 * consolidated view, in sorted order (maximal parallelism potential,
 * deterministic order). Each transaction writes its key under the identity
 * map: the value of a source key lands on the target under the key id maps
 * it to.
 */
export function buildMigrationPlan(
  view: ConsolidatedView,
  cfg: AresConfig,
): readonly PlanLayer[] {
  const granularity = configuredGranularityOf(cfg);
  if (granularity === "full") {
    throw new AresPlanError(
      "migrationGranularity full is not implemented by the plan: no history is replayed",
    );
  }
  validateApplicationScope(cfg);
  validateIdentityMap(cfg);
  const scope = new Set(cfg.scope);
  for (const entry of view.entries) {
    if (!scope.has(entry.key) || !entryMatchesPolicy(cfg, entry)) {
      throw new AresPlanError(
        `entry ${entry.key} does not match the endorsed scope and domain policy`,
      );
    }
  }
  const materialized = migratedEntriesOf(view);
  if (materialized.length === 0) {
    throw new AresPlanError(
      "no migrated values: the escrow does not support an empty plan (including an all-reference scope)",
    );
  }
  const layers: PlanLayer[] = [];
  materialized.forEach((entry, index) => {
    const transactions: PlanTransaction[] = [
      planTransactionOf(
        keccak256Hashing,
        index,
        targetKeyOf(cfg, entry.key),
        entry.value,
        granularity,
      ),
    ];
    layers.push({
      index,
      transactions,
      layerDigest: layerDigestOf(index, transactions),
    });
  });
  return layers;
}

/**
 * Plan(view*, cfg) with its digest: the layers of buildMigrationPlan, their
 * transactions, and the tree of those transactions (buildPlanTree), whose
 * root is d*.
 */
export function buildPlanWithDigest(
  view: ConsolidatedView,
  cfg: AresConfig,
): MigrationPlan {
  const layers = buildMigrationPlan(view, cfg);
  const transactions = layers.flatMap((layer) => layer.transactions);
  return {
    layers,
    transactions,
    tree: buildPlanTree(keccak256Hashing, transactions),
  };
}

/**
 * One batch of the plan: what the writers submit in one write to the escrow,
 * and what a checkpoint follows. At packed a batch is a layer, one
 * transaction per entry; at digest and packed digest it is a block of the
 * plan tree, several entries with one proof. `digest` is what the checkpoint
 * of the batch names, and `index` numbers the batches from the first.
 */
export type StagingUnit =
  | {
      readonly kind: "layer";
      readonly index: number;
      readonly digest: string;
      readonly layer: PlanLayer;
    }
  | {
      readonly kind: "block";
      readonly index: number;
      readonly digest: string;
      readonly batch: StagedPlanBatch;
    };

/**
 * The batches of a plan in staging order: its layers in plan order at
 * packed; at digest and packed digest, from the first leaf, the largest
 * block that is aligned and complete and holds at most the batch size of
 * the configuration. A block carries the body of each of its transactions
 * at digest, and its root and its proof only at packed digest.
 */
/**
 * The batches of a plan in staging order across all granularities (`packed`,
 * `digest`, `packed-digest`): from the first leaf, the largest aligned
 * power-of-two block holding at most `batchSizeOf(cfg)` entries. A batch
 * carries the body of each of its transactions at `packed` and `digest`, and
 * its root and proof only at `packed-digest`.
 */
export function stagingUnitsOf(
  plan: MigrationPlan,
  cfg: Pick<
    AresConfig,
    "migrationGranularity" | "batchSize" | "stageBatchSize"
  >,
): readonly StagingUnit[] {
  const granularity = configuredGranularityOf(cfg);
  if (granularity === "full") {
    throw new AresPlanError(
      "migrationGranularity full is not implemented by the plan: no history is replayed",
    );
  }
  const maxSize = batchSizeOf(cfg);
  const withBodies = granularity === "packed" || granularity === "digest";
  const units: StagingUnit[] = [];
  for (let firstIndex = 0; firstIndex < plan.tree.leafCount; ) {
    const blockSize = planBlockSize(plan.tree.leafCount, firstIndex, maxSize);
    const block = planBlock(plan.tree, firstIndex, blockSize);
    const transactions = plan.tree.transactions.slice(
      firstIndex,
      firstIndex + blockSize,
    );
    units.push({
      kind: "block",
      index: units.length,
      digest: block.blockRoot,
      batch: {
        ...block,
        entries: withBodies
          ? transactions.map((transaction) => planBodyHex(transaction))
          : [],
      },
    });
    firstIndex += blockSize;
  }
  return units;
}

/** Exact ABI-encoded calldata byte length of `storeBatch(cStar, dStar, batch)`. */
export function estimateBatchCalldataBytes(batch: StagedPlanBatch): number {
  let entriesBytes = 32 + 32 * batch.entries.length;
  for (const hex of batch.entries) {
    const rawLen = Math.max(0, Math.floor((hex.length - 2) / 2));
    entriesBytes += 32 + Math.ceil(rawLen / 32) * 32;
  }
  const proofBytes = 32 + 32 * batch.proof.length;
  return 4 + 7 * 32 + entriesBytes + proofBytes;
}

/**
 * Conservative upper-bound gas estimate for `storeBatch` on an EVM target,
 * used for target-limit checks (EIP-7825 16,777,216 gas cap and block gas
 * limit) and for the off-chain batch planner (`plan-batches.ts`).
 */
export function estimateBatchGas(
  batch: StagedPlanBatch,
  granularity: EscrowGranularity,
): number {
  const calldataBytes = estimateBatchCalldataBytes(batch);
  const baseAndProof = 26_000 + calldataBytes * 12 + 750 * batch.proof.length;
  if (granularity === "packed-digest") {
    return baseAndProof + 22_100 * batch.blockSize + 5_000;
  }
  if (granularity === "digest") {
    return baseAndProof + 164_000 * batch.blockSize;
  }
  let bodyGas = 0;
  for (const hex of batch.entries) {
    const rawLen = Math.max(0, Math.floor((hex.length - 2) / 2));
    const valueBytes = Math.max(0, rawLen - 8);
    const valueSlots = Math.max(1, Math.ceil(valueBytes / 32));
    bodyGas += 164_000 + valueSlots * 22_100;
  }
  return baseAndProof + bodyGas;
}

/** Checks whether `batch` exceeds `limits` (gas or wire bytes). */
export function batchExceedsTargetLimits(
  batch: StagedPlanBatch,
  granularity: EscrowGranularity,
  limits?: ITargetBatchLimits,
): { readonly exceeds: boolean; readonly reason?: string } {
  if (limits === undefined) {
    return { exceeds: false };
  }
  const calldataBytes = estimateBatchCalldataBytes(batch);
  if (limits.maxTxBytes !== undefined && calldataBytes > limits.maxTxBytes) {
    return {
      exceeds: true,
      reason: `batch [${batch.firstIndex}, +${batch.blockSize}) calldata ${calldataBytes} B exceeds maxTxBytes ${limits.maxTxBytes} B`,
    };
  }
  const gas = estimateBatchGas(batch, granularity);
  const effectiveGasCap =
    limits.maxTxGas !== undefined && limits.blockGasLimit !== undefined
      ? Math.min(limits.maxTxGas, limits.blockGasLimit)
      : limits.maxTxGas ?? limits.blockGasLimit;
  if (effectiveGasCap !== undefined && gas > effectiveGasCap) {
    return {
      exceeds: true,
      reason: `batch [${batch.firstIndex}, +${batch.blockSize}) estimated gas ${gas} exceeds target limit ${effectiveGasCap}`,
    };
  }
  return { exceeds: false };
}

/**
 * Checks before `bindPlan` whether any single entry (`b = 1`) exceeds target
 * limits, in which case the run cannot stage that entry even after halving
 * down to 1 and must abort before `bindPlan` naming nobody (A4, item 10).
 */
export function singleEntryExceedsTargetLimits(
  plan: MigrationPlan,
  granularity: EscrowGranularity,
  limits?: ITargetBatchLimits,
): string | null {
  if (limits === undefined) {
    return null;
  }
  for (let i = 0; i < plan.tree.transactions.length; i += 1) {
    const tx = plan.tree.transactions[i];
    const single = singleEntryBatch(
      keccak256Hashing,
      tx,
      tx.index,
      tx.proof,
      granularity,
    );
    const check = batchExceedsTargetLimits(single, granularity, limits);
    if (check.exceeds) {
      return `entry ${tx.key} (leaf ${tx.index}) exceeds target limits at batchSize=1: ${check.reason ?? "limit exceeded"}`;
    }
  }
  return null;
}

/**
 * Splits an aligned `batch` recursively into aligned halves (`b/2, b/2`) down
 * to `1` whenever it exceeds `limits`.
 */
export function splitBatchForTargetLimits(
  plan: MigrationPlan,
  granularity: EscrowGranularity,
  batch: StagedPlanBatch,
  limits?: ITargetBatchLimits,
): readonly StagedPlanBatch[] {
  const check = batchExceedsTargetLimits(batch, granularity, limits);
  if (!check.exceeds || batch.blockSize <= 1) {
    return [batch];
  }
  const half = batch.blockSize >> 1;
  const withBodies = granularity === "packed" || granularity === "digest";
  const makeHalf = (start: number): StagedPlanBatch => {
    const sub = planBlock(plan.tree, start, half);
    const txs = plan.tree.transactions.slice(start, start + half);
    return {
      ...sub,
      entries: withBodies ? txs.map((tx) => planBodyHex(tx)) : [],
    };
  };
  return [
    ...splitBatchForTargetLimits(
      plan,
      granularity,
      makeHalf(batch.firstIndex),
      limits,
    ),
    ...splitBatchForTargetLimits(
      plan,
      granularity,
      makeHalf(batch.firstIndex + half),
      limits,
    ),
  ];
}

/** Options for the open batch-storage procedure `storeBatch` (steps 3.2–3.3). */
export interface StoreBatchOptions {
  readonly targetLedger: ITargetLedger;
  readonly cStarLabel: string;
  readonly dStarLabel: string;
  readonly plan: MigrationPlan;
  readonly unit: StagingUnit;
  readonly granularity?: EscrowGranularity;
  readonly targetLimits?: ITargetBatchLimits;
  /** Default true; set false in raw batch-size sweeps to test undivided batches. */
  readonly allowBatchHalving?: boolean;
  /** Optional caller/relayer identifier for receipt telemetry. */
  readonly callerId?: string;
  /** Optional fault-injection seam for per-leaf writes. */
  readonly writer?: (
    transaction: StagedPlanTransaction,
  ) => StagedPlanTransaction | null;
  /** Optional fault-injection seam for batched block writes. */
  readonly batchWriter?: (batch: StagedPlanBatch) => StagedPlanBatch | null;
}

/** @deprecated Alias for {@link StoreBatchOptions}. */
export type ApplyBatchOptions = StoreBatchOptions;

/**
 * Open batch-storage procedure (`storeBatch`, Protocol 3 step 3.2):
 * callable by the leader, any committee member taking over after `delta_W`,
 * or any unauthenticated external caller holding the plan and its proofs.
 * Automatically halves aligned blocks that exceed target transaction/block
 * limits down to `1` unless `allowBatchHalving === false`.
 */
export async function storeBatch(
  options: StoreBatchOptions,
): Promise<readonly StagedPlanTransaction[]> {
  const {
    targetLedger,
    cStarLabel,
    dStarLabel,
    plan,
    unit,
    granularity = "packed",
    targetLimits,
    allowBatchHalving = true,
    callerId,
    writer,
    batchWriter,
  } = options;
  if (unit.kind === "layer") {
    const inTree = new Map(
      plan.tree.transactions.map((tx) => [
        JSON.stringify([tx.layer, tx.key, tx.value]),
        tx,
      ]),
    );
    const leaves: StagedPlanTransaction[] = [];
    for (const tx of unit.layer.transactions) {
      const asPlanned = inTree.get(
        JSON.stringify([tx.layer, tx.key, tx.value]),
      );
      if (asPlanned === undefined) {
        throw new AresPlanError(
          `storeBatch: plan tree misses transaction of layer ${unit.layer.index}`,
        );
      }
      leaves.push(asPlanned);
      const staged = writer === undefined ? asPlanned : writer(asPlanned);
      if (staged !== null) {
        await targetLedger.storeBatch(
          cStarLabel,
          dStarLabel,
          singleEntryBatch(
            keccak256Hashing,
            staged,
            staged.index,
            staged.proof,
            granularity,
          ),
          callerId,
        );
      }
    }
    return leaves;
  }
  const asPlanned = unit.batch;
  const leaves = plan.tree.transactions.slice(
    asPlanned.firstIndex,
    asPlanned.firstIndex + asPlanned.blockSize,
  );
  if (writer !== undefined) {
    const transformed = leaves.map((leaf) => writer(leaf));
    const unchanged = transformed.every(
      (candidate, idx) => candidate === leaves[idx],
    );
    if (!unchanged) {
      for (const candidate of transformed) {
        if (candidate !== null) {
          await targetLedger.storeBatch(
            cStarLabel,
            dStarLabel,
            singleEntryBatch(
              keccak256Hashing,
              candidate,
              candidate.index,
              candidate.proof,
              granularity,
            ),
            callerId,
          );
        }
      }
      return leaves;
    }
  }
  if (batchWriter !== undefined) {
    const staged = batchWriter(asPlanned);
    if (staged !== null) {
      await targetLedger.storeBatch(cStarLabel, dStarLabel, staged, callerId);
    }
    return leaves;
  }
  const subBatches = allowBatchHalving
    ? splitBatchForTargetLimits(plan, granularity, asPlanned, targetLimits)
    : [asPlanned];
  for (const sub of subBatches) {
    await targetLedger.storeBatch(cStarLabel, dStarLabel, sub, callerId);
  }
  return leaves;
}

/** @deprecated Alias for {@link storeBatch}. */
export const applyBatch = storeBatch;

/**
 * Protocol 3, step 3.9 (`claimEntry`): at `packed-digest`, after commit, a user
 * claims its entry with its Merkle inclusion proof against `P_root` (`dStar`).
 */
export async function claimEntry(
  targetLedger: ITargetLedger,
  cStarLabel: string,
  dStarLabel: string,
  transaction: StagedPlanTransaction,
): Promise<void> {
  await targetLedger.claim(cStarLabel, dStarLabel, transaction);
}

/**
 * What the escrow holds for a transaction of the plan: its value at packed,
 * the digest of its leaf at digest, and nothing at packed digest, where the
 * claim of its user writes the value after the run.
 */
export function deliveredValueOf(
  tx: PlanTransaction,
  granularity: MigrationGranularity,
): string | undefined {
  if (granularity === "packed") {
    return tx.value;
  }
  return granularity === "digest"
    ? planLeafHash(
        keccak256Hashing,
        planTransactionOf(
          keccak256Hashing,
          tx.layer,
          tx.key,
          tx.value,
          granularity,
        ),
      )
    : undefined;
}
