/*
 * Migration plan and checkpoints (Protocol Migration; Invariant 5).
 *
 * The plan groups the consolidated view into DAG layers of independent
 * transactions. Under the `agg` fidelity level the final state of each key
 * is written once and keys are mutually independent, so each layer carries
 * one write and layers execute in key order. A transaction writes the value
 * of a source key under the key the identity map id of the configuration
 * maps it to. Under `hist` the causal
 * history of each key would be replayed; the mock source keeps only final
 * state, so `hist` is not implemented yet (documented limitation/roadmap).
 *
 * The plan digest d* (plan-digest.ts) is the Merkle root over the leaves of
 * the plan's transactions, sorted as bytes: it commits to the set of the
 * transactions, not to their order. buildPlanWithDigest derives the plan
 * and its tree together, so the driver and the judge compose them the same
 * way.
 *
 * After each confirmed layer a checkpoint is recorded:
 *   checkpoint_i = digest(processed prefix of layer digests  ||  c*)
 * (Invariant 5: checkpoint integrity). Checkpoints allow a member that
 * crashes inside Migrating to resume rather than abort.
 */

import { AresConfig } from "./ares-cfg";
import { ConsolidatedView } from "./merge";
import { keccak256Hex } from "./canonical";
import { PlanTransaction, PlanTree, buildPlanTree } from "./plan-digest";
import { keccak256Hashing } from "./hashing";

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

/** digest of the processed prefix concatenated with c* (Invariant 5). */
export function checkpointDigest(
  processedLayerDigests: readonly string[],
  cStarDigest: string,
): string {
  return keccak256Hex({
    processedPrefix: processedLayerDigests,
    cStar: cStarDigest,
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
export function targetKeyOf(cfg: AresConfig, sourceKey: string): string {
  return Object.hasOwn(cfg.identityMap, sourceKey)
    ? cfg.identityMap[sourceKey] ?? sourceKey
    : sourceKey;
}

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
  if (cfg.fidelityLevel === "hist") {
    throw new AresPlanError(
      "hist fidelity level is not implemented by the mock plan (roadmap: replay per-key causal history)",
    );
  }
  const layers: PlanLayer[] = [];
  view.entries.forEach((entry, index) => {
    const transactions: PlanTransaction[] = [
      { layer: index, key: targetKeyOf(cfg, entry.key), value: entry.value },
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
