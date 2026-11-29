/*
 * The calls of the Solidity migration escrow (AresEscrow.sol), written with
 * the ABI module: one encoding per entry point and one decoding per view
 * that the ledger adapters use. The signatures are the ones of the contract;
 * a test checks them against the ABI that Foundry compiles.
 */

import { decodeOutput, encodeArguments, encodeCall } from "./abi";

/** The signatures of the escrow, as the contract declares them. */
export const ESCROW_SIGNATURES = {
  constructor: "constructor(address[],uint256)",
  arm: "arm(bytes32,bytes32,uint256,uint256)",
  stage: "stage(bytes32,bytes32,uint256,uint32,bytes,bytes,bytes32[])",
  approve: "approve(bytes32,bytes32)",
  commit: "commit()",
  phase: "phase()",
  armedTuple: "armedTuple()",
  arms: "arms(bytes32,bytes32,uint256,uint256)",
  approvalQuorum: "approvalQuorum()",
  committee: "committee()",
  isArmed: "isArmed()",
  isCommitted: "isCommitted()",
  isStaged: "isStaged(uint256)",
  isApproved: "isApproved(address)",
  stagedEntry: "stagedEntry(uint256)",
  stagedGet: "stagedGet(bytes)",
  stagedCount: "stagedCount()",
  fullyStaged: "fullyStaged()",
  approvalCount: "approvalCount()",
  approvers: "approvers()",
  finalGet: "finalGet(bytes)",
  finalCount: "finalCount()",
  finalKeyAt: "finalKeyAt(uint256)",
  activationCount: "activationCount()",
  commitRecord: "commitRecord()",
} as const;

/** The lifecycle of the escrow, as `phase()` reports it. */
export type EscrowPhaseOnChain = "OPEN" | "ARMED" | "COMMITTED";

/** What `armedTuple()` reports: the tuple the escrow was armed with. */
export interface ArmedTupleOnChain {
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

/** The creation code of the escrow followed by the arguments of its constructor. */
export function encodeDeployment(
  bytecode: Uint8Array,
  members: readonly string[],
  quorum: number,
): Uint8Array {
  const data = encodeArguments(ESCROW_SIGNATURES.constructor, [
    members,
    BigInt(quorum),
  ]);
  const out = new Uint8Array(bytecode.length + data.length);
  out.set(bytecode);
  out.set(data, bytecode.length);
  return out;
}

/** arm(c*, d*, leafCount, depth) */
export function encodeArm(
  cStar: Uint8Array,
  dStar: Uint8Array,
  leafCount: number,
  depth: number,
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.arm, [
    cStar,
    dStar,
    BigInt(leafCount),
    BigInt(depth),
  ]);
}

/** stage(c*, d*, leafIndex, layer, key, value, proof) */
export function encodeStage(
  cStar: Uint8Array,
  dStar: Uint8Array,
  leafIndex: number,
  layer: number,
  key: Uint8Array,
  value: Uint8Array,
  proof: readonly Uint8Array[],
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.stage, [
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

/** The calldata of `arms(c*, d*, leafCount, depth)`. */
export function encodeArms(
  cStar: Uint8Array,
  dStar: Uint8Array,
  leafCount: number,
  depth: number,
): Uint8Array {
  return encodeCall(ESCROW_SIGNATURES.arms, [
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

/** `phase()`: 0 open, 1 armed, 2 committed. */
export function decodePhase(data: Uint8Array): EscrowPhaseOnChain {
  const phase = bigIntOf(firstOf("uint8", data), "the phase");
  if (phase === 0n) {
    return "OPEN";
  }
  if (phase === 1n) {
    return "ARMED";
  }
  if (phase === 2n) {
    return "COMMITTED";
  }
  throw new Error(`escrow: unknown phase ${phase}`);
}

/** `armedTuple()` */
export function decodeArmedTuple(data: Uint8Array): ArmedTupleOnChain {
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
