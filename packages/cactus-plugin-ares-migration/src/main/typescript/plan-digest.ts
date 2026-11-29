/*
 * Plan digest of the Ares protocol: the commitment d* that the escrow checks.
 *
 * Every transaction of the plan is encoded canonically and hashed into one
 * leaf of a Merkle tree:
 *
 *   leaf = keccak256( layer (uint32, big-endian)
 *                     || key length (uint32, big-endian)
 *                     || key (UTF-8) || value (UTF-8) )
 *
 * d* is the root of the tree over the leaves sorted as bytes; an odd node at
 * a level is paired with itself:
 *
 *   parent = keccak256(left || right)        (two 32-byte operands)
 *
 * A plan of one transaction has its leaf as root. The digest commits to the
 * set of the plan's transactions and not to their order (the order is the
 * plan's own, fixed through c*), so the writers can stage in any order. Each
 * transaction carries the index of its leaf and the sibling path from the
 * leaf to the root, and the escrow verifies membership with one hash per
 * level.
 *
 * The same construction is implemented by the Solidity escrow and by the
 * chaincode. This file is copied verbatim into the chaincode package and a
 * test keeps the copies identical, so it takes the hash function as an
 * argument and needs no dependency.
 */

/** The one primitive the plan digest needs: keccak-256 over byte strings. */
export interface Hashing {
  /** keccak-256 of the concatenation of the parts. */
  readonly keccak256: (parts: readonly Uint8Array[]) => Uint8Array;
}

/** One transaction of the migration plan: it writes one key in one layer. */
export interface PlanTransaction {
  /** Index of the layer (group of independent transactions) of the plan. */
  readonly layer: number;
  readonly key: string;
  readonly value: string;
}

/** A plan transaction with what the escrow needs to verify it. */
export interface StagedPlanTransaction extends PlanTransaction {
  /** Index of the transaction's leaf among the sorted leaves of the tree. */
  readonly index: number;
  /** The leaf hash, 0x-prefixed (32 bytes). */
  readonly leaf: string;
  /** The sibling hashes, from the level of the leaf up to the root. */
  readonly proof: readonly string[];
}

/** The Merkle tree of a plan and the staging data of its transactions. */
export interface PlanTree {
  /** The plan digest d*. */
  readonly root: string;
  /** The number of levels above the leaves. */
  readonly depth: number;
  readonly leafCount: number;
  /** The leaf hashes, sorted as bytes. */
  readonly leaves: readonly string[];
  /** The transactions of the plan, by leaf index, each with its proof. */
  readonly transactions: readonly StagedPlanTransaction[];
}

/** The length of a 32-byte value written as a 0x-prefixed hex string. */
export const BYTES32_HEX_LENGTH = 66;

const BYTES32_HEX = /^0x[0-9a-fA-F]{64}$/;

function toHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

function fromHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex.slice(2), "hex"));
}

function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

/** Whether the string is a 32-byte value written as a 0x-prefixed hex string. */
export function isBytes32(hex: string): boolean {
  return typeof hex === "string" && BYTES32_HEX.test(hex);
}

/** A 32-byte hex string in lower case, the form the digests compare in. */
export function normalizeBytes32(hex: string): string {
  return hex.toLowerCase();
}

/** The number of levels of the tree of `leafCount` leaves. */
export function planDepth(leafCount: number): number {
  let depth = 0;
  let size = leafCount;
  while (size > 1) {
    size = Math.ceil(size / 2);
    depth += 1;
  }
  return depth;
}

/** The leaf of one plan transaction. */
export function planLeafHash(hashing: Hashing, tx: PlanTransaction): string {
  if (!Number.isInteger(tx.layer) || tx.layer < 0 || tx.layer > 0xffffffff) {
    throw new Error(`plan-digest: invalid layer ${String(tx.layer)}`);
  }
  const key = utf8(tx.key);
  const header = new Uint8Array(8);
  const view = new DataView(header.buffer);
  view.setUint32(0, tx.layer);
  view.setUint32(4, key.length);
  return toHex(hashing.keccak256([header, key, utf8(tx.value)]));
}

function compareBytes32(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hashPair(hashing: Hashing, left: string, right: string): string {
  return toHex(hashing.keccak256([fromHex(left), fromHex(right)]));
}

/**
 * Root of the tree over the leaves sorted as bytes; an odd node at a level
 * is paired with itself.
 */
export function planMerkleRoot(
  hashing: Hashing,
  unsortedLeaves: readonly string[],
): string {
  if (unsortedLeaves.length === 0) {
    throw new Error("plan-digest: a plan has at least one transaction");
  }
  let level = unsortedLeaves.map(normalizeBytes32).sort(compareBytes32);
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      next.push(hashPair(hashing, left, right));
    }
    level = next;
  }
  return level[0];
}

/**
 * Builds the tree of the plan: the plan digest d* and, for every
 * transaction, the index of its leaf and the sibling path to the root.
 */
export function buildPlanTree(
  hashing: Hashing,
  transactions: readonly PlanTransaction[],
): PlanTree {
  if (transactions.length === 0) {
    throw new Error("plan-digest: a plan has at least one transaction");
  }
  const indexed = transactions.map((tx, order) => ({
    tx,
    order,
    leaf: normalizeBytes32(planLeafHash(hashing, tx)),
  }));
  // Sort the leaves as bytes; equal leaves (identical transactions) keep
  // the order of the plan, so the result is a function of the plan alone.
  indexed.sort((a, b) => compareBytes32(a.leaf, b.leaf) || a.order - b.order);

  const levels: string[][] = [indexed.map((entry) => entry.leaf)];
  while (levels[levels.length - 1].length > 1) {
    const current = levels[levels.length - 1];
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i];
      const right = i + 1 < current.length ? current[i + 1] : left;
      next.push(hashPair(hashing, left, right));
    }
    levels.push(next);
  }
  const depth = levels.length - 1;

  const staged = indexed.map((entry, index) => {
    const proof: string[] = [];
    let cursor = index;
    for (let level = 0; level < depth; level += 1) {
      const current = levels[level];
      // The sibling of an odd last node is the node itself.
      const sibling =
        cursor % 2 === 0
          ? Math.min(cursor + 1, current.length - 1)
          : cursor - 1;
      proof.push(current[sibling]);
      cursor = Math.floor(cursor / 2);
    }
    return { ...entry.tx, index, leaf: entry.leaf, proof };
  });

  return {
    root: levels[depth][0],
    depth,
    leafCount: transactions.length,
    leaves: levels[0],
    transactions: staged,
  };
}

/**
 * Whether the leaf of `tx` is the one at `index` in the tree of
 * `leafCount` leaves with root `root`.
 */
export function verifyPlanInclusion(
  hashing: Hashing,
  tx: PlanTransaction,
  index: number,
  proof: readonly string[],
  root: string,
  leafCount: number,
): boolean {
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= leafCount ||
    leafCount < 1 ||
    proof.length !== planDepth(leafCount)
  ) {
    return false;
  }
  if (proof.some((sibling) => !isBytes32(sibling))) {
    return false;
  }
  let current = planLeafHash(hashing, tx);
  let cursor = index;
  let size = leafCount;
  for (const siblingHex of proof) {
    const sibling = normalizeBytes32(siblingHex);
    if (cursor % 2 === 0) {
      // An odd last node is paired with itself.
      current = hashPair(
        hashing,
        current,
        cursor + 1 < size ? sibling : current,
      );
    } else {
      current = hashPair(hashing, sibling, current);
    }
    cursor = Math.floor(cursor / 2);
    size = Math.ceil(size / 2);
  }
  return current === normalizeBytes32(root);
}
