/*
 * Shared in-process fixtures for the Ares protocol unit tests: deterministic
 * committee construction, a seeded mock source ledger, a mock escrow armed
 * for a plan, and a Byzantine reader wrapper used to fabricate inconsistent
 * signed views.
 */

import {
  AdversaryModel,
  AresConfig,
  CommitRecord,
  FidelityLevel,
  ILedgerReader,
  InMemoryLedger,
  InMemoryTargetLedger,
  MemberKeyPair,
  MemberRuntime,
  MigrationDetail,
  PlanTransaction,
  ProofFormat,
  PublicKeyring,
  SignedView,
  StagedPlanTransaction,
  buildPlanTree,
  generateMemberKeyPair,
  keccak256Hashing,
} from "../../../main/typescript/index";

export const SCOPE: readonly string[] = ["k1", "k2"];

export function makeConfig(opts: {
  readonly memberIds: readonly string[];
  readonly quorumSize: number;
  readonly adversaryModel: AdversaryModel;
  readonly maxFaults: number;
  readonly scope?: readonly string[];
  readonly escrowCodeDigest?: string;
  readonly fidelityLevel?: FidelityLevel;
  readonly cutoffHeight?: number;
  readonly confirmationBufferDepth?: number;
  /** The proof format of the views; omitted, the configuration names none (Merkle proofs). */
  readonly proofFormat?: ProofFormat;
  /** The migration detail; omitted, the configuration names none (the whole record). */
  readonly migrationDetail?: MigrationDetail;
}): AresConfig {
  return {
    migrationId: "migration-ares-1",
    sourceLedgerId: "mock-source",
    targetLedgerId: "mock-target",
    committee: opts.memberIds,
    scope: opts.scope ?? [...SCOPE],
    cutoffHeight: opts.cutoffHeight ?? 1,
    confirmationBufferDepth: opts.confirmationBufferDepth ?? 0,
    endorsementQuorumSize: opts.quorumSize,
    adversaryModel: opts.adversaryModel,
    maxFaults: opts.maxFaults,
    fidelityLevel: opts.fidelityLevel ?? "agg",
    identityMap: { alice: "alice-target" },
    escrowCodeDigest: opts.escrowCodeDigest ?? "escrow-code-digest-v1",
    // A field the test does not name is left out, as a configuration that
    // sets none carries it: absent, not undefined.
    ...(opts.proofFormat === undefined
      ? {}
      : { proofFormat: opts.proofFormat }),
    ...(opts.migrationDetail === undefined
      ? {}
      : { migrationDetail: opts.migrationDetail }),
  };
}

export type Visibility =
  | { readonly kind: "public" }
  | { readonly kind: "collection"; readonly name: string };

export interface CommitteeFixture {
  readonly ledger: InMemoryLedger;
  readonly target: InMemoryTargetLedger;
  readonly keyPairs: Readonly<Record<string, MemberKeyPair>>;
  readonly pubKeyring: PublicKeyring;
  readonly members: readonly MemberRuntime[];
}

/**
 * A mock escrow deployed for a committee and its quorum, as the fixture's
 * target is: the members that may approve are the committee, and a commit
 * needs the quorum. The migration detail is the whole record unless the
 * deployment names a level.
 */
export function makeTarget(
  memberIds: readonly string[],
  quorumSize: number,
  migrationDetail?: MigrationDetail,
): InMemoryTargetLedger {
  return new InMemoryTargetLedger({
    ledgerId: "mock-target",
    committee: memberIds,
    quorum: quorumSize,
    ...(migrationDetail === undefined ? {} : { migrationDetail }),
  });
}

/**
 * Builds a committee whose members are also full readers of the mock source
 * ledger. Per-member visibility overrides model partial readers (private
 * data collections). The mock escrow is deployed for the committee with the
 * quorum the tests give their configuration. Given the notary's key pair,
 * every reader notarizes the views it extracts under the proof format
 * "notarization" (the same notary for the whole committee: one process
 * reads on behalf of the migration).
 */
export function makeCommittee(opts: {
  readonly memberIds: readonly string[];
  readonly quorumSize: number;
  readonly visibility?: Readonly<Record<string, Visibility>>;
  readonly notary?: MemberKeyPair;
  readonly migrationDetail?: MigrationDetail;
}): CommitteeFixture {
  const keyPairs: Record<string, MemberKeyPair> = {};
  const pubKeyring: Record<string, Uint8Array> = {};
  for (const id of opts.memberIds) {
    const keyPair = generateMemberKeyPair(id);
    keyPairs[id] = keyPair;
    pubKeyring[id] = keyPair.publicKey;
  }
  const ledger = new InMemoryLedger({ ledgerId: "mock-source" });
  const target = makeTarget(
    opts.memberIds,
    opts.quorumSize,
    opts.migrationDetail,
  );
  const members: MemberRuntime[] = opts.memberIds.map((id) => ({
    memberId: id,
    keyPair: keyPairs[id],
    reader: ledger.createReader({
      readerId: id,
      keyPair: keyPairs[id],
      visibility: opts.visibility?.[id] ?? { kind: "public" },
      ...(opts.notary === undefined ? {} : { notary: opts.notary }),
    }),
  }));
  return { ledger, target, keyPairs, pubKeyring, members };
}

/** Appends one block with the given public state; returns the new height. */
export function seedPublicState(
  ledger: InMemoryLedger,
  publicState: Readonly<Record<string, string>>,
): number {
  return ledger.appendBlock(publicState);
}

/**
 * Appends one block with a public state and a (mock) private data
 * collection, seeding visibility-driven view conflicts.
 */
export function seedWithPrivateCollection(
  ledger: InMemoryLedger,
  publicState: Readonly<Record<string, string>>,
  collectionName: string,
  collectionState: Readonly<Record<string, string>>,
): number {
  return ledger.appendBlock(publicState, {
    [collectionName]: collectionState,
  });
}

/**
 * A Byzantine reader: it wraps an honest reader and returns a mutated
 * (forged) signed view instead of the honest one. This is the deceitful
 * fault the paper expects from Byzantine readers (Algorithm 2 conflicts).
 */
export class ByzantineReader implements ILedgerReader {
  constructor(
    private readonly base: ILedgerReader,
    private readonly mutate: (honest: SignedView) => SignedView,
  ) {}

  public get readerId(): string {
    return this.base.readerId;
  }

  public get sourceLedgerId(): string {
    return this.base.sourceLedgerId;
  }

  public async extractView(cfg: AresConfig): Promise<SignedView> {
    return this.mutate(await this.base.extractView(cfg));
  }
}

// ---- Escrow fixtures ----------------------------------------------------------

/**
 * The committee a standalone escrow is deployed for, and its quorum: the
 * arms that arm it, and the approvals a commit needs.
 */
export const ESCROW_COMMITTEE: readonly string[] = ["M1", "M2", "M3"];
export const ESCROW_QUORUM = 2;

/** Labels of the standalone escrow fixtures: bytes32 strings, the form the escrow compares. */
export const C_STAR = `0x${"ab".repeat(32)}`;
export const FINAL_CHECKPOINT = `0x${"ef".repeat(32)}`;

export interface EscrowFixture {
  /** The escrow, deployed for ESCROW_COMMITTEE and armed for the plan. */
  readonly target: InMemoryTargetLedger;
  readonly cStar: string;
  /** d*: the root of the plan's tree, the label the proofs verify against. */
  readonly dStar: string;
  readonly leafCount: number;
  readonly depth: number;
  /** The plan's transactions with their leaf index and proof. */
  readonly transactions: readonly StagedPlanTransaction[];
}

/** An escrow armed for `transactions` (the plan's tree is built for them). */
export async function armedEscrowFor(
  transactions: readonly PlanTransaction[],
): Promise<EscrowFixture> {
  const target = new InMemoryTargetLedger({
    ledgerId: "mock-target",
    committee: ESCROW_COMMITTEE,
    quorum: ESCROW_QUORUM,
  });
  const tree = buildPlanTree(keccak256Hashing, transactions);
  // Arming is an act of the quorum: the first members of the committee arm.
  for (const memberId of ESCROW_COMMITTEE.slice(0, ESCROW_QUORUM)) {
    await target.arm(memberId, C_STAR, tree.root, tree.leafCount, tree.depth);
  }
  return {
    target,
    cStar: C_STAR,
    dStar: tree.root,
    leafCount: tree.leafCount,
    depth: tree.depth,
    transactions: tree.transactions,
  };
}

/** An escrow armed for a plan of `count` independent writes of one layer. */
export async function armedEscrow(count: number): Promise<EscrowFixture> {
  return armedEscrowFor(
    Array.from({ length: count }, (_, index) => ({
      layer: 0,
      key: `k${index + 1}`,
      value: `v${index + 1}`,
    })),
  );
}

/** Stages every transaction of the fixture's plan on its escrow. */
export async function stageAll(fixture: EscrowFixture): Promise<void> {
  for (const transaction of fixture.transactions) {
    await fixture.target.stage(fixture.cStar, fixture.dStar, transaction);
  }
}

/** Records the quorum of distinct approvals on the fixture's escrow. */
export async function approveQuorum(fixture: EscrowFixture): Promise<void> {
  for (const memberId of ESCROW_COMMITTEE.slice(0, ESCROW_QUORUM)) {
    await fixture.target.approve(memberId, fixture.cStar, fixture.dStar);
  }
}

/** The commit record the writers submit for the fixture's plan. */
export function commitRecordFor(fixture: EscrowFixture): CommitRecord {
  return {
    cStar: fixture.cStar,
    cStarEndorsements: [],
    dStar: fixture.dStar,
    dStarEndorsements: [],
    finalCheckpoint: FINAL_CHECKPOINT,
  };
}

/** An escrow with the whole plan staged and the quorum of approvals recorded. */
export async function readyToCommit(count: number): Promise<EscrowFixture> {
  const fixture = await armedEscrow(count);
  await stageAll(fixture);
  await approveQuorum(fixture);
  return fixture;
}
