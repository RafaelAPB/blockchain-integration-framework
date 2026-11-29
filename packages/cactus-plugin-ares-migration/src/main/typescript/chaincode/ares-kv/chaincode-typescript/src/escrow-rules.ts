/*
 * The discipline of the migration escrow: four entry points and no other.
 *
 *   arm      a member's arm of the endorsed tuple (c*, d*, leafCount, depth).
 *            The escrow counts the arms per tuple and is armed by the first
 *            tuple that the quorum of distinct members arms; an arm of any
 *            other tuple counts for nothing;
 *   stage    accepts a transaction only if the escrow is armed, the
 *            transaction carries the armed labels, its leaf is free, its key
 *            is not written by another leaf, and a valid proof shows that
 *            its leaf is the one at `index` of the tree with root d*; a
 *            resubmission changes nothing. The entry is stored then: the
 *            staged entries are the delivered entries;
 *   approve  records one approval of (c*, d*) per member;
 *   commit   once the quorum is reached and every leaf of the plan is
 *            staged, flips the escrow to committed. It does no work per
 *            entry: the staged entries become readable as the final state.
 *
 * The rules are pure functions of a state object, so that the simulated
 * target ledger, the Solidity contract and the chaincode enforce the same
 * transitions; the differential fixtures check them against each other. A
 * refused call returns the name of the violation, which is also the name of
 * the Solidity custom error and the prefix of the chaincode error message.
 *
 * This file is copied verbatim into the chaincode package and a test keeps
 * the copies identical, so it takes the hash function as an argument and
 * needs no dependency.
 */

import {
  Hashing,
  PlanTransaction,
  isBytes32,
  normalizeBytes32,
  planDepth,
  verifyPlanInclusion,
} from "./plan-digest";

/** The lifecycle of an escrow: it accepts nothing before it is armed. */
export type EscrowPhase = "OPEN" | "ARMED" | "COMMITTED";

/** One staged plan transaction. */
export interface EscrowEntry {
  readonly layer: number;
  readonly key: string;
  readonly value: string;
}

/** What the escrow records when it commits: what it could verify itself. */
export interface EscrowCommitRecord {
  readonly cStar: string;
  readonly dStar: string;
  /** The members that approved, in the order of their approvals. */
  readonly approvers: readonly string[];
  /** The number of transactions the commit delivered. */
  readonly transactionCount: number;
}

/** What a member arms: the endorsed pair and the size and depth of its plan. */
export interface ArmTuple {
  readonly cStar: string;
  readonly dStar: string;
  /** The number of the plan's transactions. */
  readonly leafCount: number;
  /** The number of levels of the plan's tree. */
  readonly depth: number;
}

/** A tuple and, in order, the members that armed it. */
export interface ArmRecord extends ArmTuple {
  readonly members: readonly string[];
}

/** The state of one escrow. */
export interface EscrowState {
  /** The member identities that may arm and approve, without duplicates. */
  readonly members: readonly string[];
  readonly quorum: number;
  readonly phase: EscrowPhase;
  /** The tuple the escrow was armed with; empty labels and zeros before that. */
  readonly cStar: string;
  readonly dStar: string;
  readonly leafCount: number;
  readonly depth: number;
  /** The arms recorded, by the id of the tuple (see armTupleId). */
  readonly arms: Readonly<Record<string, ArmRecord>>;
  /** The staged transactions, by leaf index. */
  readonly staged: Readonly<Record<number, EscrowEntry>>;
  /** For each staged key, by the hash of its bytes, the leaf that staged it. */
  readonly keyLeaf: Readonly<Record<string, number>>;
  /** The members that approved, in the order of their approvals. */
  readonly approvals: readonly string[];
  readonly commit?: EscrowCommitRecord;
}

/** The outcome of a refused call: the name of the violation. */
export interface EscrowViolation {
  readonly ok: false;
  readonly violation: string;
  readonly state: EscrowState;
}

export interface EscrowSuccess {
  readonly ok: true;
  readonly state: EscrowState;
  /** Whether the call changed the state (a resubmission does not). */
  readonly changed: boolean;
}

export type EscrowResult = EscrowViolation | EscrowSuccess;

/** The violation names, shared by the three implementations. */
export const ESCROW_VIOLATIONS = [
  "invalid-committee",
  "already-armed",
  "invalid-arm",
  "staging-after-commit",
  "staging-before-armed",
  "commit-before-armed",
  "already-committed",
  "labels-mismatch",
  "invalid-entry",
  "index-out-of-range",
  "already-staged",
  "duplicate-key",
  "proof-invalid",
  "not-a-member",
  "already-approved",
  "commit-without-quorum",
  "plan-not-fully-staged",
] as const;

export type EscrowViolationName = (typeof ESCROW_VIOLATIONS)[number];

function refused(
  state: EscrowState,
  violation: EscrowViolationName,
): EscrowViolation {
  return { ok: false, violation, state };
}

function accepted(state: EscrowState, changed: boolean): EscrowSuccess {
  return { ok: true, state, changed };
}

function sameEntry(a: EscrowEntry, b: PlanTransaction): boolean {
  return a.layer === b.layer && a.key === b.key && a.value === b.value;
}

function toHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

function fromHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex.slice(2), "hex"));
}

function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

/** A non-negative number as a 32-byte word, big-endian, as the contract encodes it. */
function word(value: number): Uint8Array {
  const out = new Uint8Array(32);
  new DataView(out.buffer).setBigUint64(24, BigInt(value));
  return out;
}

/**
 * The id of a tuple: keccak-256 of its four fields as 32-byte words, the
 * digest `keccak256(abi.encode(cStar, dStar, leafCount, depth))` of the
 * contract.
 */
export function armTupleId(hashing: Hashing, tuple: ArmTuple): string {
  return toHex(
    hashing.keccak256([
      fromHex(tuple.cStar),
      fromHex(tuple.dStar),
      word(tuple.leafCount),
      word(tuple.depth),
    ]),
  );
}

/** The id of a key: keccak-256 of its UTF-8 bytes, as the contract hashes it. */
export function keyIdOf(hashing: Hashing, key: string): string {
  return toHex(hashing.keccak256([utf8(key)]));
}

/** Whether every leaf of the plan is staged, i.e., the staged set is the plan. */
export function escrowFullyStaged(state: EscrowState): boolean {
  return Object.keys(state.staged).length === state.leafCount;
}

/**
 * The state of an escrow whose approvers are `members` and that commits on
 * `quorum` distinct approvals.
 */
export function createEscrow(
  members: readonly string[],
  quorum: number,
): EscrowState | EscrowViolationName {
  const unique = [...new Set(members)];
  if (
    members.length !== unique.length ||
    members.some((member) => member.length === 0) ||
    !Number.isInteger(quorum) ||
    quorum < 1 ||
    quorum > members.length
  ) {
    return "invalid-committee";
  }
  return {
    members: unique,
    quorum,
    phase: "OPEN",
    cStar: "",
    dStar: "",
    leafCount: 0,
    depth: 0,
    arms: {},
    staged: {},
    keyLeaf: {},
    approvals: [],
  };
}

/**
 * arm: records that `member` arms the tuple, once per member and tuple. The
 * first tuple that the quorum of distinct members arms arms the escrow; an
 * arm recorded after that changes nothing.
 */
export function armEscrow(
  hashing: Hashing,
  state: EscrowState,
  cStar: string,
  dStar: string,
  leafCount: number,
  depth: number,
  member: string,
): EscrowResult {
  if (state.phase === "COMMITTED") {
    return refused(state, "staging-after-commit");
  }
  if (!state.members.includes(member)) {
    return refused(state, "not-a-member");
  }
  if (
    !isBytes32(cStar) ||
    !isBytes32(dStar) ||
    !Number.isInteger(leafCount) ||
    leafCount < 1 ||
    leafCount > Number.MAX_SAFE_INTEGER ||
    depth !== planDepth(leafCount)
  ) {
    return refused(state, "invalid-arm");
  }
  const tuple: ArmTuple = {
    cStar: normalizeBytes32(cStar),
    dStar: normalizeBytes32(dStar),
    leafCount,
    depth,
  };
  const id = armTupleId(hashing, tuple);
  const record = state.arms[id];
  if (record?.members.includes(member)) {
    return refused(state, "already-armed");
  }
  const collected: ArmRecord = {
    ...tuple,
    members: record === undefined ? [member] : [...record.members, member],
  };
  const arms = { ...state.arms, [id]: collected };
  // The quorum arms the first tuple that reaches it, and only while nothing
  // armed the escrow: a second tuple cannot re-arm it.
  const armed =
    state.phase === "OPEN" && collected.members.length >= state.quorum;
  return accepted(
    armed ? { ...state, arms, phase: "ARMED", ...tuple } : { ...state, arms },
    true,
  );
}

/** The members that armed the tuple, in order; none when no member did. */
export function armsOf(
  hashing: Hashing,
  state: EscrowState,
  tuple: ArmTuple,
): readonly string[] {
  return state.arms[armTupleId(hashing, tuple)]?.members ?? [];
}

/**
 * stage: verifies one plan transaction and stores it at its leaf index.
 * `tx` is the transaction the entry stores: its layer, key and value.
 */
export function stageEscrow(
  hashing: Hashing,
  state: EscrowState,
  cStar: string,
  dStar: string,
  index: number,
  tx: PlanTransaction,
  proof: readonly string[],
): EscrowResult {
  if (state.phase === "COMMITTED") {
    return refused(state, "staging-after-commit");
  }
  if (state.phase !== "ARMED") {
    return refused(state, "staging-before-armed");
  }
  if (
    normalizeBytes32(cStar) !== state.cStar ||
    normalizeBytes32(dStar) !== state.dStar
  ) {
    return refused(state, "labels-mismatch");
  }
  if (tx.key.length === 0) {
    return refused(state, "invalid-entry");
  }
  if (!Number.isInteger(index) || index < 0 || index >= state.leafCount) {
    return refused(state, "index-out-of-range");
  }
  const staged = state.staged[index];
  if (staged !== undefined) {
    // A resubmission of the same transaction changes nothing.
    return sameEntry(staged, tx)
      ? accepted(state, false)
      : refused(state, "already-staged");
  }
  // One key, one leaf: the staged entries are the delivered entries, so no
  // two of them may write the same key.
  const keyId = keyIdOf(hashing, tx.key);
  const owner = state.keyLeaf[keyId];
  if (owner !== undefined && owner !== index) {
    return refused(state, "duplicate-key");
  }
  if (
    !verifyPlanInclusion(
      hashing,
      tx,
      index,
      proof,
      state.dStar,
      state.leafCount,
    )
  ) {
    return refused(state, "proof-invalid");
  }
  return accepted(
    {
      ...state,
      staged: { ...state.staged, [index]: { ...tx } },
      keyLeaf: { ...state.keyLeaf, [keyId]: index },
    },
    true,
  );
}

/** Whether the leaf at `index` is staged. */
export function isStaged(state: EscrowState, index: number): boolean {
  return state.staged[index] !== undefined;
}

/** approve: records one approval of the endorsed pair per member. */
export function approveEscrow(
  state: EscrowState,
  cStar: string,
  dStar: string,
  member: string,
): EscrowResult {
  if (state.phase === "COMMITTED") {
    return refused(state, "staging-after-commit");
  }
  if (state.phase !== "ARMED") {
    return refused(state, "staging-before-armed");
  }
  if (
    normalizeBytes32(cStar) !== state.cStar ||
    normalizeBytes32(dStar) !== state.dStar
  ) {
    return refused(state, "labels-mismatch");
  }
  if (!state.members.includes(member)) {
    return refused(state, "not-a-member");
  }
  if (state.approvals.includes(member)) {
    return refused(state, "already-approved");
  }
  return accepted({ ...state, approvals: [...state.approvals, member] }, true);
}

/** commit: the single activation of the staged plan. */
export function commitEscrow(state: EscrowState): EscrowResult {
  if (state.phase !== "ARMED") {
    return state.phase === "COMMITTED"
      ? refused(state, "already-committed")
      : refused(state, "commit-before-armed");
  }
  if (state.approvals.length < state.quorum) {
    return refused(state, "commit-without-quorum");
  }
  if (!escrowFullyStaged(state)) {
    return refused(state, "plan-not-fully-staged");
  }
  return accepted(
    {
      ...state,
      phase: "COMMITTED",
      commit: {
        cStar: state.cStar,
        dStar: state.dStar,
        approvers: state.approvals,
        transactionCount: state.leafCount,
      },
    },
    true,
  );
}

/**
 * The staged entries in the order the escrow enumerates them: by leaf
 * index. The staged entries are the delivered ones.
 */
export function stagedInDeliveryOrder(
  state: EscrowState,
): readonly EscrowEntry[] {
  return Object.keys(state.staged)
    .map(Number)
    .sort((a, b) => a - b)
    .map((index) => state.staged[index])
    .filter((entry): entry is EscrowEntry => entry !== undefined);
}

/** The value staged for a key; null when no leaf staged it. */
export function stagedGet(
  hashing: Hashing,
  state: EscrowState,
  key: string,
): string | null {
  const owner = state.keyLeaf[keyIdOf(hashing, key)];
  return owner === undefined ? null : state.staged[owner]?.value ?? null;
}

/**
 * The state the escrow delivers: the staged entries, one per key, in an
 * object without a prototype, so that a key named like a member of
 * Object.prototype is an entry like any other.
 */
export function deliveredState(
  state: EscrowState,
): Readonly<Record<string, string>> {
  const delivered: Record<string, string> = Object.create(null);
  for (const entry of stagedInDeliveryOrder(state)) {
    delivered[entry.key] = entry.value;
  }
  return delivered;
}
