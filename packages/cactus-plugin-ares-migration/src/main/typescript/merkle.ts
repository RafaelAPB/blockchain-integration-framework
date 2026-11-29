/*
 * Merkle tree commitments and inclusion proofs for the Ares protocol.
 *
 * Views (Definition: view) commit their entries by a Merkle root
 * (Algorithm: extractView, hdr_i = (i, h*, S_root, Root(view_i))) and every
 * entry carries an inclusion proof that must verify against the state root
 * S_root committed by the source ledger at the cut-off height (Invariant 2:
 * height and root binding).
 */

import { Keccak } from "sha3";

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

/** A Merkle tree over key/value entries with per-key inclusion proofs. */
export interface MerkleTree {
  readonly root: string;
  readonly proofs: Readonly<Record<string, MerkleProof>>;
}

function hashPair(left: string, right: string): string {
  return new Keccak(256).update(`${left}|${right}`).digest("hex");
}

/** Domain-separated hash of a value; leaves are keyed by (key, valueHash). */
export function merkleValueHash(value: string): string {
  return new Keccak(256).update(`value|${value}`).digest("hex");
}

/** Domain-separated leaf hash binding the key and its value hash. */
export function merkleLeafHash(key: string, valueHash: string): string {
  return new Keccak(256).update(`leaf|${key}|${valueHash}`).digest("hex");
}

/** Root commitment of an empty tree (used for empty scopes/states). */
export function emptyMerkleRoot(): string {
  return new Keccak(256).update("leaf|empty").digest("hex");
}

interface WorkingEntry {
  readonly key: string;
  readonly leafHash: string;
}

/**
 * Builds a Merkle tree over the given entries. Keys are processed in sorted
 * order so the root (and every proof) is a deterministic function of the
 * entry set. An odd number of nodes at a level duplicates the last node,
 * which is accounted for in the inclusion proofs.
 */
export function buildMerkleTree(
  entries: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): MerkleTree {
  const sorted = [...entries].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  if (sorted.length === 0) {
    return { root: emptyMerkleRoot(), proofs: Object.create(null) };
  }

  const leaves: WorkingEntry[] = sorted.map((entry) => ({
    key: entry.key,
    leafHash: merkleLeafHash(entry.key, merkleValueHash(entry.value)),
  }));

  // levels[0] are the leaf hashes; each next level is the parent level.
  const levels: string[][] = [];
  levels.push(leaves.map((leaf) => leaf.leafHash));
  let level = levels[0];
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

  // Without a prototype: a key named like a member of Object.prototype
  // (a plain "__proto__" in particular) is a proof like any other.
  const proofs: Record<string, MerkleProof> = Object.create(null);
  leaves.forEach((leaf, leafIndex) => {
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
    proofs[leaf.key] = {
      key: leaf.key,
      leafHash: leaf.leafHash,
      path,
    };
  });

  return { root: levels[levels.length - 1][0], proofs };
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
  const leafHash = merkleLeafHash(key, merkleValueHash(value));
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
