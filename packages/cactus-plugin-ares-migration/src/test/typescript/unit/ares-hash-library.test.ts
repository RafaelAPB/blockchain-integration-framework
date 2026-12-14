/*
 * The hash library of the core, against what shares no code with it.
 *
 * The known answers are published digests of Keccak-256. The differential
 * reference is the library the package digested with before js-sha3 (sha3
 * 2.1.4), which is kept for the tests: Node names no Keccak among its hashes,
 * and its `sha3-256` pads as FIPS 202 asks and not as Keccak, so it can never
 * be the reference.
 *
 * What must hold is that the core digests exactly what it digested before,
 * over bytes and over texts, whatever the way the parts are cut.
 */

import { createHash } from "crypto";

import { Keccak } from "sha3";

import {
  canonicalJson,
  keccak256Bytes,
  keccak256Hex,
} from "../../../main/typescript/cryptography/canonical";
import { keccak256Hashing } from "../../../main/typescript/cryptography/hashing";
import { keccak256Utf8 } from "../../../main/typescript/ledgers/oracle-scenario";
import {
  buildMerkleTree,
  emptyMerkleRoot,
  merkleLeafHash,
  merkleRootOf,
  merkleValueHash,
  verifyMerkleInclusion,
} from "../../../main/typescript/cryptography/merkle";

/** The bytes of a text in UTF-8, as Node writes them. */
const utf8 = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, "utf8"));

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** The digest of the core over parts, in hex. */
function digestOf(parts: readonly Uint8Array[]): string {
  return hex(keccak256Hashing.keccak256(parts));
}

/** The reference over parts: the library the package digested with before. */
function referenceOf(...parts: readonly Uint8Array[]): string {
  const hash = new Keccak(256);
  for (const part of parts) {
    hash.update(Buffer.from(part));
  }
  return hash.digest("hex");
}

/** The reference over a text, fed as a text: its UTF-8 bytes as Node writes them. */
function referenceOfText(text: string): string {
  return new Keccak(256).update(text).digest("hex");
}

/** Two digests that must be one text: the label names the case when they are not. */
function expectSame(actual: string, expected: string, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: ${actual} is not ${expected}`);
  }
}

/** What a call throws; a call that returns is the failure. */
function errorOf(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error("the call did not throw");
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

/** A rate of Keccak-256 is 136 bytes: the padding and the blocks change around it. */
const LENGTHS = [0, 55, 56, 135, 136, 137, 271, 272, 273, 4096, 100_000];

/** A message for every length, and the digest of each by the reference. */
const MESSAGES = LENGTHS.map((length) => {
  const message = randomBytes("message", length);
  return { length, message, digest: referenceOf(message) };
});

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

/** The digest of the empty message. */
const EMPTY_DIGEST =
  "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";

/** Published digests of Keccak-256, with the source of each. */
const KNOWN_ANSWERS: readonly {
  readonly message: Uint8Array;
  readonly digest: string;
}[] = [
  // The known-answer tests of the Keccak team (KeccakKAT-256), Len = 0.
  {
    message: utf8(""),
    digest: "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
  },
  // The same tests, Len = 24 (the message is 616263).
  {
    message: utf8("abc"),
    digest: "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
  },
  // The examples of the README of js-sha3: three texts, the last one outside ASCII.
  {
    message: utf8("The quick brown fox jumps over the lazy dog"),
    digest: "4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15",
  },
  {
    message: utf8("The quick brown fox jumps over the lazy dog."),
    digest: "578951e24efd62a3d63a86f7cd19aaa53c898fe287d2552133220370240b572d",
  },
  {
    message: utf8("中文"),
    digest: "70a2b6579047f0a977fcb5e9120a4e07067bea9abb6916fbc2d13ffb9a4e4eee",
  },
  // ERC-20 (EIP-20): the topic of its Transfer event.
  {
    message: utf8("Transfer(address,address,uint256)"),
    digest: "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  },
  // ERC-20 (EIP-20): the topic of its Approval event.
  {
    message: utf8("Approval(address,address,uint256)"),
    digest: "8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925",
  },
  // EIP-2612: the type hash of its Permit struct.
  {
    message: utf8(
      "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)",
    ),
    digest: "6e71edae12b1b97f4d1f60370fef10105fa2faae0126114a169c64845d6126c9",
  },
];

/** Texts a key or a value can carry, among them unpaired surrogates. */
const code = String.fromCharCode;
const TEXTS = [
  "",
  "a",
  "abc",
  "é",
  "中文",
  "🔐",
  code(0xd800),
  code(0xdc00),
  `a${code(0xd800)}b`,
  `${code(0xd800)}${code(0xdc00)}`,
  `${code(0xdc00)}${code(0xd800)}`,
  `a${code(0)}b`,
  `${code(0x7f)}${code(0xfeff)}`,
  "leaf|empty",
  "x".repeat(300),
];

/** A fixed 32-byte value, in the form the tree writes its hashes in. */
const HASH = `0x${"ab".repeat(32)}`;

describe("The hash library of the core", () => {
  test("the known answers of Keccak-256", () => {
    for (const { message, digest } of KNOWN_ANSWERS) {
      const label = hex(message);
      // The core, and the reference: a reference that disagreed with a
      // published digest could not stand for the core in the other tests.
      expectSame(digestOf([message]), digest, label);
      expectSame(referenceOf(message), digest, label);
      // However the message is cut.
      expectSame(digestOf([new Uint8Array(0), message]), digest, label);
      expectSame(digestOf(oneBytePartsOf(message)), digest, label);
      expectSame(digestOf(unevenPartsOf(message)), digest, label);
    }
  });

  test("sha3-256 of Node is not Keccak-256: it pads as FIPS 202 asks", () => {
    // Why Node cannot be the reference above: the empty message already
    // gives two digests.
    expect(createHash("sha3-256").update("").digest("hex")).not.toBe(
      EMPTY_DIGEST,
    );
    expect(createHash("sha3-256").update(utf8("abc")).digest("hex")).not.toBe(
      KNOWN_ANSWERS[1]?.digest,
    );
  });

  test("random messages equal the reference at the lengths where the padding and the blocks change", () => {
    for (const { length, message, digest } of MESSAGES) {
      expectSame(digestOf([message]), digest, `${length} bytes`);
      // The same bytes as a window of a larger buffer, and as a Buffer.
      const backing = new Uint8Array(length + 2);
      backing.set(message, 1);
      expectSame(
        digestOf([backing.subarray(1, length + 1)]),
        digest,
        `${length} bytes in a window`,
      );
      expectSame(
        digestOf([Buffer.from(message)]),
        digest,
        `${length} bytes as a Buffer`,
      );
    }
  });

  test("a message cut at every boundary digests as its concatenation", () => {
    for (const { length, message, digest } of MESSAGES) {
      for (const split of boundariesOf(length)) {
        expectSame(
          digestOf([message.subarray(0, split), message.subarray(split)]),
          digest,
          `${length} bytes, cut at ${split}`,
        );
      }
    }
  });

  test("an empty part, one-byte parts and uneven parts change nothing", () => {
    const empty = new Uint8Array(0);
    for (const { length, message, digest } of MESSAGES) {
      const label = `${length} bytes`;
      expectSame(digestOf([empty, message]), digest, label);
      expectSame(digestOf([message, empty]), digest, label);
      expectSame(digestOf([empty, message, empty]), digest, label);
      expectSame(digestOf(oneBytePartsOf(message)), digest, label);
      expectSame(digestOf(unevenPartsOf(message)), digest, label);
      // An empty part between two parts, at every ninety-seventh boundary.
      for (const split of boundariesOf(length).filter(
        (_, index) => index % 97 === 0,
      )) {
        expectSame(
          digestOf([
            message.subarray(0, split),
            empty,
            message.subarray(split),
          ]),
          digest,
          `${label}, an empty part at ${split}`,
        );
      }
      // An empty part around every uneven part.
      const scattered = unevenPartsOf(message).flatMap((part) => [
        empty,
        part,
        empty,
      ]);
      expectSame(digestOf(scattered), digest, label);
    }
  });

  test("no part is the empty message", () => {
    expect(digestOf([])).toBe(EMPTY_DIGEST);
    expect(digestOf([new Uint8Array(0)])).toBe(EMPTY_DIGEST);
    expect(digestOf([new Uint8Array(0), new Uint8Array(0)])).toBe(EMPTY_DIGEST);
    expect(referenceOf()).toBe(EMPTY_DIGEST);
  });

  test("the digest is a fresh array of 32 bytes, and the parts are left as they were", () => {
    const part = Uint8Array.from([1, 2, 3]);
    const first = keccak256Hashing.keccak256([part]);
    const second = keccak256Hashing.keccak256([part]);
    expect(first).toBeInstanceOf(Uint8Array);
    expect(first).toHaveLength(32);
    expect(hex(first)).toBe(referenceOf(part));
    expect(second).not.toBe(first);
    first.fill(0);
    expect(hex(keccak256Hashing.keccak256([part]))).toBe(referenceOf(part));
    expect(Array.from(part)).toEqual([1, 2, 3]);
  });

  test("a part that is not an array of bytes is digested as a Buffer reads it", () => {
    const backing = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    // An array of 16-bit units over the bytes above: the low byte of each.
    const words = new Uint16Array(backing.buffer, 2, 2);
    expectSame(
      digestOf([words as unknown as Uint8Array]),
      referenceOf(Buffer.from(words)),
      "16-bit units",
    );
    // A plain array: each value cut to a byte.
    const values = [300, -1, 2];
    expectSame(
      digestOf([values as unknown as Uint8Array]),
      digestOf([Uint8Array.of(44, 255, 2)]),
      "a plain array",
    );
    // A part that is nothing of the kind is refused with a TypeError, not
    // digested as zeros.
    for (const part of [null, 5, undefined]) {
      const error = errorOf(() =>
        keccak256Hashing.keccak256([part as unknown as Uint8Array]),
      );
      // A Buffer throws it, and under a test runner a Buffer is not of the
      // realm of this file: the name of the error is read, not its class.
      expect((error as Error).name).toBe("TypeError");
    }
  });
});

describe("The digests of a text in the core", () => {
  test("a text is digested as the bytes Node writes for it, an unpaired surrogate as the replacement character", () => {
    for (const text of TEXTS) {
      const label = hex(utf8(text));
      expectSame(
        merkleValueHash(text),
        referenceOfText(`value|${text}`),
        label,
      );
      expectSame(
        merkleLeafHash(text, HASH),
        referenceOfText(`leaf|${text}|${HASH}`),
        label,
      );
      expectSame(keccak256Utf8(text), `0x${referenceOfText(text)}`, label);
      const value = { key: text, list: [text, 1, null], [text]: text };
      expectSame(
        keccak256Hex(value),
        referenceOfText(canonicalJson(value)),
        label,
      );
      expectSame(hex(keccak256Bytes(value)), keccak256Hex(value), label);
    }
    expect(emptyMerkleRoot()).toBe(referenceOfText("leaf|empty"));
    // The replacement character alone, the bytes EF BF BD: an unpaired
    // surrogate comes to it.
    expect(keccak256Utf8(code(0xd800))).toBe(
      "0x395c830292afe91c21fe5a68e8bcded8ac367805c31fc216eed6147bf6213fdc",
    );
  });

  /** The first letters, each with the value of its rank: a tree of `count` leaves. */
  const ranked = (
    count: number,
  ): { readonly key: string; readonly value: string }[] =>
    Array.from({ length: count }, (_, index) => ({
      key: "abcdefghijklmnopqrstuvwxyz"[index],
      value: String(index + 1),
    }));

  /**
   * Trees whose root an implementation outside the package holds: four the
   * Solidity suite keeps as the output of the core, and {a: 1, b: 2, c: 3}
   * by another one.
   */
  const ROOTED_TREES: readonly [
    readonly { readonly key: string; readonly value: string }[],
    string,
  ][] = [
    [[], "2dd3331b6e2d74ac0fced7df7af0c7b70e4546e7c8855ac4bc1646db011ae4f4"],
    [
      ranked(1),
      "30bc224b894e587de5ded42447a66cd82d37b0e52dce580c33dd2e5011e7ffc4",
    ],
    [
      ranked(5),
      "9bb7d9b1fb27baf5abc7f1a2be27f7f4f2280e6420e9fb2d7334794404fad1bb",
    ],
    [
      ranked(8),
      "fbe9822f68b786fa0a7b54197b98fb327bc36b3b13d278a52bc09ae9fcca9ea1",
    ],
    [
      [
        { key: "a", value: "1" },
        { key: "b", value: "2" },
        { key: "c", value: "3" },
      ],
      "7ea4422dcadc8c05bf4338f06d7bb79f9e0a1bf32404c76dc882933fbbc70dbc",
    ],
  ];

  test("the roots of the tree are those the Solidity suite holds as the output of the core, and one more", () => {
    for (const [leaves, root] of ROOTED_TREES) {
      expect(buildMerkleTree(leaves).root).toBe(root);
    }
  });

  test("the root without the proofs is these roots, and the tree holds it on its last level", () => {
    for (const [leaves, root] of ROOTED_TREES) {
      expect(merkleRootOf(leaves)).toBe(root);
      const { levels } = buildMerkleTree(leaves);
      // No leaf: the empty root is no node of a level. One leaf: the leaf
      // is the root. More: the root is alone on the last level.
      if (leaves.length === 0) {
        expect(levels).toEqual([[]]);
      } else {
        expect(levels[levels.length - 1]).toEqual([root]);
      }
    }
  });

  test("a tree, its root and every proof, is the one the reference builds", () => {
    // Entries over the texts above, keys and values alike.
    const entries = TEXTS.flatMap((key, index) => [
      { key: `${index}/${key}`, value: TEXTS[(index * 7) % TEXTS.length] },
      { key: `z${key}${index}`, value: `${key}${key}` },
    ]);
    const tree = buildMerkleTree(entries);
    const leafOf = (key: string, value: string): string =>
      referenceOfText(`leaf|${key}|${referenceOfText(`value|${value}`)}`);
    const pairOf = (left: string, right: string): string =>
      referenceOfText(`${left}|${right}`);
    // The tree built here with the reference alone, level by level.
    let level = [...entries]
      .sort((left, right) =>
        left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
      )
      .map((entry) => leafOf(entry.key, entry.value));
    const levelsOfTheReference: string[][] = [level];
    while (level.length > 1) {
      const next: string[] = [];
      for (let index = 0; index < level.length; index += 2) {
        next.push(pairOf(level[index], level[index + 1] ?? level[index]));
      }
      level = next;
      levelsOfTheReference.push(next);
    }
    expect(tree.root).toBe(level[0]);
    // The nodes of every level are those of the reference.
    expect(tree.levels).toEqual(levelsOfTheReference);
    expect(Object.keys(tree.proofs)).toHaveLength(entries.length);
    for (const entry of entries) {
      const proof = tree.proofs[entry.key];
      if (proof === undefined) {
        throw new Error(`no proof for ${entry.key}`);
      }
      // The proof, walked with the reference, ends at the root.
      let current = leafOf(entry.key, entry.value);
      for (const node of proof.path) {
        current = node.siblingOnLeft
          ? pairOf(node.siblingHash, current)
          : pairOf(current, node.siblingHash);
      }
      expectSame(current, tree.root, entry.key);
      expect(
        verifyMerkleInclusion(entry.key, entry.value, proof, tree.root),
      ).toBe(true);
      expect(
        verifyMerkleInclusion(entry.key, `${entry.value}x`, proof, tree.root),
      ).toBe(false);
    }
  });
});
