/*
 * The differential fixtures of the migration escrow: plans whose digest,
 * leaf indices and proofs the protocol core computes here. The Foundry
 * suite (src/test/solidity) and the chaincode tests read the same file, so
 * the three implementations are checked against one arithmetic.
 *
 * The file is committed. ares-escrow-fixture.test.ts fails when it differs
 * from what the core computes. After a change of the plans or of the plan
 * digest, rewrite the file with `yarn run write:escrow-fixture`
 * (scripts/write-escrow-fixture.ts).
 *
 * Besides the JSON fields that the TypeScript tests read, each plan is
 * written once more as a byte string (`blob`), because the JSON reader of
 * Foundry turns strings that look like numbers or like hex into numbers.
 * The format is big-endian throughout:
 *
 *   leafCount (uint32) | depth (uint32) | cStar (32) | dStar (32) |
 *   for each transaction, by leaf index:
 *     layer (uint32) | key length (uint32) | key | value length (uint32) |
 *     value | leaf (32) | proof length (uint32) | proof (32 each)
 */

import { writeFileSync } from "fs";
import { resolve } from "path";

import { keccak256Hashing } from "../../../main/typescript/hashing";
import {
  PlanTransaction,
  buildPlanTree,
} from "../../../main/typescript/plan-digest";

/** One plan transaction with the data the escrow verifies it with. */
export interface FixtureTransaction {
  readonly layer: number;
  readonly key: string;
  readonly value: string;
  readonly index: number;
  readonly leaf: string;
  readonly proof: readonly string[];
}

/** One plan of the fixture. */
export interface FixtureCase {
  readonly name: string;
  /** A digest that stands for the digest of the consolidated view. */
  readonly cStar: string;
  readonly dStar: string;
  readonly leafCount: number;
  readonly depth: number;
  readonly transactions: readonly FixtureTransaction[];
  /** The same plan as a byte string, for the JSON reader of Foundry. */
  readonly blob: string;
}

export interface EscrowFixture {
  readonly quorum: number;
  readonly caseCount: number;
  /** The identities of the members as the core and the chaincode know them. */
  readonly members: readonly string[];
  /** The private keys of the members, from which Foundry derives their addresses. */
  readonly memberKeys: readonly string[];
  /** The private keys as one byte string (32 bytes each), for Foundry. */
  readonly memberKeysBlob: string;
  readonly cases: readonly FixtureCase[];
  /**
   * A plan that writes one key from two leaves. Both leaves verify against
   * its d*, and the escrow refuses the second one to stage: a key is written
   * by one leaf only (duplicate-key).
   */
  readonly duplicateKeyCase: FixtureCase;
}

/** Where the fixture file lives, relative to this module. */
export const ESCROW_FIXTURE_PATH = resolve(
  __dirname,
  "../../solidity/fixtures/escrow-differential.json",
);

/** The committee of the fixture: three members, a quorum of two. */
export const FIXTURE_QUORUM = 2;
export const FIXTURE_MEMBERS: readonly string[] = ["M1", "M2", "M3"];
export const FIXTURE_MEMBER_KEYS: readonly string[] = ["01", "02", "03"].map(
  (digit) => `0x${digit.padStart(64, "0")}`,
);

function digestOf(text: string): string {
  const digest = keccak256Hashing.keccak256([
    new Uint8Array(Buffer.from(text, "utf8")),
  ]);
  return `0x${Buffer.from(digest).toString("hex")}`;
}

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

function word(hex: string): Buffer {
  const out = Buffer.from(hex.slice(2), "hex");
  if (out.length !== 32) {
    throw new Error(`not a 32-byte value: ${hex}`);
  }
  return out;
}

function utf8(text: string): { bytes: Buffer; length: Buffer } {
  const bytes = Buffer.from(text, "utf8");
  return { bytes, length: u32(bytes.length) };
}

/** The plan as the byte string that Foundry reads. */
export function encodeCaseBlob(
  plan: Omit<FixtureCase, "name" | "blob">,
): string {
  const parts: Buffer[] = [
    u32(plan.leafCount),
    u32(plan.depth),
    word(plan.cStar),
    word(plan.dStar),
  ];
  const byIndex = [...plan.transactions].sort((a, b) => a.index - b.index);
  for (const tx of byIndex) {
    const key = utf8(tx.key);
    const value = utf8(tx.value);
    parts.push(
      u32(tx.layer),
      key.length,
      key.bytes,
      value.length,
      value.bytes,
      word(tx.leaf),
      u32(tx.proof.length),
      ...tx.proof.map(word),
    );
  }
  return `0x${Buffer.concat(parts).toString("hex")}`;
}

/** Reads back what encodeCaseBlob wrote (the test checks the two against each other). */
export function decodeCaseBlob(
  blob: string,
): Omit<FixtureCase, "name" | "blob"> {
  const data = Buffer.from(blob.slice(2), "hex");
  let cursor = 0;
  const u32At = (): number => {
    const value = data.readUInt32BE(cursor);
    cursor += 4;
    return value;
  };
  const wordAt = (): string => {
    const value = data.subarray(cursor, cursor + 32);
    cursor += 32;
    return `0x${value.toString("hex")}`;
  };
  const bytesAt = (length: number): string => {
    const value = data.toString("utf8", cursor, cursor + length);
    cursor += length;
    return value;
  };
  const leafCount = u32At();
  const depth = u32At();
  const cStar = wordAt();
  const dStar = wordAt();
  const transactions: FixtureTransaction[] = [];
  for (let index = 0; index < leafCount; index += 1) {
    const layer = u32At();
    const key = bytesAt(u32At());
    const value = bytesAt(u32At());
    const leaf = wordAt();
    const proof: string[] = [];
    for (let i = u32At(); i > 0; i -= 1) {
      proof.push(wordAt());
    }
    transactions.push({ layer, key, value, index, leaf, proof });
  }
  if (cursor !== data.length) {
    throw new Error("blob: length mismatch");
  }
  return { cStar, dStar, leafCount, depth, transactions };
}

function plan(
  name: string,
  transactions: readonly PlanTransaction[],
): FixtureCase {
  const tree = buildPlanTree(keccak256Hashing, transactions);
  const fields = {
    name,
    cStar: digestOf(`view:${name}`),
    dStar: tree.root,
    leafCount: tree.leafCount,
    depth: tree.depth,
    transactions: tree.transactions.map((tx) => ({
      layer: tx.layer,
      key: tx.key,
      value: tx.value,
      index: tx.index,
      leaf: tx.leaf,
      proof: tx.proof,
    })),
  };
  return { ...fields, blob: encodeCaseBlob(fields) };
}

function accounts(
  count: number,
  layers: number,
  prefix: string,
): PlanTransaction[] {
  return Array.from({ length: count }, (_, i) => ({
    layer: i % layers,
    key: `${prefix}${i}`,
    value: String(1000 + i),
  }));
}

/**
 * The plans of the fixture. They cover a tree of one leaf, odd and even
 * numbers of leaves (so every shape of unbalanced level), several layers,
 * keys and values of unusual shapes, and a plan deep enough to exercise
 * long proofs. Each writes every key once, as a plan does.
 */
export function buildEscrowFixture(): EscrowFixture {
  const cases: FixtureCase[] = [
    plan("one-transaction", [{ layer: 0, key: "k1", value: "10" }]),
    plan("three-transactions-one-layer", [
      { layer: 0, key: "k1", value: "10" },
      { layer: 0, key: "k2", value: "5" },
      { layer: 0, key: "k3", value: "7" },
    ]),
    plan("four-transactions-two-layers", [
      { layer: 0, key: "k1", value: "10" },
      { layer: 0, key: "k2", value: "5" },
      { layer: 0, key: "k3", value: "7" },
      { layer: 0, key: "k4", value: "compliance record" },
      { layer: 1, key: "a1", value: "5" },
    ]),
    plan("five-transactions", accounts(5, 1, "acct:")),
    plan("six-transactions-three-layers", accounts(6, 3, "acct:")),
    plan("seven-transactions", accounts(7, 2, "acct:")),
    plan("eight-transactions", accounts(8, 2, "acct:")),
    plan("unusual-keys-and-values", [
      { layer: 0, key: "clé-🔐", value: "" },
      { layer: 0, key: "x".repeat(300), value: "v".repeat(700) },
      { layer: 1, key: "ledger/account:0x01", value: '{"balance":"10"}' },
    ]),
    plan("sixty-four-transactions-eight-layers", accounts(64, 8, "acct:")),
  ];
  return {
    quorum: FIXTURE_QUORUM,
    caseCount: cases.length,
    members: FIXTURE_MEMBERS,
    duplicateKeyCase: plan("same-key-two-leaves", [
      { layer: 0, key: "k", value: "a" },
      { layer: 1, key: "k", value: "b" },
    ]),
    memberKeys: FIXTURE_MEMBER_KEYS,
    memberKeysBlob: `0x${FIXTURE_MEMBER_KEYS.map((k) => k.slice(2)).join("")}`,
    cases,
  };
}

/** The fixture as the file holds it. */
export function serializeEscrowFixture(fixture: EscrowFixture): string {
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

/** Rewrites the fixture file with what the core computes now. */
export function writeEscrowFixture(): void {
  writeFileSync(
    ESCROW_FIXTURE_PATH,
    serializeEscrowFixture(buildEscrowFixture()),
    "utf8",
  );
}
