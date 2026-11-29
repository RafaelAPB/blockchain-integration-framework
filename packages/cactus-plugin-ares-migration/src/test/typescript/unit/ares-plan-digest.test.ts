/*
 * Plan digest d*: the staged-set commitment that the migration escrow
 * checks. The leaf encoding is fixed byte for byte, the root is a function
 * of the transaction set and not of its order, every transaction carries a
 * proof that verifies for every shape of tree, and no tampering verifies.
 */

import { Keccak } from "sha3";

import { keccak256Hashing } from "../../../main/typescript/hashing";
import {
  PlanTransaction,
  buildPlanTree,
  normalizeBytes32,
  planDepth,
  planLeafHash,
  planMerkleRoot,
  verifyPlanInclusion,
} from "../../../main/typescript/plan-digest";

const hashing = keccak256Hashing;

function tx(layer: number, key: string, value: string): PlanTransaction {
  return { layer, key, value };
}

/** The leaf computed here independently of the module under test. */
function independentLeaf(layer: number, key: string, value: string): string {
  const keyBytes = Buffer.from(key, "utf8");
  const header = Buffer.alloc(8);
  header.writeUInt32BE(layer, 0);
  header.writeUInt32BE(keyBytes.length, 4);
  const digest = new Keccak(256)
    .update(Buffer.concat([header, keyBytes, Buffer.from(value, "utf8")]))
    .digest("hex");
  return `0x${digest}`;
}

/** A deterministic shuffle, so that a failure reproduces. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  const next = (): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

describe("Plan digest", () => {
  test("a leaf is keccak-256 of the canonical encoding of the transaction", () => {
    const cases: PlanTransaction[] = [
      tx(0, "k1", "10"),
      tx(7, "ledger/account:0x01", '{"balance":"10"}'),
      tx(1, "clé-🔐", ""),
      tx(2, "x".repeat(300), "v".repeat(700)),
    ];
    for (const entry of cases) {
      expect(planLeafHash(hashing, entry)).toBe(
        independentLeaf(entry.layer, entry.key, entry.value),
      );
    }
  });

  test("the encoding binds the layer, the key and the value", () => {
    const base = planLeafHash(hashing, tx(0, "k", "v"));
    expect(planLeafHash(hashing, tx(1, "k", "v"))).not.toBe(base);
    expect(planLeafHash(hashing, tx(0, "k2", "v"))).not.toBe(base);
    expect(planLeafHash(hashing, tx(0, "k", "v2"))).not.toBe(base);
  });

  test("a layer that is not a uint32 is refused", () => {
    expect(() => planLeafHash(hashing, tx(-1, "k", "v"))).toThrow(
      "invalid layer",
    );
    expect(() => planLeafHash(hashing, tx(1.5, "k", "v"))).toThrow(
      "invalid layer",
    );
    expect(() => planLeafHash(hashing, tx(0x100000000, "k", "v"))).toThrow(
      "invalid layer",
    );
  });

  test("depth of the tree of n leaves", () => {
    expect(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 17, 64, 65].map(planDepth),
    ).toEqual([0, 1, 2, 2, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7]);
  });

  test("a plan of one transaction has its leaf as root and an empty proof", () => {
    const tree = buildPlanTree(hashing, [tx(0, "k1", "10")]);
    expect(tree.root).toBe(planLeafHash(hashing, tx(0, "k1", "10")));
    expect(tree.depth).toBe(0);
    expect(tree.transactions[0]).toEqual({
      layer: 0,
      key: "k1",
      value: "10",
      index: 0,
      leaf: tree.root,
      proof: [],
    });
  });

  test("the root is a function of the transaction set, not of its order", () => {
    const transactions = Array.from({ length: 25 }, (_, i) =>
      tx(i % 3, `acct:${i}`, String(1000 + i)),
    );
    const reference = buildPlanTree(hashing, transactions);
    for (const seed of [1, 2, 3]) {
      const other = buildPlanTree(hashing, shuffled(transactions, seed));
      expect(other.root).toBe(reference.root);
      expect(other.leaves).toEqual(reference.leaves);
      // Each transaction keeps its index and its proof.
      for (const entry of reference.transactions) {
        const twin = other.transactions.find(
          (candidate) => candidate.key === entry.key,
        );
        expect(twin).toEqual(entry);
      }
    }
    expect(planMerkleRoot(hashing, reference.leaves)).toBe(reference.root);
    expect(planMerkleRoot(hashing, shuffled(reference.leaves, 7))).toBe(
      reference.root,
    );
  });

  test("every transaction verifies, for 1 to 40 transactions (odd and even levels)", () => {
    for (let count = 1; count <= 40; count += 1) {
      const transactions = Array.from({ length: count }, (_, i) =>
        tx(i % 4, `k${i}`, `v${i}`),
      );
      const tree = buildPlanTree(hashing, transactions);
      expect(tree.leafCount).toBe(count);
      expect(tree.depth).toBe(planDepth(count));
      for (const entry of tree.transactions) {
        expect(entry.proof).toHaveLength(tree.depth);
        expect(
          verifyPlanInclusion(
            hashing,
            entry,
            entry.index,
            entry.proof,
            tree.root,
            count,
          ),
        ).toBe(true);
      }
    }
  });

  test("nothing that was tampered with verifies", () => {
    const transactions = Array.from({ length: 13 }, (_, i) =>
      tx(i % 3, `k${i}`, `v${i}`),
    );
    const tree = buildPlanTree(hashing, transactions);
    const entry = tree.transactions[5];
    const verify = (
      candidate: PlanTransaction,
      index = entry.index,
      proof: readonly string[] = entry.proof,
      root = tree.root,
      leafCount = tree.leafCount,
    ): boolean =>
      verifyPlanInclusion(hashing, candidate, index, proof, root, leafCount);

    expect(verify(entry)).toBe(true);
    expect(verify(tx(entry.layer, entry.key, "other value"))).toBe(false);
    expect(verify(tx(entry.layer, "other key", entry.value))).toBe(false);
    expect(verify(tx(entry.layer + 1, entry.key, entry.value))).toBe(false);
    expect(verify(entry, (entry.index + 1) % tree.leafCount)).toBe(false);
    expect(verify(entry, entry.index - 1)).toBe(false);
    expect(verify(entry, tree.leafCount)).toBe(false);
    expect(verify(entry, -1)).toBe(false);
    expect(verify(entry, 1.5)).toBe(false);
    expect(verify(entry, entry.index, entry.proof.slice(1))).toBe(false);
    expect(verify(entry, entry.index, [...entry.proof, entry.leaf])).toBe(
      false,
    );
    expect(
      verify(
        entry,
        entry.index,
        [normalizeBytes32(entry.proof[0])],
        tree.root,
        1,
      ),
    ).toBe(false);
    expect(verify(entry, entry.index, entry.proof, tree.leaves[0])).toBe(false);
    expect(verify(entry, entry.index, [], tree.root, tree.leafCount)).toBe(
      false,
    );
    const notAHash = ["not a hash"];
    expect(verify(entry, entry.index, notAHash, tree.root, 1)).toBe(false);
    expect(verify(entry, entry.index, entry.proof, tree.root, 0)).toBe(false);
  });

  test("a sibling may be written in upper case", () => {
    const transactions = Array.from({ length: 9 }, (_, i) =>
      tx(0, `k${i}`, `v${i}`),
    );
    const tree = buildPlanTree(hashing, transactions);
    const entry = tree.transactions[4];
    const upper = entry.proof.map(
      (sibling) => `0x${sibling.slice(2).toUpperCase()}`,
    );
    expect(
      verifyPlanInclusion(hashing, entry, entry.index, upper, tree.root, 9),
    ).toBe(true);
  });

  test("a plan without transactions has no digest", () => {
    expect(() => buildPlanTree(hashing, [])).toThrow(
      "at least one transaction",
    );
    expect(() => planMerkleRoot(hashing, [])).toThrow(
      "at least one transaction",
    );
  });
});
