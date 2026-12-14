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
 * The bytes a leaf hashes are the body of the transaction (planBody). At
 * digest a block of the plan carries the body of each of its entries in
 * place of its leaf, and the escrow hashes each body as it is and reads the
 * key out of it (readPlanBody): the key the escrow stores is the key of the
 * leaf it stores, so a writer that exchanged the identifiers of a block
 * would change its leaves and break the proof of the block.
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
  /** The nodes of the tree by level: the sorted leaves, then their parents, up to the root. */
  readonly levels: readonly (readonly string[])[];
  /** The transactions of the plan, by leaf index, each with its proof. */
  readonly transactions: readonly StagedPlanTransaction[];
}

/**
 * A block of the plan tree: an aligned and complete subtree, the unit the
 * writers stage at digest and packed digest. `firstIndex` is a multiple of
 * `blockSize`, `blockSize` is a power of two, and the block holds no leaf
 * beyond the plan, so it is one node of the tree and one proof covers it.
 */
export interface PlanBlock {
  readonly firstIndex: number;
  readonly blockSize: number;
  /** The root of the block: the node of the tree at the level of its size. */
  readonly blockRoot: string;
  /** The sibling hashes, from the level of the block up to the root. */
  readonly proof: readonly string[];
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
  return toHex(hashing.keccak256([planBody(tx)]));
}

/**
 * The bytes a leaf hashes: the layer and the length of the key, as uint32
 * in big-endian order, then the key and the value in UTF-8.
 */
export function planBody(tx: PlanTransaction): Uint8Array {
  if (!Number.isInteger(tx.layer) || tx.layer < 0 || tx.layer > 0xffffffff) {
    throw new Error(`plan-digest: invalid layer ${String(tx.layer)}`);
  }
  const key = utf8(tx.key);
  const value = utf8(tx.value);
  const body = new Uint8Array(8 + key.length + value.length);
  new DataView(body.buffer).setUint32(0, tx.layer);
  new DataView(body.buffer).setUint32(4, key.length);
  body.set(key, 8);
  body.set(value, 8 + key.length);
  return body;
}

/** The body of a plan transaction as text, `0x` and its bytes in hex: what a block carries for each of its entries at digest. */
export function planBodyHex(tx: PlanTransaction): string {
  return toHex(planBody(tx));
}

/** A body as a block carries it, read back: the transaction it encodes and the leaf that is the hash of its bytes. */
export interface PlanBodyReading {
  readonly layer: number;
  readonly key: string;
  readonly value: string;
  /** keccak-256 of the bytes of the body, 0x-prefixed. */
  readonly leaf: string;
}

/**
 * Reads the body of a transaction from its bytes as text, and hashes these
 * bytes as they are: a leaf is the hash of the body a block carries, never
 * of what a reader makes of it. Undefined when the text is not the body of
 * a transaction: not hex, shorter than its header, shorter than the key it
 * names, or naming no key.
 */
export function readPlanBody(
  hashing: Hashing,
  hex: string,
): PlanBodyReading | undefined {
  if (
    typeof hex !== "string" ||
    hex.length < 18 ||
    hex.length % 2 !== 0 ||
    !/^0x[0-9a-fA-F]*$/.test(hex)
  ) {
    return undefined;
  }
  const body = fromHex(hex);
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const keyLength = view.getUint32(4);
  // 8 bytes of header and at least one of key.
  if (keyLength < 1 || body.length - 8 < keyLength) {
    return undefined;
  }
  return {
    layer: view.getUint32(0),
    key: Buffer.from(body.subarray(8, 8 + keyLength)).toString("utf8"),
    value: Buffer.from(body.subarray(8 + keyLength)).toString("utf8"),
    leaf: toHex(hashing.keccak256([body])),
  };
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
    levels,
    transactions: staged,
  };
}

/** Whether `size` is a power of two. */
export function isPowerOfTwo(size: number): boolean {
  return Number.isInteger(size) && size > 0 && (size & (size - 1)) === 0;
}

/** The number of levels of a complete block of `blockSize` leaves. */
function blockLevels(blockSize: number): number {
  let levels = 0;
  for (let size = blockSize; size > 1; size /= 2) {
    levels += 1;
  }
  return levels;
}

/** Whether a block is aligned and complete: a power of two of leaves, inside the plan, at a multiple of its size. */
function isAlignedBlock(
  firstIndex: number,
  blockSize: number,
  leafCount: number,
): boolean {
  return (
    Number.isInteger(firstIndex) &&
    Number.isInteger(blockSize) &&
    isPowerOfTwo(blockSize) &&
    Number.isInteger(leafCount) &&
    firstIndex >= 0 &&
    firstIndex % blockSize === 0 &&
    firstIndex + blockSize <= leafCount
  );
}

/**
 * The size of the block the writers stage from `firstIndex` of a plan of
 * `leafCount` leaves: the largest that is aligned, complete and holds at
 * most `maxSize` entries. A plan of any size is thus staged in complete
 * blocks: 9 leaves with blocks of at most 4 take blocks of 4, 4 and 1.
 */
export function planBlockSize(
  leafCount: number,
  firstIndex: number,
  maxSize: number,
): number {
  let size = 1;
  while (
    size * 2 <= maxSize &&
    firstIndex % (size * 2) === 0 &&
    firstIndex + size * 2 <= leafCount
  ) {
    size *= 2;
  }
  return size;
}

/**
 * The block of `blockSize` entries that starts at `firstIndex`: its root
 * and the sibling path from the level of the block up to the root of the
 * tree, where an odd last node is paired with itself.
 */
export function planBlock(
  tree: PlanTree,
  firstIndex: number,
  blockSize: number,
): PlanBlock {
  if (!isAlignedBlock(firstIndex, blockSize, tree.leafCount)) {
    throw new Error(
      `plan-digest: the block at ${firstIndex} of size ${blockSize} is not aligned and complete`,
    );
  }
  const from = blockLevels(blockSize);
  const proof: string[] = [];
  let cursor = firstIndex / blockSize;
  for (let level = from; level < tree.depth; level += 1) {
    const current = tree.levels[level];
    const sibling =
      cursor % 2 === 0 ? Math.min(cursor + 1, current.length - 1) : cursor - 1;
    proof.push(current[sibling]);
    cursor = Math.floor(cursor / 2);
  }
  return {
    firstIndex,
    blockSize,
    blockRoot: tree.levels[from][firstIndex / blockSize],
    proof,
  };
}

/** The root of the tree over the leaves of a complete block. */
export function planBlockRoot(
  hashing: Hashing,
  leaves: readonly string[],
): string {
  if (leaves.length < 1 || !isPowerOfTwo(leaves.length)) {
    throw new Error("plan-digest: a block holds a power of two of leaves");
  }
  let level = leaves.map(normalizeBytes32);
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(hashPair(hashing, level[i], level[i + 1]));
    }
    level = next;
  }
  return level[0];
}

/**
 * Whether `blockRoot` is the node at the position of the block in the tree
 * of `leafCount` leaves with root `root`.
 */
export function verifyPlanBlock(
  hashing: Hashing,
  blockRoot: string,
  firstIndex: number,
  blockSize: number,
  proof: readonly string[],
  root: string,
  leafCount: number,
): boolean {
  if (
    !isAlignedBlock(firstIndex, blockSize, leafCount) ||
    leafCount < 1 ||
    proof.length !== planDepth(leafCount) - blockLevels(blockSize)
  ) {
    return false;
  }
  if (!isBytes32(blockRoot) || proof.some((sibling) => !isBytes32(sibling))) {
    return false;
  }
  let current = normalizeBytes32(blockRoot);
  let cursor = firstIndex / blockSize;
  let size = leafCount;
  for (let level = 0; level < blockLevels(blockSize); level += 1) {
    size = Math.ceil(size / 2);
  }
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
