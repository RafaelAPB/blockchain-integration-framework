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
  configuredGranularityOf,
  stageBatchSizeOf,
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
  buildPlanTree,
  planBlock,
  planBlockSize,
  planBodyHex,
  planLeafHash,
} from "./plan-digest";
import { keccak256Hashing } from "../cryptography/hashing";
import { StagedPlanBatch } from "./escrow-rules";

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
export function stagingUnitsOf(
  plan: MigrationPlan,
  cfg: Pick<AresConfig, "migrationGranularity" | "stageBatchSize">,
): readonly StagingUnit[] {
  const granularity = configuredGranularityOf(cfg);
  if (granularity === "packed") {
    return plan.layers.map((layer) => ({
      kind: "layer",
      index: layer.index,
      digest: layer.layerDigest,
      layer,
    }));
  }
  const maxSize = stageBatchSizeOf(cfg);
  const atDigest = granularity === "digest";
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
        entries: atDigest
          ? transactions.map((transaction) => planBodyHex(transaction))
          : [],
      },
    });
    firstIndex += blockSize;
  }
  return units;
}

/**
 * What the escrow holds for a transaction of the plan: its value at packed,
 * the digest of its leaf at digest, and nothing at packed digest, where the
 * claim of its user writes the value after the run.
 *
 * `tx` carries the value the source holds; at digest the leaf is the one of
 * the body the plan holds for it, with the digest of the value in place of
 * the value.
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
