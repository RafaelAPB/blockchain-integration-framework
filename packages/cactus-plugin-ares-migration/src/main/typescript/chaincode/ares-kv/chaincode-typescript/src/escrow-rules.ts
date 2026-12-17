/*
 * The discipline of the migration escrow: what it stores and how it is
 * written.
 *
 * The migration granularity, fixed when the escrow is created, decides
 * what the target holds for each entry of the plan:
 *
 *   packed (the default)  the key and the value, staged by aligned batches
 *            (from 1 entry upwards) by `storeBatch`;
 *   digest   the key and the digest of the value, staged by aligned batches
 *            with one proof per batch by `storeBatch`;
 *   packed-digest   nothing per entry but one bit, staged by aligned batches
 *            by `storeBatch`; the key and the value are written when the
 *            user claims the entry, after the commit, by `claim`.
 *
 * The entry points are:
 *
 *   prepare      a member's prepare of the endorsed tuple (H(V*), P_root, leafCount, depth).
 *            The escrow counts the prepares per tuple and is prepared by the first
 *            tuple that the quorum of distinct members prepares; a prepare of any
 *            other tuple counts for nothing;
 *   storeBatch   accepts an aligned batch of entries (power-of-two blockSize >= 1),
 *            with one proof of its root against P_root (`dStar`), at every
 *            granularity; at packed and digest the batch carries the body of
 *            each of its entries, the escrow hashes each body and reads its
 *            key out of it, and the leaves must build the root that the proof
 *            names; at packed-digest it names its root only. Leaves already
 *            staged are skipped if consistent; unstaged leaves are stored;
 *   approve  records one approval of (H(V*), P_root) per member;
 *   commit   once the quorum is reached and every leaf of the plan is
 *            staged, flips the escrow to committed. It does no work per
 *            entry: the staged entries become readable as the final state;
 *   claim    at packed digest only, after the commit: verifies the proof of
 *            one entry against P_root (`dStar`) and writes it as final, once per entry.
 *
 * The rules are functions of a state object, so that the simulated target
 * ledger, the Solidity contract and the chaincode enforce the same
 * transitions; the differential fixtures check them against each other. A
 * refused call returns the name of the violation, which is also the name of
 * the Solidity custom error and the prefix of the chaincode error message.
 *
 * The rules write the state as the Solidity escrow writes its storage:
 *
 *   storeBatch, claim   an accepted call writes its entry into the
 *            records of the state it was given and returns that state, so
 *            that the cost of a call does not grow with the plan. A refused
 *            call, and a resubmission that changes nothing, return the
 *            state they were given, untouched;
 *   prepare, approve, commit   return a new state, whose records are those
 *            of the state they were given.
 *
 * A caller that replaces the state it passed, as the ledgers do, needs no
 * copy. A caller that keeps the state it passed clones it first, with
 * cloneEscrowState: the records of a state are those of every state made
 * from it, and an accepted call writes them where that caller reads.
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
  planBlockRoot,
  planBodyHex,
  planDepth,
  planLeafHash,
  readPlanBody,
  verifyPlanBlock,
  verifyPlanInclusion,
} from "./plan-digest";

/** The lifecycle of an escrow: it accepts nothing before it is prepared. */
export type EscrowPhase = "OPEN" | "PREPARED" | "COMMITTED";

/**
 * What the escrow stores for each entry of the plan: the migration
 * granularity the escrow realizes. The level full, which holds the history
 * of each key, is refused before an escrow exists.
 */
export type EscrowGranularity = "packed" | "digest" | "packed-digest";

/** The granularities an escrow stores, the default first. */
export const ESCROW_GRANULARITIES = [
  "packed",
  "digest",
  "packed-digest",
] as const;

/**
 * The granularity as the contract's enum `Granularity` and its
 * `granularity()` view report it: the position of the level in the enum.
 */
export const GRANULARITY_CODES: Readonly<Record<EscrowGranularity, number>> = {
  packed: 0,
  digest: 1,
  "packed-digest": 2,
};

/** Default global timeout height (delta_G) when a caller omits an explicit bound. */
export const DEFAULT_GLOBAL_TIMEOUT_HEIGHT = Number.MAX_SAFE_INTEGER;

/** The granularity a code of the contract names; no escrow stores any other value. */
export function granularityOfCode(code: number): EscrowGranularity {
  const granularity = ESCROW_GRANULARITIES.find(
    (level) => GRANULARITY_CODES[level] === code,
  );
  if (granularity === undefined) {
    throw new Error(`escrow-rules: ${code} names no granularity`);
  }
  return granularity;
}

/** One entry the escrow holds: a key and what the granularity stores for it. */
export interface EscrowEntry {
  /** The layer of the transaction; 0 at digest, where the layer is bound by the proof of the body and is not recorded. */
  readonly layer: number;
  readonly key: string;
  /** The value; at digest, the leaf hash that commits to the value. */
  readonly value: string;
}

/**
 * A block of entries of the plan with one proof, as the writers submit it.
 *
 * At digest the block carries the body of each of its transactions, the
 * bytes its leaf hashes (planBody of plan-digest.ts): the layer, the key
 * and the digest of the value, which is what a plan transaction holds at
 * that level. The escrow hashes each body as it is and reads its key out of
 * it, so that the identifier of a key is bound to the leaf the escrow
 * stores under it: a block whose identifiers are exchanged among its
 * entries does not build the root that its proof names, and is refused. A
 * block that carried its leaf hashes beside its keys would store a pair
 * that no check ties together.
 */
export interface StagedPlanBatch {
  /** The index of the first leaf of the block: a multiple of `blockSize`. */
  readonly firstIndex: number;
  /** The number of entries of the block: a power of two. */
  readonly blockSize: number;
  /** The root of the block, 0x-prefixed (32 bytes). */
  readonly blockRoot: string;
  /** The bodies of the block's transactions as text, at digest (planBodyHex); empty at packed digest. */
  readonly entries: readonly string[];
  /** The sibling hashes, from the level of the block up to the root. */
  readonly proof: readonly string[];
}

/** What the escrow records when it commits: what it could verify itself. */
export interface EscrowCommitRecord {
  readonly cStar: string;
  readonly dStar: string;
  /** The members that approved, in the order of their approvals. */
  readonly approvers: readonly string[];
  /** The number of transactions the commit delivered. */
  readonly transactionCount: number;
  /** Target height at which the commit executed, when observed. */
  readonly commitHeight?: number;
}

/** What a member prepares: the endorsed pair and the size and depth of its plan. */
export interface PrepareTuple {
  readonly cStar: string;
  readonly dStar: string;
  /** The number of the plan's transactions. */
  readonly leafCount: number;
  /** The number of levels of the plan's tree. */
  readonly depth: number;
}

/** A tuple and, in order, the members that prepared it. */
export interface PrepareRecord extends PrepareTuple {
  readonly members: readonly string[];
}

/** The state of one escrow. Its records are read-only for a caller: the rules alone write them, in place. */
export interface EscrowState {
  /** The member identities that may prepare and approve, without duplicates. */
  readonly members: readonly string[];
  readonly quorum: number;
  /** What the escrow stores for each entry; fixed when the escrow is created. */
  readonly migrationGranularity: EscrowGranularity;
  /** Last target height at which Commit executes (delta_G); fixed at deployment. */
  readonly globalTimeoutHeight: number;
  readonly phase: EscrowPhase;
  /** The tuple the escrow was prepared with; empty labels and zeros before that. */
  readonly cStar: string;
  readonly dStar: string;
  readonly leafCount: number;
  readonly depth: number;
  /** O(1) count of staged leaves (maintained in place by storeBatch). */
  readonly stagedCount: number;
  /** O(1) count of claimed entries at packed-digest (maintained in place by claim). */
  readonly claimedCount: number;
  /** The prepares recorded, by the id of the tuple (see prepareTupleId). */
  readonly preparers: Readonly<Record<string, PrepareRecord>>;
  /** The staged transactions, by leaf index: at packed and digest. */
  readonly staged: Readonly<Record<number, EscrowEntry>>;
  /** At packed digest, the leaves whose block is staged: one bit per entry. */
  readonly stagedLeaves: Readonly<Record<number, boolean>>;
  /** At packed digest, the entries the users claimed, by leaf index; they are final. */
  readonly claimed: Readonly<Record<number, EscrowEntry>>;
  /** For each key written by a staged or claimed entry, by the hash of its bytes, the leaf that wrote it. */
  readonly keyLeaf: Readonly<Record<string, number>>;
  /** The members that approved, in the order of their approvals. */
  readonly approvals: readonly string[];
  readonly commit?: EscrowCommitRecord;
}

/**
 * The records a call writes in place, open to the one writer that is the
 * rules. `EscrowState` keeps them `Readonly`: that is what a caller may not
 * write. A type cannot let the rules write what it denies a caller, so the
 * rules cast the state to this view at their writes, in storeBatch
 * and claim, and nowhere else. These are the records cloneEscrowState
 * copies.
 */
type WritableRecords = {
  stagedCount: number;
  claimedCount: number;
  readonly staged: Record<number, EscrowEntry>;
  readonly stagedLeaves: Record<number, boolean>;
  readonly claimed: Record<number, EscrowEntry>;
  readonly keyLeaf: Record<string, number>;
};

/** The outcome of a refused call: the name of the violation. */
export interface EscrowViolation {
  readonly ok: false;
  readonly violation: string;
  /** The state the call was given, untouched. */
  readonly state: EscrowState;
}

export interface EscrowSuccess {
  readonly ok: true;
  /** The state the call was given: holding the entry of an accepted call, as it was for a resubmission. */
  readonly state: EscrowState;
  /** Whether the call changed the state (a resubmission does not). */
  readonly changed: boolean;
}

export type EscrowResult = EscrowViolation | EscrowSuccess;

/** The violation names, shared by the three implementations. */
export const ESCROW_VIOLATIONS = [
  "invalid-committee",
  "invalid-global-timeout",
  "already-prepared",
  "invalid-prepare",
  "staging-after-commit",
  "staging-before-prepared",
  "commit-before-prepared",
  "commit-after-global-timeout",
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
  "invalid-granularity",
  "invalid-batch",
  "claim-not-allowed",
  "claim-before-commit",
  "already-claimed",
] as const;

export type EscrowViolationName = (typeof ESCROW_VIOLATIONS)[number];

/** Builds an aligned 1-entry `StagedPlanBatch` for single-entry callers. */
export function singleEntryBatch(
  hashing: Hashing,
  tx: PlanTransaction,
  index: number,
  proof: readonly string[],
  granularity: EscrowGranularity = "packed",
): StagedPlanBatch {
  return {
    firstIndex: index,
    blockSize: 1,
    blockRoot: normalizeBytes32(planLeafHash(hashing, tx)),
    entries: granularity === "packed-digest" ? [] : [planBodyHex(tx)],
    proof,
  };
}

function refused(
  state: EscrowState,
  violation: EscrowViolationName,
): EscrowViolation {
  return { ok: false, violation, state };
}

function accepted(state: EscrowState, changed: boolean): EscrowSuccess {
  return { ok: true, state, changed };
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
export function prepareTupleId(hashing: Hashing, tuple: PrepareTuple): string {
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

/** The entry the escrow holds at a leaf: staged, or claimed at packed digest; undefined while the leaf holds a bit only. */
function entryAt(state: EscrowState, index: number): EscrowEntry | undefined {
  return state.migrationGranularity === "packed-digest"
    ? state.claimed[index]
    : state.staged[index];
}

/** Whether every leaf of the plan is staged, i.e., the staged set is the plan. */
export function escrowFullyStaged(state: EscrowState): boolean {
  return state.leafCount > 0 && stagedCountOf(state) === state.leafCount;
}

/** The number of staged leaves, with or without an entry (O(1)). */
export function stagedCountOf(state: EscrowState): number {
  return state.stagedCount;
}

/** The number of entries the users claimed; 0 under another granularity (O(1)). */
export function claimedCountOf(state: EscrowState): number {
  return state.claimedCount;
}

/**
 * The state of an escrow whose approvers are `members`, that commits on
 * `quorum` distinct approvals up to `globalTimeoutHeight`, and that stores
 * `migrationGranularity` for each entry.
 */
export function createEscrow(
  members: readonly string[],
  quorum: number,
  migrationGranularity: EscrowGranularity = "packed",
  globalTimeoutHeight: number = DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
  deploymentHeight = 0,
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
  if (!ESCROW_GRANULARITIES.includes(migrationGranularity)) {
    return "invalid-granularity";
  }
  if (
    !Number.isSafeInteger(globalTimeoutHeight) ||
    globalTimeoutHeight < 1 ||
    globalTimeoutHeight <= deploymentHeight
  ) {
    return "invalid-global-timeout";
  }
  return {
    members: unique,
    quorum,
    migrationGranularity,
    globalTimeoutHeight,
    phase: "OPEN",
    cStar: "",
    dStar: "",
    leafCount: 0,
    depth: 0,
    stagedCount: 0,
    claimedCount: 0,
    preparers: {},
    staged: {},
    stagedLeaves: {},
    claimed: {},
    keyLeaf: {},
    approvals: [],
  };
}

/**
 * prepare: records that `member` prepares the tuple, once per member and tuple. The
 * first tuple that the quorum of distinct members prepares the escrow; an
 * prepare recorded after that changes nothing.
 */
export function prepareEscrow(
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
    return refused(state, "invalid-prepare");
  }
  const tuple: PrepareTuple = {
    cStar: normalizeBytes32(cStar),
    dStar: normalizeBytes32(dStar),
    leafCount,
    depth,
  };
  const id = prepareTupleId(hashing, tuple);
  const record = state.preparers[id];
  if (record?.members.includes(member)) {
    return refused(state, "already-prepared");
  }
  const collected: PrepareRecord = {
    ...tuple,
    members: record === undefined ? [member] : [...record.members, member],
  };
  const preparers = { ...state.preparers, [id]: collected };
  // The quorum prepares the first tuple that reaches it, and only while nothing
  // prepared the escrow: a second tuple cannot re-prepare it.
  const prepared =
    state.phase === "OPEN" && collected.members.length >= state.quorum;
  return accepted(
    prepared
      ? { ...state, preparers, phase: "PREPARED", ...tuple }
      : { ...state, preparers },
    true,
  );
}

/** The members that prepared the tuple, in order; none when no member did. */
export function preparersOf(
  hashing: Hashing,
  state: EscrowState,
  tuple: PrepareTuple,
): readonly string[] {
  return state.preparers[prepareTupleId(hashing, tuple)]?.members ?? [];
}

/**
 * storeBatch: verifies the proof of an aligned batch of the plan (from 1 entry
 * upwards) against P_root (`dStar`) at every granularity and stages its
 * unstaged leaves, leaving already-staged leaves as they are if consistent.
 * At packed and digest the batch carries the body of each of its entries, the
 * escrow computes their leaves, and the entries become what the escrow holds;
 * at packed-digest it names its root only and the escrow keeps one bit per
 * leaf. Callable by any account. A resubmission of a wholly staged batch
 * changes nothing.
 */
export function storeBatchEscrow(
  hashing: Hashing,
  state: EscrowState,
  cStar: string,
  dStar: string,
  batch: StagedPlanBatch,
): EscrowResult {
  if (state.phase === "COMMITTED") {
    return refused(state, "staging-after-commit");
  }
  if (state.phase !== "PREPARED") {
    return refused(state, "staging-before-prepared");
  }
  if (
    normalizeBytes32(cStar) !== state.cStar ||
    normalizeBytes32(dStar) !== state.dStar
  ) {
    return refused(state, "labels-mismatch");
  }
  const { firstIndex, blockSize, blockRoot, entries, proof } = batch;
  const atDigest = state.migrationGranularity === "digest";
  const withBodies =
    state.migrationGranularity === "packed" ||
    state.migrationGranularity === "digest";
  // A block is aligned and complete: at a multiple of its size, a power of
  // two of leaves, none beyond the plan.
  const aligned =
    Number.isInteger(firstIndex) &&
    Number.isInteger(blockSize) &&
    blockSize >= 1 &&
    (blockSize & (blockSize - 1)) === 0 &&
    firstIndex >= 0 &&
    firstIndex % blockSize === 0 &&
    firstIndex + blockSize <= state.leafCount;
  const arrays = withBodies
    ? entries.length === blockSize
    : entries.length === 0;
  if (!aligned || !arrays) {
    return refused(state, "invalid-batch");
  }
  const leaves: string[] = [];
  const keys: string[] = [];
  const layers: number[] = [];
  const values: string[] = [];
  if (withBodies) {
    for (let offset = 0; offset < blockSize; offset += 1) {
      const body = readPlanBody(hashing, entries[offset]);
      if (body === undefined) {
        return refused(state, "invalid-entry");
      }
      leaves.push(body.leaf);
      keys.push(body.key);
      layers.push(body.layer);
      values.push(body.value);
    }
  }
  // The proof names the block among the nodes of its level.
  if (
    !verifyPlanBlock(
      hashing,
      blockRoot,
      firstIndex,
      blockSize,
      proof,
      state.dStar,
      state.leafCount,
    )
  ) {
    return refused(state, "proof-invalid");
  }
  // Where bodies are carried, their leaves must build the root the proof names.
  if (
    withBodies &&
    planBlockRoot(hashing, leaves) !== normalizeBytes32(blockRoot)
  ) {
    return refused(state, "proof-invalid");
  }
  // Check key uniqueness and consistency with any already-staged leaves before mutating.
  const keyIds: string[] = [];
  if (withBodies) {
    const leafOfBlockKey = new Map<string, number>();
    for (let offset = 0; offset < blockSize; offset += 1) {
      const index = firstIndex + offset;
      const keyId = keyIdOf(hashing, keys[offset]);
      const owner = leafOfBlockKey.get(keyId) ?? state.keyLeaf[keyId];
      if (owner !== undefined && owner !== index) {
        return refused(state, "duplicate-key");
      }
      const held = state.staged[index];
      if (held !== undefined) {
        const expectedValue = atDigest
          ? normalizeBytes32(leaves[offset])
          : values[offset];
        const expectedLayer = atDigest ? 0 : layers[offset];
        if (
          held.layer !== expectedLayer ||
          held.key !== keys[offset] ||
          held.value !== expectedValue
        ) {
          return refused(state, "already-staged");
        }
      }
      leafOfBlockKey.set(keyId, index);
      keyIds.push(keyId);
    }
  }
  const records = state as WritableRecords;
  let added = 0;
  if (withBodies) {
    for (let offset = 0; offset < blockSize; offset += 1) {
      const index = firstIndex + offset;
      if (state.staged[index] !== undefined) {
        continue;
      }
      records.staged[index] = {
        layer: atDigest ? 0 : layers[offset],
        key: keys[offset],
        value: atDigest ? normalizeBytes32(leaves[offset]) : values[offset],
      };
      records.keyLeaf[keyIds[offset]] = index;
      added += 1;
    }
  } else {
    for (let index = firstIndex; index < firstIndex + blockSize; index += 1) {
      if (!isStaged(state, index)) {
        records.stagedLeaves[index] = true;
        added += 1;
      }
    }
  }
  if (added === 0) {
    return accepted(state, false);
  }
  records.stagedCount += added;
  return accepted(state, true);
}

/**
 * claim: at packed digest, after the commit, verifies the proof of one
 * entry against d* and writes the entry as final. Every second claim of a
 * leaf is refused, including an identical replay.
 */
export function claimEscrow(
  hashing: Hashing,
  state: EscrowState,
  cStar: string,
  dStar: string,
  index: number,
  tx: PlanTransaction,
  proof: readonly string[],
): EscrowResult {
  // The claim is the form of the packed digest level only.
  if (state.migrationGranularity !== "packed-digest") {
    return refused(state, "claim-not-allowed");
  }
  if (state.phase !== "COMMITTED") {
    return refused(state, "claim-before-commit");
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
  if (state.claimed[index] !== undefined) {
    return refused(state, "already-claimed");
  }
  // One key, one leaf: the claimed entries are delivered entries.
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
  // Every check is made: the entry is written into the state it was given.
  const records = state as WritableRecords;
  records.claimed[index] = { ...tx };
  records.keyLeaf[keyId] = index;
  records.claimedCount += 1;
  return accepted(state, true);
}

/**
 * A copy of the state, for a caller that keeps the state it passes: the
 * copy stays what it was while an accepted call writes the state. The four
 * records a call writes in place (`staged`, `stagedLeaves`, `claimed`,
 * `keyLeaf`) are copied, and the entries they hold with them. The other
 * fields are shared: no call writes them in place, as prepare, approve and
 * commit return a new state.
 */
export function cloneEscrowState(state: EscrowState): EscrowState {
  return {
    ...state,
    staged: copyEntries(state.staged),
    stagedLeaves: { ...state.stagedLeaves },
    claimed: copyEntries(state.claimed),
    keyLeaf: { ...state.keyLeaf },
  };
}

/** A record of entries with a copy of each entry. */
function copyEntries(
  entries: Readonly<Record<number, EscrowEntry>>,
): Record<number, EscrowEntry> {
  const copy: Record<number, EscrowEntry> = {};
  for (const at of Object.keys(entries)) {
    const index = Number(at);
    copy[index] = { ...entries[index] };
  }
  return copy;
}

/** Whether the leaf at `index` is staged, with an entry or with a bit. */
export function isStaged(state: EscrowState, index: number): boolean {
  return (
    state.staged[index] !== undefined || state.stagedLeaves[index] === true
  );
}

/** Whether the entry at `index` was claimed; false under another granularity. */
export function isClaimed(state: EscrowState, index: number): boolean {
  return state.claimed[index] !== undefined;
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
  if (state.phase !== "PREPARED") {
    return refused(state, "staging-before-prepared");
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

/** commit: the single activation of the staged plan, bounded by globalTimeoutHeight (delta_G). */
export function commitEscrow(
  state: EscrowState,
  currentHeight?: number,
): EscrowResult {
  if (state.phase !== "PREPARED") {
    return state.phase === "COMMITTED"
      ? refused(state, "already-committed")
      : refused(state, "commit-before-prepared");
  }
  if (
    currentHeight !== undefined &&
    currentHeight > state.globalTimeoutHeight
  ) {
    return refused(state, "commit-after-global-timeout");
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
        ...(currentHeight === undefined ? {} : { commitHeight: currentHeight }),
      },
    },
    true,
  );
}

/**
 * The entries the escrow holds in the order it enumerates them: by leaf
 * index. At packed digest they are the claimed entries.
 */
export function stagedInDeliveryOrder(
  state: EscrowState,
): readonly EscrowEntry[] {
  const indexes =
    state.migrationGranularity === "packed-digest"
      ? Object.keys(state.claimed)
      : Object.keys(state.staged);
  return indexes
    .map(Number)
    .sort((a, b) => a - b)
    .map((index) => entryAt(state, index))
    .filter((entry): entry is EscrowEntry => entry !== undefined);
}

/** The value held for a key; null when no entry holds it. */
export function stagedGet(
  hashing: Hashing,
  state: EscrowState,
  key: string,
): string | null {
  const owner = state.keyLeaf[keyIdOf(hashing, key)];
  if (owner === undefined) {
    return null;
  }
  return entryAt(state, owner)?.value ?? null;
}

/** IMigratedState.finalHas: true once committed when `key` has a final (or claimed) entry. */
export function finalHas(
  hashing: Hashing,
  state: EscrowState,
  key: string,
): boolean {
  if (state.phase !== "COMMITTED" || key.length === 0) {
    return false;
  }
  const owner = state.keyLeaf[keyIdOf(hashing, key)];
  return owner !== undefined && entryAt(state, owner) !== undefined;
}

/**
 * IMigratedState.finalVerify: O(1) verification that `(key, layer, value)`
 * matches the committed entry across all granularities (direct equality at
 * packed and claimed packed-digest; leaf-digest opening at
 * digest).
 */
export function finalVerify(
  hashing: Hashing,
  state: EscrowState,
  key: string,
  layer: number,
  value: string,
): boolean {
  if (
    state.phase !== "COMMITTED" ||
    key.length === 0 ||
    !Number.isInteger(layer) ||
    layer < 0
  ) {
    return false;
  }
  const owner = state.keyLeaf[keyIdOf(hashing, key)];
  if (owner === undefined) {
    return false;
  }
  const entry = entryAt(state, owner);
  if (entry === undefined) {
    return false;
  }
  if (state.migrationGranularity === "digest") {
    const valDigest = toHex(hashing.keccak256([utf8(value)]));
    const expectedLeaf = normalizeBytes32(
      planLeafHash(hashing, { layer, key, value: valDigest }),
    );
    return normalizeBytes32(entry.value) === expectedLeaf;
  }
  return entry.layer === layer && entry.value === value;
}

/**
 * The state the escrow delivers: the entries it holds, one per key, in an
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
