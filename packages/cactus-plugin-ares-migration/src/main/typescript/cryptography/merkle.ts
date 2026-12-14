/*
 * Merkle tree commitments and inclusion proofs for the Ares protocol.
 *
 * Views (Definition: view) commit their entries by a Merkle root
 * (Algorithm: extractView, hdr_i = (i, h*, S_root, Root(view_i))) and every
 * entry carries an inclusion proof that must verify against the state root
 * S_root committed by the source ledger at the cut-off height (I3:
 * height and root binding).
 */

import { keccak256 } from "js-sha3";

/** One hop in a Merkle inclusion proof: the sibling hash and its position. */
export interface MerkleProofNode {
  readonly siblingHash: string;
  /** True when the sibling is the left operand of the parent hash. */
  readonly siblingOnLeft: boolean;
}

/**
 * Inclusion proof of one key against a Merkle root. A path is at most
 * MAX_PROOF_PATH_LENGTH nodes long (ledger-reader.ts), each naming a
 * 32-byte sibling hash and the side it lies on.
 */
export interface MerkleProof {
  readonly key: string;
  readonly leafHash: string;
  readonly path: readonly MerkleProofNode[];
}

/**
 * The nodes of a Merkle tree by level, bottom up: `levels[0]` holds the leaf
 * hashes in sorted key order, and every next level holds the parents of the
 * level below. A tree of no entry holds the empty leaf level alone.
 */
export type MerkleLevels = readonly (readonly string[])[];

/** A Merkle tree over key/value entries with per-key inclusion proofs. */
export interface MerkleTree {
  readonly root: string;
  readonly proofs: Readonly<Record<string, MerkleProof>>;
  /**
   * The key of each leaf, by its position on the leaf level: the order the
   * tree is built in, which tells where the proof of a key starts.
   */
  readonly keys: readonly string[];
  /**
   * The nodes of the tree by level (see {@link MerkleLevels}). The last
   * level holds the root alone, except in a tree of no entry and in a tree
   * of one, whose leaf is its own root: the path of a proof is as long as
   * the levels below the last.
   */
  readonly levels: MerkleLevels;
}

/**
 * keccak-256 of the UTF-8 bytes of a text, as Node writes them. A key or a
 * value may carry an unpaired surrogate: Node writes the replacement
 * character for it, and the encoder of a hash library may write something
 * else, so the bytes are made here and the library digests bytes only.
 */
function hashText(text: string): string {
  return keccak256(Buffer.from(text, "utf8"));
}

function hashPair(left: string, right: string): string {
  return hashText(`${left}|${right}`);
}

/** Domain-separated hash of a value; leaves are keyed by (key, valueHash). */
export function merkleValueHash(value: string): string {
  return hashText(`value|${value}`);
}

/** Domain-separated leaf hash binding the key and its value hash. */
export function merkleLeafHash(key: string, valueHash: string): string {
  return hashText(`leaf|${key}|${valueHash}`);
}

/** Root commitment of an empty tree (used for empty scopes/states). */
export function emptyMerkleRoot(): string {
  return hashText("leaf|empty");
}

/** The entries in the order a tree is built over them: by key. */
function sortedByKey(
  entries: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): { readonly key: string; readonly value: string }[] {
  return [...entries].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
}

/**
 * The levels of the tree over entries already in key order: the leaf
 * hashes, then the parents of each level below, an odd last node paired
 * with itself, up to the one node that is the root. No entry at all gives
 * the empty leaf level and no other: the root of that tree is
 * {@link emptyMerkleRoot}, which is no node of a level.
 */
function levelsOf(
  sorted: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): MerkleLevels {
  const levels: string[][] = [];
  let level: string[] = sorted.map((entry) =>
    merkleLeafHash(entry.key, merkleValueHash(entry.value)),
  );
  levels.push(level);
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : level[i];
      next.push(hashPair(left, right));
    }
    levels.push(next);
    level = next;
  }
  return levels;
}

/**
 * The root of a tree given by its levels: the only node of the top level.
 * A single leaf is its own root, so the empty leaf level alone is what
 * tells a tree without entries, whose root is the empty root.
 */
function rootOf(levels: MerkleLevels): string {
  return levels[0].length === 0
    ? emptyMerkleRoot()
    : levels[levels.length - 1][0];
}

/**
 * Root commitment of the tree over the given entries, without the proofs:
 * the root {@link buildMerkleTree} returns for the same entries, whichever
 * order they come in and the empty tree included, for a caller that wants
 * the commitment alone.
 */
export function merkleRootOf(
  entries: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): string {
  return rootOf(levelsOf(sortedByKey(entries)));
}

/**
 * Builds a Merkle tree over the given entries. Keys are processed in sorted
 * order so the root (and every proof) is a deterministic function of the
 * entry set. An odd number of nodes at a level duplicates the last node,
 * which is accounted for in the inclusion proofs. The tree also gives its
 * nodes by level, for a verifier that holds the tree and compares a proof
 * with them instead of hashing along its path.
 */
export function buildMerkleTree(
  entries: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): MerkleTree {
  const sorted = sortedByKey(entries);
  const levels = levelsOf(sorted);

  // Without a prototype: a key named like a member of Object.prototype
  // (a plain "__proto__" in particular) is a proof like any other. A tree
  // of no entry keeps it empty.
  const proofs: Record<string, MerkleProof> = Object.create(null);
  const keys: string[] = [];
  const leaves = levels[0];
  sorted.forEach((entry, leafIndex) => {
    keys[leafIndex] = entry.key;
    const path: MerkleProofNode[] = [];
    let index = leafIndex;
    for (let depth = 0; depth < levels.length - 1; depth++) {
      const currentLevel = levels[depth];
      const siblingIndex =
        index % 2 === 0
          ? Math.min(index + 1, currentLevel.length - 1)
          : index - 1;
      path.push({
        siblingHash: currentLevel[siblingIndex],
        siblingOnLeft: siblingIndex < index,
      });
      index = Math.floor(index / 2);
    }
    proofs[entry.key] = {
      key: entry.key,
      leafHash: leaves[leafIndex],
      path,
    };
  });

  return { root: rootOf(levels), proofs, keys, levels };
}

/**
 * Verifies that `key` = `value` is included under `expectedRoot` via `proof`.
 * Recomputes the leaf hash from the key/value pair (so proofs cannot be
 * transplanted between entries) and walks the sibling path to the root.
 */
export function verifyMerkleInclusion(
  key: string,
  value: string,
  proof: MerkleProof,
  expectedRoot: string,
): boolean {
  return verifyMerkleValueHash(
    key,
    merkleValueHash(value),
    proof,
    expectedRoot,
  );
}

/** Verify inclusion without revealing the preimage of a value commitment. */
export function verifyMerkleValueHash(
  key: string,
  valueHash: string,
  proof: MerkleProof,
  expectedRoot: string,
): boolean {
  const leafHash = merkleLeafHash(key, valueHash);
  if (proof.key !== key || proof.leafHash !== leafHash) {
    return false;
  }
  let current = leafHash;
  for (const node of proof.path) {
    current = node.siblingOnLeft
      ? hashPair(node.siblingHash, current)
      : hashPair(current, node.siblingHash);
  }
  return current === expectedRoot;
}
