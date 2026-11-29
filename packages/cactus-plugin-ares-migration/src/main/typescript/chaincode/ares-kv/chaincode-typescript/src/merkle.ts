// SPDX-License-Identifier: Apache-2.0

/**
 * Keccak-256 Merkle tree over string key/value entries, IDENTICAL in
 * construction to the protocol core's merkle.ts (packages/cactus-plugin-
 * ares-migration/src/main/typescript/merkle.ts):
 *
 *   valueHash = keccak256("value|"  || value)
 *   leaf      = keccak256("leaf|"   || key || "|" || valueHash)
 *   parent    = keccak256(left || "|" || right)
 *   emptyRoot = keccak256("leaf|empty")
 *
 * Keys are processed in sorted order; an odd node at a level is paired with
 * itself. This file must stay in sync with the core: the contract-maintained
 * root has to equal the root the readers rebuild locally (Invariant 2).
 */

import { keccak256 } from "js-sha3";

export interface MerkleLeaf {
  readonly key: string;
  readonly value: string;
}

function hashPair(left: string, right: string): string {
  return keccak256(`${left}|${right}`);
}

export function merkleValueHash(value: string): string {
  return keccak256(`value|${value}`);
}

export function merkleLeafHash(key: string, valueHash: string): string {
  return keccak256(`leaf|${key}|${valueHash}`);
}

export function emptyMerkleRoot(): string {
  return keccak256("leaf|empty");
}

/**
 * Root of the Merkle tree over the given entries (sorted by key, odd node
 * duplicated). Rebuilt in full on every write: O(n) per transaction, an
 * accepted MVP cost for the evaluation's namespace sizes.
 */
export function merkleRootOf(leaves: MerkleLeaf[]): string {
  const sorted = [...leaves].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  if (sorted.length === 0) {
    return emptyMerkleRoot();
  }
  let level: string[] = sorted.map((leaf) =>
    merkleLeafHash(leaf.key, merkleValueHash(leaf.value)),
  );
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : level[i];
      next.push(hashPair(left, right));
    }
    level = next;
  }
  return level[0];
}
