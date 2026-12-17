/*
 * The calls of the Solidity migration escrow (AresEscrow.sol), written with
 * the ABI module: one encoding per entry point and one decoding per view
 * that the ledger adapters use. The signatures are the ones of the contract;
 * a test checks them against the ABI that Foundry compiles.
 */

import { decodeOutput, encodeArguments, encodeCall } from "./abi";
import { hexToBytes } from "./hex";
import {
  DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
  StagedPlanBatch,
} from "../../migration/escrow-rules";

/** The signatures of the escrow, as the contract declares them. */
export const ESCROW_SIGNATURES = {
  constructor: "constructor(address[],uint256,uint8,uint256)",
  prepare: "prepare(bytes32,bytes32,uint256,uint256)",
  storeBatch:
    "storeBatch(bytes32,bytes32,uint256,uint256,bytes32,bytes[],bytes32[])",
  claim: "claim(bytes32,bytes32,uint256,uint32,bytes,bytes,bytes32[])",
  approve: "approve(bytes32,bytes32)",
  commit: "commit()",
  phase: "phase()",
  granularity: "granularity()",
  globalTimeout: "globalTimeout()",
  preparedTuple: "preparedTuple()",
  preparers: "preparers(bytes32,bytes32,uint256,uint256)",
  approvalQuorum: "approvalQuorum()",
  committee: "committee()",
  isPrepared: "isPrepared()",
  isCommitted: "isCommitted()",
  isStaged: "isStaged(uint256)",
  isApproved: "isApproved(address)",
  isClaimed: "isClaimed(uint256)",
  claimedCount: "claimedCount()",
  stagedEntry: "stagedEntry(uint256)",
  stagedGet: "stagedGet(bytes)",
  stagedCount: "stagedCount()",
  fullyStaged: "fullyStaged()",
  approvalCount: "approvalCount()",
  approvers: "approvers()",
  finalGet: "finalGet(bytes)",
  finalHas: "finalHas(bytes)",
  finalVerify: "finalVerify(bytes,uint32,bytes)",
  finalCount: "finalCount()",
  finalKeyAt: "finalKeyAt(uint256)",
  activationCount: "activationCount()",
  commitRecord: "commitRecord()",
} as const;

/** The lifecycle of the escrow, as `phase()` reports it. */
export type EscrowPhaseOnChain = "OPEN" | "PREPARED" | "COMMITTED";

/** What `preparedTuple()` reports: the tuple the escrow was prepared with. */
export interface PreparedTupleOnChain {
  readonly cStar: Uint8Array;
  readonly dStar: Uint8Array;
  readonly leafCount: bigint;
  readonly depth: bigint;
}

export interface StagedEntryOnChain {
  readonly layer: number;
  readonly key: Uint8Array;
  readonly value: Uint8Array;
}

/** What `commitRecord()` reports: what the escrow could verify itself. */
export interface CommitRecordOnChain {
  readonly cStar: Uint8Array;
  readonly dStar: Uint8Array;
  readonly approvers: readonly string[];
  readonly transactionCount: bigint;
}

/**
 * The creation code of the escrow followed by the arguments of its
 * constructor: the committee, the quorum, the code of the granularity
 * the escrow stores, and the global timeout height (delta_G).
 */
export function encodeDeployment(
  bytecode: Uint8Array,
  members: readonly string[],
  quorum: number,
  granularityCode: number,
  globalTimeoutHeight: number | bigint = DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
): Uint8Array {
  const data = encodeArguments(ESCROW_SIGNATURES.constructor, [
    members,
    BigInt(quorum),
    BigInt(granularityCode),
    BigInt(globalTimeoutHeight),
  ]);
  const out = new Uint8Array(bytecode.length + data.length);
  out.set(bytecode);
  out.set(data, bytecode.length);
  return out;
}

/** prepare(c*, d*, leafCount, depth) */
export function encodePrepare(
  cStar: Uint8Array,
  dStar: Uint8Array,
  leafCount: number,
  depth: number,
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.prepare, [
    cStar,
    dStar,
    BigInt(leafCount),
    BigInt(depth),
  ]);
}

/** storeBatch(c*, d*, firstIndex, blockSize, blockRoot, entries, proof) */
export function encodeStoreBatch(
  cStar: Uint8Array,
  dStar: Uint8Array,
  batch: StagedPlanBatch,
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.storeBatch, [
    cStar,
    dStar,
    BigInt(batch.firstIndex),
    BigInt(batch.blockSize),
    hexToBytes(batch.blockRoot),
    batch.entries.map(hexToBytes),
    batch.proof.map(hexToBytes),
  ]);
}

/** claim(c*, d*, leafIndex, layer, key, value, proof) */
export function encodeClaim(
  cStar: Uint8Array,
  dStar: Uint8Array,
  leafIndex: number,
  layer: number,
  key: Uint8Array,
  value: Uint8Array,
  proof: readonly Uint8Array[],
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.claim, [
    cStar,
    dStar,
    BigInt(leafIndex),
    BigInt(layer),
    key,
    value,
    proof,
  ]);
}

/** approve(c*, d*) */
export function encodeApprove(
  cStar: Uint8Array,
  dStar: Uint8Array,
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.approve, [cStar, dStar]);
}

/** The calldata of `preparers(c*, d*, leafCount, depth)`. */
export function encodePreparers(
  cStar: Uint8Array,
  dStar: Uint8Array,
  leafCount: number,
  depth: number,
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.preparers, [
    cStar,
    dStar,
    BigInt(leafCount),
    BigInt(depth),
  ]);
}

/** The calldata of `stagedGet(key)`. */
export function encodeStagedGet(key: Uint8Array): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.stagedGet, [key]);
}

/** The calldata of `finalGet(key)`. */
export function encodeFinalGet(key: Uint8Array): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.finalGet, [key]);
}

/** The calldata of `finalHas(key)`. */
export function encodeFinalHas(key: Uint8Array): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.finalHas, [key]);
}

/** The calldata of `finalVerify(key, layer, value)`. */
export function encodeFinalVerify(
  key: Uint8Array,
  layer: number,
  value: Uint8Array,
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.finalVerify, [key, BigInt(layer), value]);
}

/** commit(), which takes no argument */
export function encodeCommit(): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.commit, []);
}

/** The calldata of a view that takes no argument. */
export function encodeView(signature: string): Uint8Array {
  return encodeCall(signature, []);
}

function firstOf(outputs: string, data: Uint8Array): unknown {
  const [value] = decodeOutput(outputs, data);
  if (value === undefined) {
    throw new Error(`escrow: the call returned nothing (${outputs})`);
  }
  return value;
}

function bytes32Of(value: unknown, what: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== 32) {
    throw new Error(`escrow: expected 32 bytes for ${what}`);
  }
  return value;
}

function bigIntOf(value: unknown, what: string): bigint {
  if (typeof value !== "bigint") {
    throw new Error(`escrow: expected an integer for ${what}`);
  }
  return value;
}

/** `phase()`: 0 open, 1 prepared, 2 committed. */
export function decodePhase(data: Uint8Array): EscrowPhaseOnChain {
  const phase = bigIntOf(firstOf("uint8", data), "the phase");
  if (phase === 0n) {
    return "OPEN";
  }
  if (phase === 1n) {
    return "PREPARED";
  }
  if (phase === 2n) {
    return "COMMITTED";
  }
  throw new Error(`escrow: unknown phase ${phase}`);
}

/** `preparedTuple()` */
export function decodePreparedTuple(data: Uint8Array): PreparedTupleOnChain {
  const values = decodeOutput("bytes32,bytes32,uint256,uint256", data);
  return {
    cStar: bytes32Of(values[0], "c*"),
    dStar: bytes32Of(values[1], "d*"),
    leafCount: bigIntOf(values[2], "the number of the plan's transactions"),
    depth: bigIntOf(values[3], "the depth of the plan's tree"),
  };
}

/** A view that returns an integer: `planSize()`, `treeDepth()`, `stagedCount()`, ... */
export function decodeUint(data: Uint8Array): bigint {
  return bigIntOf(firstOf("uint256", data), "an integer");
}

/** A view that returns a boolean: `fullyStaged()`, `isStaged(i)`, ... */
export function decodeBool(data: Uint8Array): boolean {
  const value = firstOf("bool", data);
  if (typeof value !== "boolean") {
    throw new Error("escrow: expected a boolean");
  }
  return value;
}

/** `granularity()`: the value of the contract's enum Granularity, 0 to 2. */
export function decodeGranularity(data: Uint8Array): number {
  const code = bigIntOf(firstOf("uint8", data), "the granularity");
  if (code > 2n) {
    throw new Error(`escrow: unknown granularity ${code}`);
  }
  return Number(code);
}

/** `committee()` and `approvers()` */
export function decodeAddressList(data: Uint8Array): string[] {
  const value = firstOf("address[]", data);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("escrow: expected a list of addresses");
  }
  return value as string[];
}

/** `finalGet(key)` and `finalKeyAt(i)` */
export function decodeBytes(data: Uint8Array): Uint8Array {
  const value = firstOf("bytes", data);
  if (!(value instanceof Uint8Array)) {
    throw new Error("escrow: expected bytes");
  }
  return value;
}

/** `commitRecord()` */
export function decodeCommitRecord(data: Uint8Array): CommitRecordOnChain {
  const values = decodeOutput("bytes32,bytes32,address[],uint256", data);
  const [cStar, dStar, approvers, transactionCount] = values;
  if (
    !Array.isArray(approvers) ||
    approvers.some((item) => typeof item !== "string")
  ) {
    throw new Error(
      "escrow: expected a list of addresses in the commit record",
    );
  }
  return {
    cStar: bytes32Of(cStar, "c*"),
    dStar: bytes32Of(dStar, "d*"),
    approvers: approvers as string[],
    transactionCount: bigIntOf(transactionCount, "the number of transactions"),
  };
}

/** `stagedEntry(i)`: the layer, the key and the value of a staged transaction. */
export function decodeStagedEntry(data: Uint8Array): StagedEntryOnChain {
  const values = decodeOutput("uint32,bytes,bytes", data);
  const [layer, key, value] = values;
  if (!(key instanceof Uint8Array) || !(value instanceof Uint8Array)) {
    throw new Error("escrow: expected bytes for the key and the value");
  }
  return { layer: Number(bigIntOf(layer, "the layer")), key, value };
}
