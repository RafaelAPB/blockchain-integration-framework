/*
 * The hashing of the chaincode package and its tree, executed and checked
 * against the core. A compile check alone does not show that the hashing
 * runs: the library exports functions and no class, and a digest that
 * throws is caught only by running it.
 *
 * The files of the chaincode are loaded here by their path at run time, not
 * by an import: the build of the plugin lists the plan digest and the escrow
 * rules of the chaincode among its files, and no other file of it, so an
 * import of its hashing or of its tree would fail that build. They are
 * loaded once, by the first test that runs them, after the test that reads
 * what they import.
 *
 * The core is the reference: the same digests over the same parts, the same
 * root for a tree, and the same plan tree with its proofs when the copies of
 * the plan digest and of the escrow rules that the chaincode holds are run
 * with the hashing of the chaincode.
 */

import { createHash } from "crypto";
import { readFileSync } from "fs";
import { resolve } from "path";

import * as ts from "typescript";

import type {
  EscrowResult,
  EscrowState,
} from "../../../main/typescript/migration/escrow-rules";
import { keccak256Hashing } from "../../../main/typescript/cryptography/hashing";
import {
  buildMerkleTree,
  emptyMerkleRoot,
  merkleLeafHash,
  merkleValueHash,
  verifyMerkleInclusion,
} from "../../../main/typescript/cryptography/merkle";
import * as corePlan from "../../../main/typescript/migration/plan-digest";
import { Hashing } from "../../../main/typescript/migration/plan-digest";
import { buildEscrowFixture } from "../utils/escrow-fixture";

const CHAINCODE_SRC = resolve(
  __dirname,
  "../../../main/typescript/chaincode/ares-kv/chaincode-typescript/src",
);

/** A file of the chaincode's sources, loaded by its path. */
function chaincodeFile<T extends object>(name: string): T {
  return jest.requireActual<T>(resolve(CHAINCODE_SRC, `${name}.ts`));
}

/** The tree of the chaincode: a root over leaves, and the two hashes a leaf is made of. */
interface ChaincodeMerkle {
  merkleRootOf(
    leaves: ReadonlyArray<{ readonly key: string; readonly value: string }>,
  ): string;
  merkleValueHash(value: string): string;
  merkleLeafHash(key: string, valueHash: string): string;
  emptyMerkleRoot(): string;
}

/** What runs here of the chaincode: its hashing, its tree, and the copies it holds of the plan digest and of the escrow rules. */
interface TheChaincode {
  readonly hashing: Hashing;
  readonly merkle: ChaincodeMerkle;
  readonly plan: typeof corePlan;
  readonly rules: typeof import("../../../main/typescript/migration/escrow-rules");
}

let loaded: TheChaincode | undefined;

/** The sources of the chaincode, loaded on the first call and kept. */
function theChaincode(): TheChaincode {
  if (loaded === undefined) {
    loaded = {
      hashing: chaincodeFile<{ readonly keccak256Hashing: Hashing }>("hashing")
        .keccak256Hashing,
      merkle: chaincodeFile<ChaincodeMerkle>("merkle"),
      plan: chaincodeFile<typeof corePlan>("plan-digest"),
      rules:
        chaincodeFile<
          typeof import("../../../main/typescript/migration/escrow-rules")
        >("escrow-rules"),
    };
  }
  return loaded;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** The digest of the core over parts, in hex. */
const coreDigest = (parts: readonly Uint8Array[]): string =>
  hex(keccak256Hashing.keccak256(parts));

/** The digest of the chaincode over the same parts. */
const chaincodeDigest = (parts: readonly Uint8Array[]): string =>
  hex(theChaincode().hashing.keccak256(parts));

/** The UTF-8 bytes of a text. */
const utf8 = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, "utf8"));

/** Two digests that must be one text: the label names the case when they are not. */
function expectSame(actual: string, expected: string, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: ${actual} is not ${expected}`);
  }
}

/** Pseudo-random bytes: sha256 of a seed and a counter, the same at every run. */
function randomBytes(seed: string, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let block = 0; block * 32 < length; block += 1) {
    const digest = createHash("sha256").update(`${seed}:${block}`).digest();
    out.set(digest.subarray(0, Math.min(32, length - block * 32)), block * 32);
  }
  return out;
}

/**
 * A text of well-formed code points, ASCII, accents, CJK and astral: a key
 * or a value as a ledger serves it.
 *
 * Well-formed on purpose: a text that carries an unpaired surrogate is the
 * case of the test of its own.
 */
function randomText(seed: string, length: number): string {
  const bytes = randomBytes(seed, length * 4);
  const codes: number[] = [];
  for (let index = 0; index < length; index += 1) {
    const [kind, first, second, third] = bytes.subarray(
      index * 4,
      index * 4 + 4,
    );
    const range = kind % 4;
    codes.push(
      range === 0
        ? 0x20 + (first % 0x5f)
        : range === 1
          ? 0xc0 + (first % 0x40)
          : range === 2
            ? 0x4e00 + (((first << 8) | second) % 0x4000)
            : 0x10000 + (((first << 16) | (second << 8) | third) % 0x100000),
    );
  }
  return String.fromCodePoint(...codes);
}

/** A rate of Keccak-256 is 136 bytes: the padding and the blocks change around it. */
const LENGTHS = [0, 55, 56, 135, 136, 137, 271, 272, 273, 4096, 100_000];

/** A message for every length, and the digest of each by the core. */
const MESSAGES = LENGTHS.map((length) => {
  const message = randomBytes("message", length);
  return { length, message, digest: coreDigest([message]) };
});

/** The digest of the empty message. */
const EMPTY_DIGEST =
  "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";

/**
 * Where a message is cut in two: every boundary up to 4096 bytes, and
 * beyond, the boundaries around every block of 136 bytes and every boundary
 * of its last 137 bytes, where the padding is laid.
 */
function boundariesOf(length: number): number[] {
  if (length <= 4096) {
    return Array.from({ length: length + 1 }, (_, index) => index);
  }
  const boundaries = new Set<number>([0, length]);
  for (let block = 0; block * 136 <= length; block += 1) {
    for (const delta of [-1, 0, 1]) {
      const split = block * 136 + delta;
      if (split >= 0 && split <= length) {
        boundaries.add(split);
      }
    }
  }
  for (let split = length - 137; split < length; split += 1) {
    boundaries.add(split);
  }
  return [...boundaries].sort((left, right) => left - right);
}

/** The message in one-byte parts. */
function oneBytePartsOf(message: Uint8Array): Uint8Array[] {
  return Array.from(message, (_, index) => message.subarray(index, index + 1));
}

/** The message cut in parts of uneven lengths, a fixed cycle; the last part may be shorter. */
function unevenPartsOf(message: Uint8Array): Uint8Array[] {
  const lengths = [1, 7, 55, 134, 136, 200, 3];
  const parts: Uint8Array[] = [];
  let offset = 0;
  let rank = 0;
  while (offset < message.length) {
    const end = Math.min(
      message.length,
      offset + lengths[rank % lengths.length],
    );
    parts.push(message.subarray(offset, end));
    offset = end;
    rank += 1;
  }
  return parts;
}

/** Published digests of Keccak-256; ares-hash-library.test.ts names their sources. */
const KNOWN_ANSWERS: readonly {
  readonly message: Uint8Array;
  readonly digest: string;
}[] = [
  {
    message: utf8(""),
    digest: "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
  },
  {
    message: utf8("abc"),
    digest: "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
  },
  {
    message: utf8("Transfer(address,address,uint256)"),
    digest: "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  },
  {
    message: utf8(
      "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)",
    ),
    digest: "6e71edae12b1b97f4d1f60370fef10105fa2faae0126114a169c64845d6126c9",
  },
];

/** One leaf, the sizes where a node is paired with itself, and a large tree. */
const SIZES = [1, 2, 3, 17, 1000];

/** Random leaves of a size: keys that differ by their prefix, values of uneven lengths. */
function leavesOf(
  count: number,
): { readonly key: string; readonly value: string }[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `${index}/${randomText(`key-${count}`, 1 + (index % 9))}`,
    value: randomText(`value-${count}-${index}`, index % 40),
  }));
}

describe("The hashing of the chaincode", () => {
  test("the hashing and the tree of the chaincode name js-sha3 and their own files only", () => {
    for (const file of ["hashing.ts", "merkle.ts"]) {
      const source = readFileSync(resolve(CHAINCODE_SRC, file), "utf8");
      const imported = ts
        .preProcessFile(source)
        .importedFiles.map((item) => item.fileName);
      expect(
        imported.filter((name) => name !== "js-sha3" && !name.startsWith("./")),
      ).toEqual([]);
    }
  });

  test("the chaincode digests the known answers of Keccak-256, as the core does", () => {
    for (const { message, digest } of KNOWN_ANSWERS) {
      const label = hex(message);
      expectSame(chaincodeDigest([message]), digest, label);
      expectSame(coreDigest([message]), digest, label);
    }
  });

  test("the chaincode digests as the core: every length, every boundary, every cut", () => {
    const empty = new Uint8Array(0);
    for (const { length, message, digest } of MESSAGES) {
      const label = `${length} bytes`;
      expectSame(chaincodeDigest([message]), digest, label);
      expectSame(chaincodeDigest([empty, message, empty]), digest, label);
      expectSame(chaincodeDigest(oneBytePartsOf(message)), digest, label);
      expectSame(chaincodeDigest(unevenPartsOf(message)), digest, label);
      for (const split of boundariesOf(length)) {
        expectSame(
          chaincodeDigest([
            message.subarray(0, split),
            message.subarray(split),
          ]),
          digest,
          `${label}, cut at ${split}`,
        );
      }
    }
    expectSame(chaincodeDigest([]), EMPTY_DIGEST, "no part");
    // The digest is a fresh array of 32 bytes each time.
    const { hashing } = theChaincode();
    const first = hashing.keccak256([Uint8Array.of(1)]);
    const second = hashing.keccak256([Uint8Array.of(1)]);
    expect(first).toBeInstanceOf(Uint8Array);
    expect(first).toHaveLength(32);
    expect(second).not.toBe(first);
  });

  test("the tree of the chaincode is the tree of the core, and the proofs of the core verify under its root", () => {
    const { merkle } = theChaincode();
    expectSame(merkle.emptyMerkleRoot(), emptyMerkleRoot(), "the empty tree");
    for (const count of SIZES) {
      const leaves = leavesOf(count);
      const label = `${count} leaves`;
      const tree = buildMerkleTree(leaves);
      const root = merkle.merkleRootOf(leaves);
      expectSame(root, tree.root, label);
      for (const leaf of leaves) {
        const proof = tree.proofs[leaf.key];
        if (proof === undefined) {
          throw new Error(`no proof for ${leaf.key}`);
        }
        expectSame(
          merkle.merkleValueHash(leaf.value),
          merkleValueHash(leaf.value),
          label,
        );
        expectSame(
          merkle.merkleLeafHash(leaf.key, proof.leafHash),
          merkleLeafHash(leaf.key, proof.leafHash),
          label,
        );
        // Every proof of the core verifies against the root of the
        // chaincode, and nothing tampered with does.
        expect(verifyMerkleInclusion(leaf.key, leaf.value, proof, root)).toBe(
          true,
        );
        expect(
          verifyMerkleInclusion(leaf.key, `${leaf.value}x`, proof, root),
        ).toBe(false);
      }
      // Every aligned and complete subtree of a power-of-two size: the
      // nodes of every level, root by root.
      for (let size = 1; size <= count; size *= 2) {
        for (let first = 0; first + size <= count; first += size) {
          const block = leaves.slice(first, first + size);
          expectSame(
            merkle.merkleRootOf(block),
            buildMerkleTree(block).root,
            `${label}, the subtree at ${first} of ${size}`,
          );
        }
      }
    }
  });

  test("the tree of the chaincode is the tree of the core on a text that carries an unpaired surrogate", () => {
    const { merkle } = theChaincode();
    // Node and the library write different bytes for a lone surrogate, and
    // the encoder of the library drops the character after it: the core and
    // the chaincode both digest the bytes Node writes, or their roots part
    // on such a text.
    const illFormed = [
      "value|\ud800",
      "value|\udc00",
      "key\udbff|",
      "\ud83dvalue",
      "a|b\udfff c",
    ];
    for (const value of illFormed) {
      const leaves = [
        { key: "a", value },
        { key: `k${value}`, value: "v" },
        { key: "c", value: `${value}${value}` },
      ];
      const tree = buildMerkleTree(leaves);
      expectSame(
        merkle.merkleRootOf(leaves),
        tree.root,
        "a tree over an unpaired surrogate",
      );
      for (const leaf of leaves) {
        const valueHash = merkleValueHash(leaf.value);
        expectSame(merkle.merkleValueHash(leaf.value), valueHash, "a value");
        expectSame(
          merkle.merkleLeafHash(leaf.key, valueHash),
          merkleLeafHash(leaf.key, valueHash),
          "a leaf",
        );
      }
    }
  });

  test("the plan tree of the chaincode, built and verified with the hashing of the chaincode, is the one of the core", () => {
    const { hashing, plan } = theChaincode();
    for (const count of SIZES) {
      const transactions = leavesOf(count).map((leaf, index) => ({
        layer: index % 4,
        key: leaf.key,
        value: leaf.value,
      }));
      const core = corePlan.buildPlanTree(keccak256Hashing, transactions);
      const chaincode = plan.buildPlanTree(hashing, transactions);
      expect(chaincode).toEqual(core);
      for (const entry of core.transactions) {
        expect(
          plan.verifyPlanInclusion(
            hashing,
            entry,
            entry.index,
            entry.proof,
            chaincode.root,
            count,
          ),
        ).toBe(true);
        expect(
          plan.verifyPlanInclusion(
            hashing,
            { ...entry, value: `${entry.value}x` },
            entry.index,
            entry.proof,
            chaincode.root,
            count,
          ),
        ).toBe(false);
        expectSame(
          plan.planLeafHash(hashing, entry),
          corePlan.planLeafHash(keccak256Hashing, entry),
          `${count} leaves`,
        );
      }
    }
  });

  test("the escrow rules the chaincode holds, run with the hashing of the chaincode, take the fixture plans to a commit", () => {
    const { hashing, rules } = theChaincode();
    const fixture = buildEscrowFixture();
    const record = fixture.members.slice(0, fixture.quorum);
    for (const plan of fixture.cases) {
      const committee = rules.createEscrow(fixture.members, fixture.quorum);
      if (typeof committee === "string") {
        throw new Error(committee);
      }
      let state = committee;
      for (const member of record) {
        state = accepted(
          rules.prepareEscrow(
            hashing,
            state,
            plan.cStar,
            plan.dStar,
            plan.leafCount,
            plan.depth,
            member,
          ),
          "prepare",
        );
      }
      for (const tx of plan.transactions) {
        state = accepted(
          rules.storeBatchEscrow(
            hashing,
            state,
            plan.cStar,
            plan.dStar,
            rules.singleEntryBatch(hashing, tx, tx.index, tx.proof, "packed"),
          ),
          "storeBatch",
        );
      }
      for (const member of record) {
        state = accepted(
          rules.approveEscrow(state, plan.cStar, plan.dStar, member),
          "approve",
        );
      }
      const committed = rules.commitEscrow(state);
      if (!committed.ok) {
        throw new Error(`commit refused: ${committed.violation}`);
      }
      expect(committed.state.phase).toBe("COMMITTED");
      expect(committed.state.commit?.transactionCount).toBe(plan.leafCount);
    }
  });
});

/** The state of an accepted call; the name of a refused one is the failure. */
function accepted(result: EscrowResult, step: string): EscrowState {
  if (!result.ok) {
    throw new Error(`${step} refused: ${result.violation}`);
  }
  return result.state;
}
