/*
 * Plan digest d*: the staged-set commitment that the migration escrow
 * checks. The leaf encoding is fixed byte for byte, the root is a function
 * of the transaction set and not of its order, every transaction carries a
 * proof that verifies for every shape of tree, and no tampering verifies.
 */

import { keccak256 } from "js-sha3";

import { keccak256Hashing } from "../../../main/typescript/cryptography/hashing";
import {
  PlanTransaction,
  buildPlanTree,
  normalizeBytes32,
  planBlock,
  planBody,
  planBodyHex,
  planBlockRoot,
  planBlockSize,
  planDepth,
  planLeafHash,
  planMerkleRoot,
  readPlanBody,
  verifyPlanBlock,
  verifyPlanInclusion,
} from "../../../main/typescript/migration/plan-digest";
import {
  deliveredValueOf,
  digestOfValue,
  planTransactionOf,
} from "../../../main/typescript/migration/plan";

const hashing = keccak256Hashing;

function tx(layer: number, key: string, value: string): PlanTransaction {
  return { layer, key, value };
}

/**
 * The leaf computed here independently of the module under test: the
 * encoding is built by hand, and the library is asked for one digest.
 */
function independentLeaf(layer: number, key: string, value: string): string {
  const keyBytes = Buffer.from(key, "utf8");
  const header = Buffer.alloc(8);
  header.writeUInt32BE(layer, 0);
  header.writeUInt32BE(keyBytes.length, 4);
  const digest = keccak256(
    Buffer.concat([header, keyBytes, Buffer.from(value, "utf8")]),
  );
  return `0x${digest}`;
}

/** The leaf of the transaction (0, "k1", "10"), by a Keccak-256 outside the package. */
const PINNED_LEAF =
  "0xe66208a47c07a630a4d077f288bba7bd7e9f030e61687d9446d35f92d32ed0c6";

/**
 * The root of the plan of the transactions (i % 3, k followed by i, v
 * followed by i) for i below 13, by the same.
 */
const PINNED_ROOT =
  "0xf70f8dc47b5822b9f215391a4c3d272e16cbec57e6230c473ad86271d8fdd442";

/** The plan of the pinned root. */
const PINNED_PLAN = Array.from({ length: 13 }, (_, i) =>
  tx(i % 3, `k${i}`, `v${i}`),
);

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
    // Two digests computed outside the package and outside its library: the
    // reference above shares the library with the module under test.
    expect(planLeafHash(hashing, tx(0, "k1", "10"))).toBe(PINNED_LEAF);
    expect(buildPlanTree(hashing, PINNED_PLAN).root).toBe(PINNED_ROOT);
  });

  test("the encoding binds the layer, the key and the value", () => {
    const base = planLeafHash(hashing, tx(0, "k", "v"));
    expect(planLeafHash(hashing, tx(1, "k", "v"))).not.toBe(base);
    expect(planLeafHash(hashing, tx(0, "k2", "v"))).not.toBe(base);
    expect(planLeafHash(hashing, tx(0, "k", "v2"))).not.toBe(base);
  });

  test("the body of a transaction is what a block carries at digest: its bytes by hand, and what a reader makes of them", () => {
    const entry = tx(0, "k1", "10");
    // The layer and the length of the key as uint32 in big-endian order,
    // then the key and the value in UTF-8.
    expect(planBodyHex(entry)).toBe("0x00000000000000026b313130");
    expect([...planBody(entry)]).toEqual([
      0, 0, 0, 0, 0, 0, 0, 2, 0x6b, 0x31, 0x31, 0x30,
    ]);
    // The leaf is the digest of the bytes of the body.
    expect(planLeafHash(hashing, entry)).toBe(PINNED_LEAF);
    const read = readPlanBody(hashing, planBodyHex(entry));
    expect(read).toEqual({
      layer: 0,
      key: "k1",
      value: "10",
      leaf: PINNED_LEAF,
    });
    // The same round trip over keys and values of unusual shapes, and over
    // the largest layer.
    const others: PlanTransaction[] = [
      tx(7, "ledger/account:0x01", '{"balance":"10"}'),
      tx(1, "clé-🔐", ""),
      tx(2, "x".repeat(300), "v".repeat(700)),
      tx(0xffffffff, "k", `0x${"ab".repeat(32)}`),
    ];
    for (const other of others) {
      expect(readPlanBody(hashing, planBodyHex(other))).toEqual({
        layer: other.layer,
        key: other.key,
        value: other.value,
        leaf: planLeafHash(hashing, other),
      });
    }
    // The bytes are hashed as they are: the same body in upper case is the
    // same leaf.
    const upper = `0x${planBodyHex(entry).slice(2).toUpperCase()}`;
    expect(readPlanBody(hashing, upper)).toEqual(read);
    // Under another key a value is another leaf: an identifier cannot be
    // moved from one entry of a block to another without changing the block.
    // The leaf a reader computes is the one the plan computes.
    const underAnotherKey = readPlanBody(
      hashing,
      planBodyHex(tx(0, "k2", "10")),
    );
    expect(underAnotherKey?.leaf).not.toBe(PINNED_LEAF);
    expect(underAnotherKey?.leaf).toBe(
      planLeafHash(hashing, tx(0, "k2", "10")),
    );
  });

  test("a text that is not the body of a transaction reads as none", () => {
    const entry = planBodyHex(tx(0, "k1", "10"));
    const none: readonly string[] = [
      // Nothing, a prefix alone, shorter than the header.
      "",
      "0x",
      "0x00",
      "0x00000000",
      // A header that names no key.
      "0x0000000000000000",
      planBodyHex(tx(0, "", "10")),
      // A key of three bytes where the body holds two.
      "0x00000000000000036b31",
      // Not hex, without its prefix, an odd number of digits.
      "0xzz",
      entry.slice(2),
      `${entry}0`,
    ];
    expect(none).toHaveLength(10);
    for (const text of none) {
      expect(readPlanBody(hashing, text)).toBeUndefined();
    }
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
    const tree = buildPlanTree(hashing, PINNED_PLAN);
    expect(tree.root).toBe(PINNED_ROOT);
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

  test("a block is one node of the plan tree: the blocks partition the leaves, and each proof verifies from its level up", () => {
    const other = `0x${"ab".repeat(32)}`;
    for (let count = 1; count <= 40; count += 1) {
      const tree = buildPlanTree(
        hashing,
        Array.from({ length: count }, (_, i) => tx(i % 3, `k${i}`, `v${i}`)),
      );
      for (const maxSize of [1, 2, 4, 8, 16, 64]) {
        let firstIndex = 0;
        let blocks = 0;
        while (firstIndex < count) {
          const blockSize = planBlockSize(count, firstIndex, maxSize);
          // Aligned and complete, and never larger than the bound.
          expect(blockSize).toBeGreaterThanOrEqual(1);
          expect(blockSize).toBeLessThanOrEqual(maxSize);
          expect(firstIndex % blockSize).toBe(0);
          expect(firstIndex + blockSize).toBeLessThanOrEqual(count);
          const block = planBlock(tree, firstIndex, blockSize);
          // The block is the node at its place on the level of its size.
          expect(block.blockRoot).toBe(
            tree.levels[Math.log2(blockSize)][firstIndex / blockSize],
          );
          expect(block.proof).toHaveLength(tree.depth - Math.log2(blockSize));
          expect(
            verifyPlanBlock(
              hashing,
              block.blockRoot,
              firstIndex,
              blockSize,
              block.proof,
              tree.root,
              count,
            ),
          ).toBe(true);
          // The root the core computes from the leaves of the block.
          expect(
            planBlockRoot(
              hashing,
              tree.leaves.slice(firstIndex, firstIndex + blockSize),
            ),
          ).toBe(block.blockRoot);
          // The largest block: twice its size is too large, misaligned, or
          // reaches beyond the plan.
          const doubled = blockSize * 2;
          expect(
            doubled > maxSize ||
              firstIndex % doubled !== 0 ||
              firstIndex + doubled > count,
          ).toBe(true);
          // Nothing that was tampered with verifies: another root; a proof
          // with a sibling missing (a block that is the whole plan has none
          // to miss); the root and the proof of a block claimed one place on.
          expect(
            verifyPlanBlock(
              hashing,
              other,
              firstIndex,
              blockSize,
              block.proof,
              tree.root,
              count,
            ),
          ).toBe(false);
          if (block.proof.length > 0) {
            expect(
              verifyPlanBlock(
                hashing,
                block.blockRoot,
                firstIndex,
                blockSize,
                block.proof.slice(1),
                tree.root,
                count,
              ),
            ).toBe(false);
            expect(
              verifyPlanBlock(
                hashing,
                block.blockRoot,
                firstIndex,
                blockSize,
                [...block.proof.slice(1), other],
                tree.root,
                count,
              ),
            ).toBe(false);
          }
          if (firstIndex + blockSize < count) {
            expect(
              verifyPlanBlock(
                hashing,
                block.blockRoot,
                firstIndex + blockSize,
                blockSize,
                block.proof,
                tree.root,
                count,
              ),
            ).toBe(false);
          }
          firstIndex += blockSize;
          blocks += 1;
        }
        expect(firstIndex).toBe(count);
        expect(blocks).toBeGreaterThanOrEqual(1);
      }
    }
  });

  test("a block that is the whole plan has the root of the plan and no proof; one that is not aligned is refused", () => {
    const sixteen = buildPlanTree(
      hashing,
      Array.from({ length: 16 }, (_, i) => tx(0, `k${i}`, `v${i}`)),
    );
    const whole = planBlock(sixteen, 0, 16);
    expect(whole.blockRoot).toBe(sixteen.root);
    expect(whole.proof).toEqual([]);
    expect(planBlockSize(16, 0, 16)).toBe(16);
    expect(planBlockSize(16, 0, 1024)).toBe(16);
    // Not aligned, not complete, not a power of two, beyond the plan.
    expect(() => planBlock(sixteen, 2, 4)).toThrow("not aligned and complete");
    expect(() => planBlock(sixteen, 8, 16)).toThrow("not aligned and complete");
    expect(() => planBlock(sixteen, 0, 3)).toThrow("not aligned and complete");
    expect(() => planBlock(sixteen, 12, 8)).toThrow("not aligned and complete");
    expect(() => planBlock(sixteen, 0, 0)).toThrow("not aligned and complete");
    expect(() => planBlock(sixteen, -4, 4)).toThrow("not aligned and complete");
    expect(() => planBlockRoot(hashing, sixteen.leaves.slice(0, 3))).toThrow(
      "a power of two",
    );
    expect(() => planBlockRoot(hashing, [])).toThrow("a power of two");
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

describe("The transaction of a plan under a granularity", () => {
  const value = "value-1";
  /** The digest of the value by the library alone: 0x and 64 hex digits. */
  const digestOfTheValue = `0x${keccak256(Buffer.from(value, "utf8"))}`;

  test("the digest of a value is keccak-256 over its UTF-8 bytes, as 0x and 64 hex digits", () => {
    for (const text of [
      "",
      "10",
      "clé-🔐",
      "x".repeat(700),
      "0x" + "ab".repeat(32),
    ]) {
      expect(digestOfValue(hashing, text)).toBe(
        `0x${keccak256(Buffer.from(text, "utf8"))}`,
      );
    }
    expect(digestOfTheValue).toMatch(/^0x[0-9a-f]{64}$/);
  });

  test("at digest a transaction holds the digest of its value; at the other levels it holds the value", () => {
    for (const level of ["packed", "packed-digest"] as const) {
      expect(planTransactionOf(hashing, 2, "k1", value, level)).toEqual({
        layer: 2,
        key: "k1",
        value,
      });
    }
    expect(planTransactionOf(hashing, 2, "k1", value, "digest")).toEqual({
      layer: 2,
      key: "k1",
      value: digestOfTheValue,
    });
    // The plan of that level therefore has other leaves than the plan of the
    // other levels: its digest d* is its own.
    expect(
      planLeafHash(
        hashing,
        planTransactionOf(hashing, 2, "k1", value, "digest"),
      ),
    ).not.toBe(planLeafHash(hashing, tx(2, "k1", value)));
  });

  test("what the escrow delivers for an entry of the view follows the level, and at digest is the leaf of the plan's transaction", () => {
    const source = tx(2, "k1", value);
    expect(deliveredValueOf(source, "packed")).toBe(value);
    expect(deliveredValueOf(source, "packed-digest")).toBeUndefined();
    const atDigest = deliveredValueOf(source, "digest");
    expect(atDigest).toBe(
      planLeafHash(
        hashing,
        planTransactionOf(hashing, 2, "k1", value, "digest"),
      ),
    );
    // Not the leaf of the value itself: the plan names no value at digest.
    expect(atDigest).not.toBe(planLeafHash(hashing, source));
  });
});
