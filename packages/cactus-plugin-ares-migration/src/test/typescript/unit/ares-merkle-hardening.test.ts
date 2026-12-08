/*
 * Hardening: Merkle commitments under unbalanced/duplicate/hostile
 * inputs.
 *
 * The tree must be a deterministic function of the entry SET (key order
 * independent), proofs must verify exactly for included entries (odd leaf
 * counts included: the duplicated last node is accounted for in the path),
 * and any tampering - flipped sibling hash, flipped side, truncated/extended
 * path, transplanted proof, absent key - must fail verification.
 */

import {
  MerkleProof,
  buildMerkleTree,
  emptyMerkleRoot,
  merkleLeafHash,
  merkleRootOf,
  merkleValueHash,
  verifyMerkleInclusion,
} from "../../../main/typescript/index";

import { SeededRandom } from "../utils/ares-fuzz-utils";

function flipHexChar(hex: string, random: SeededRandom): string {
  const mutated = random.mutateString(hex);
  return mutated;
}

describe("Merkle trees (hardened)", () => {
  test("single-leaf, empty and deterministic-order properties", () => {
    expect(buildMerkleTree([]).root).toBe(emptyMerkleRoot());
    expect(buildMerkleTree([]).proofs).toEqual({});

    const single = buildMerkleTree([{ key: "k", value: "v" }]);
    expect(single.root).toBe(merkleLeafHash("k", merkleValueHash("v")));
    expect(verifyMerkleInclusion("k", "v", single.proofs.k, single.root)).toBe(
      true,
    );
    // An absent key never verifies, even with an empty path.
    const forged: MerkleProof = {
      key: "other",
      leafHash: merkleLeafHash("other", merkleValueHash("v")),
      path: [],
    };
    expect(verifyMerkleInclusion("other", "v", forged, single.root)).toBe(
      false,
    );
  });

  test("odd and unbalanced leaf counts: every proof verifies (2..9 leaves)", () => {
    for (let count = 2; count <= 9; count++) {
      const entries = Array.from({ length: count }, (_, i) => ({
        key: `key-${i}`,
        value: `value-${i}`,
      }));
      const tree = buildMerkleTree(entries);
      for (const entry of entries) {
        expect(
          verifyMerkleInclusion(
            entry.key,
            entry.value,
            tree.proofs[entry.key],
            tree.root,
          ),
        ).toBe(true);
      }
      // Order independence: the same entry SET gives the same root.
      const shuffled = buildMerkleTree([...entries].reverse());
      expect(shuffled.root).toBe(tree.root);
    }
  });

  test("duplicate keys build a well-defined tree and proofs still verify", () => {
    const tree = buildMerkleTree([
      { key: "k", value: "v" },
      { key: "k", value: "v" },
      { key: "z", value: "w" },
    ]);
    expect(verifyMerkleInclusion("k", "v", tree.proofs.k, tree.root)).toBe(
      true,
    );
    expect(verifyMerkleInclusion("z", "w", tree.proofs.z, tree.root)).toBe(
      true,
    );
  });

  test("tampered proofs never verify", () => {
    const random = new SeededRandom(0x4e51);
    const entries = Array.from({ length: 7 }, (_, i) => ({
      key: `k${i}`,
      value: `v${i}`,
    }));
    const tree = buildMerkleTree(entries);

    for (const entry of entries) {
      const proof = tree.proofs[entry.key];

      // Flip one byte in one sibling hash.
      const depth = random.int(0, proof.path.length - 1);
      const corruptedSiblings: MerkleProof = {
        ...proof,
        path: proof.path.map((hop, i) =>
          i === depth
            ? { ...hop, siblingHash: flipHexChar(hop.siblingHash, random) }
            : hop,
        ),
      };
      expect(
        verifyMerkleInclusion(
          entry.key,
          entry.value,
          corruptedSiblings,
          tree.root,
        ),
      ).toBe(false);

      // Flip the sibling side.
      const corruptedSide: MerkleProof = {
        ...proof,
        path: proof.path.map((hop, i) =>
          i === depth ? { ...hop, siblingOnLeft: !hop.siblingOnLeft } : hop,
        ),
      };
      expect(
        verifyMerkleInclusion(entry.key, entry.value, corruptedSide, tree.root),
      ).toBe(false);

      // Truncate the path.
      expect(
        verifyMerkleInclusion(
          entry.key,
          entry.value,
          { ...proof, path: proof.path.slice(0, -1) },
          tree.root,
        ),
      ).toBe(false);

      // Extend the path with a random hop.
      const extended: MerkleProof = {
        ...proof,
        path: [
          ...proof.path,
          {
            siblingHash: random.hex64(),
            siblingOnLeft: random.bool(),
          },
        ],
      };
      expect(
        verifyMerkleInclusion(entry.key, entry.value, extended, tree.root),
      ).toBe(false);

      // Transplant: same key, different value (proof does not cover it).
      expect(
        verifyMerkleInclusion(entry.key, "forged-value", proof, tree.root),
      ).toBe(false);

      // Proof for a different key used against this key.
      const other = entries[(entries.indexOf(entry) + 1) % entries.length];
      expect(
        verifyMerkleInclusion(
          entry.key,
          entry.value,
          tree.proofs[other.key],
          tree.root,
        ),
      ).toBe(false);
    }
  });

  test("proofs from a different tree never verify against this root", () => {
    const keys = ["a", "b", "c", "d", "e"];
    const treeOne = buildMerkleTree(keys.map((key) => ({ key, value: "one" })));
    const treeTwo = buildMerkleTree(keys.map((key) => ({ key, value: "two" })));
    for (const key of keys) {
      expect(
        verifyMerkleInclusion(key, "two", treeOne.proofs[key], treeTwo.root),
      ).toBe(false);
      expect(
        verifyMerkleInclusion(key, "one", treeTwo.proofs[key], treeOne.root),
      ).toBe(false);
    }
  });

  test("property: random entry sets verify exhaustively and tolerate tampering (100 seeded cases)", () => {
    const random = new SeededRandom(0x9d11);
    for (let iteration = 0; iteration < 100; iteration++) {
      const count = random.int(1, 32); // deliberately includes odd counts
      const seen = new Set<string>();
      const entries: { key: string; value: string }[] = [];
      while (entries.length < count) {
        const key = random.string(random.int(1, 8));
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        entries.push({ key, value: random.string(random.int(1, 16)) });
      }
      const tree = buildMerkleTree(random.shuffle(entries));
      for (const entry of entries) {
        expect(
          verifyMerkleInclusion(
            entry.key,
            entry.value,
            tree.proofs[entry.key],
            tree.root,
          ),
        ).toBe(true);
        // A one-character value change must break inclusion.
        expect(
          verifyMerkleInclusion(
            entry.key,
            random.mutateString(entry.value),
            tree.proofs[entry.key],
            tree.root,
          ),
        ).toBe(false);
      }
      // Rebuilt from any order: identical root and identical proofs.
      const rebuilt = buildMerkleTree(random.shuffle(entries));
      expect(rebuilt.root).toBe(tree.root);
      expect(rebuilt.proofs).toEqual(tree.proofs);
    }
  });

  test("the root without the proofs is the root of the tree, the empty tree included", () => {
    const random = new SeededRandom(0x7ee5);
    // No leaf, one, the sizes where nodes are paired with themselves, and
    // large trees at and off a power of two.
    for (const count of [0, 1, 2, 3, 100, 1000, 1024]) {
      const entries = Array.from({ length: count }, (_, index) => ({
        key: `${index}/${random.string(random.int(1, 12))}`,
        value: random.string(random.int(0, 64)),
      }));
      const root = buildMerkleTree(entries).root;
      expect(merkleRootOf(entries)).toBe(root);
      // Whichever order the entries come in.
      expect(merkleRootOf(random.shuffle(entries))).toBe(root);
    }
    expect(merkleRootOf([])).toBe(emptyMerkleRoot());
    // Keys the tree must not read through a prototype, and one key twice.
    const awkward = [
      { key: "__proto__", value: "v" },
      { key: "constructor", value: "c" },
      { key: "k", value: "v" },
      { key: "k", value: "v" },
      { key: "hasOwnProperty", value: "h" },
      { key: "z", value: "w" },
    ];
    expect(merkleRootOf(awkward)).toBe(buildMerkleTree(awkward).root);
    expect(merkleRootOf(random.shuffle(awkward))).toBe(
      buildMerkleTree(awkward).root,
    );
  });

  test("a tree gives its keys by position and its levels, and every proof names the node beside its leaf on every level", () => {
    // A tree of no entry has the empty leaf level alone, and one of a single
    // leaf that level alone too: the leaf is its own root.
    const empty = buildMerkleTree([]);
    expect(empty.levels).toEqual([[]]);
    expect(empty.keys).toEqual([]);
    const single = buildMerkleTree([{ key: "k", value: "v" }]);
    expect(single.levels).toEqual([[single.root]]);
    expect(single.keys).toEqual(["k"]);
    expect(single.proofs.k.path).toEqual([]);

    // Keys that read as numbers are ordered as strings compare them, "10"
    // before "9": not the order the keys of a record come in, so the tree
    // says itself where every key stands.
    const numbered = buildMerkleTree(
      ["9", "10", "a", "2"].map((key) => ({ key, value: key })),
    );
    expect(numbered.keys).toEqual(["10", "2", "9", "a"]);
    expect(Object.keys(numbered.proofs)).toEqual(["2", "9", "10", "a"]);

    const random = new SeededRandom(0x1e9e);
    for (const count of [2, 3, 5, 8, 9, 17, 100]) {
      const entries = Array.from({ length: count }, (_, index) => ({
        key: `key-${String(index).padStart(4, "0")}`,
        value: random.string(random.int(0, 32)),
      }));
      const tree = buildMerkleTree(random.shuffle(entries));
      const { levels } = tree;
      expect(tree.keys).toEqual(entries.map((entry) => entry.key));
      // The leaves in sorted key order, then a level for every two nodes
      // below, up to the root alone.
      expect(levels[0]).toEqual(
        entries.map((entry) =>
          merkleLeafHash(entry.key, merkleValueHash(entry.value)),
        ),
      );
      expect(levels[levels.length - 1]).toEqual([tree.root]);
      for (let depth = 0; depth + 1 < levels.length; depth++) {
        expect(levels[depth + 1]).toHaveLength(
          Math.ceil(levels[depth].length / 2),
        );
      }
      // Each proof names, on every level, the node beside the position of
      // its leaf, on the side that node lies on; the last node of an odd
      // level is beside itself, on the right.
      entries.forEach((entry, leafIndex) => {
        const proof = tree.proofs[entry.key];
        expect(proof.path).toHaveLength(levels.length - 1);
        let index = leafIndex;
        proof.path.forEach((node, depth) => {
          const level = levels[depth];
          const beside = index % 2 === 0 ? index + 1 : index - 1;
          expect(node.siblingHash).toBe(
            level[Math.min(beside, level.length - 1)],
          );
          expect(node.siblingOnLeft).toBe(beside < index);
          index = Math.floor(index / 2);
        });
      });
    }
  });
});
