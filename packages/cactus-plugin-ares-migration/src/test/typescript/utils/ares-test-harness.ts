/*
 * Shared in-process fixtures for the Ares protocol unit tests: deterministic
 * committee construction, a seeded mock source ledger, a mock escrow prepared
 * for a plan, and a Byzantine reader wrapper used to fabricate inconsistent
 * signed views.
 */

import {
  AresConfig,
  CommitRecord,
  ILedgerReader,
  InMemoryLedger,
  InMemoryTargetLedger,
  MemberKeyPair,
  MemberRuntime,
  MigrationGranularity,
  PlanTransaction,
  ProofFormat,
  PublicKeyring,
  SignedView,
  StagedPlanTransaction,
  buildPlanTree,
  bindTargetKey,
  migrationInvitation,
  planGeneratorCodeDigest,
  simulatedRuntimeCodeDigest,
  singleEntryBatchOf,
  keccak256Hashing,
} from "../../../main/typescript/index";
import {
  nodeMemberKeyPair,
  nodeMemberSigner,
} from "../experiments/scenarios/eval-node-scenario";

export const SCOPE: readonly string[] = ["k1", "k2"];

interface IFixtureInputs {
  readonly memberIds: readonly string[];
  readonly bindingMembers?: readonly string[];
  readonly quorumSize: number;
  readonly scope?: readonly string[];
  readonly application?: AresConfig["application"];
  readonly referencePolicy?: AresConfig["referencePolicy"];
  readonly identityMap?: AresConfig["identityMap"];
  readonly escrowCodeDigest?: string;
  readonly cutoffHeight?: number;
  readonly confirmationBufferDepth?: number;
  readonly budgets?: AresConfig["budgets"];
  /** The proof format of the views; omitted, the configuration names none (Merkle proofs). */
  readonly proofFormat?: ProofFormat;
  readonly notary?: MemberKeyPair | AresConfig["notary"];
  /** The migration granularity; omitted, the configuration names none (the latest value of each key). */
  readonly migrationGranularity?: MigrationGranularity;
  /** Maximum leaves per staging batch (`batchSize`). */
  readonly batchSize?: number;
  /** @deprecated Alias for `batchSize`. */
  readonly stageBatchSize?: number;
}

function fixtureProposal(opts: IFixtureInputs) {
  return {
    migrationId: "migration-ares-1",
    sourceLedgerId: "mock-source",
    targetLedgerId: "mock-target",
    migratorAddress: "mock-target/escrow",
    committee: opts.memberIds,
    scope: opts.scope ?? [...SCOPE],
    ...(opts.application === undefined
      ? {}
      : { application: opts.application }),
    ...(opts.referencePolicy === undefined
      ? {}
      : { referencePolicy: opts.referencePolicy }),
    cutoffHeight: opts.cutoffHeight ?? 1,
    confirmationBufferDepth: opts.confirmationBufferDepth ?? 0,
    ...(opts.budgets === undefined ? {} : { budgets: opts.budgets }),
    endorsementQuorumSize: opts.quorumSize,
    identityMap: opts.identityMap ?? { alice: "alice-target" },
    escrowCodeDigest: opts.escrowCodeDigest ?? simulatedRuntimeCodeDigest(),
    planGeneratorDigest: planGeneratorCodeDigest(),
    // A field the test does not name is left out, as a configuration that
    // sets none carries it: absent, not undefined.
    ...(opts.proofFormat === undefined
      ? {}
      : { proofFormat: opts.proofFormat }),
    ...(opts.proofFormat === "notarization" && opts.notary
      ? {
          notary: {
            memberId: opts.notary.memberId,
            publicKey:
              typeof opts.notary.publicKey === "string"
                ? opts.notary.publicKey
                : Buffer.from(opts.notary.publicKey).toString("hex"),
          },
        }
      : {}),
    ...(opts.migrationGranularity === undefined
      ? {}
      : { migrationGranularity: opts.migrationGranularity }),
    ...(opts.batchSize === undefined ? {} : { batchSize: opts.batchSize }),
    ...(opts.stageBatchSize === undefined
      ? {}
      : { stageBatchSize: opts.stageBatchSize }),
  };
}

export function makeConfig(opts: IFixtureInputs): AresConfig {
  const proposal = fixtureProposal(opts);
  const invitation = migrationInvitation(proposal);
  return {
    ...proposal,
    targetKeyBindings: (opts.bindingMembers ?? opts.memberIds).map((id) =>
      bindTargetKey(
        invitation,
        nodeMemberKeyPair(id),
        nodeMemberSigner(id).address,
      ),
    ),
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
 * needs the quorum. The migration granularity is the whole record unless the
 * deployment names a level.
 */
export function makeTarget(
  memberIds: readonly string[],
  quorumSize: number,
  migrationGranularity?: MigrationGranularity,
): InMemoryTargetLedger {
  return new InMemoryTargetLedger({
    ledgerId: "mock-target",
    controllerKeys: Object.fromEntries(
      memberIds.map((id) => [id, nodeMemberSigner(id).address]),
    ),
    committee: memberIds,
    quorum: quorumSize,
    ...(migrationGranularity === undefined ? {} : { migrationGranularity }),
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
export function makeCommittee(
  opts: IFixtureInputs & {
    readonly memberIds: readonly string[];
    readonly quorumSize: number;
    readonly visibility?: Readonly<Record<string, Visibility>>;
    readonly notary?: MemberKeyPair;
    readonly migrationGranularity?: MigrationGranularity;
  },
): CommitteeFixture {
  const keyPairs: Record<string, MemberKeyPair> = {};
  const pubKeyring: Record<string, Uint8Array> = {};
  for (const id of opts.memberIds) {
    const keyPair = nodeMemberKeyPair(id);
    keyPairs[id] = keyPair;
    pubKeyring[id] = keyPair.publicKey;
  }
  const ledger = new InMemoryLedger({ ledgerId: "mock-source" });
  const target = makeTarget(
    opts.bindingMembers ?? opts.memberIds,
    opts.quorumSize,
    opts.migrationGranularity,
  );
  const invitation = migrationInvitation(fixtureProposal(opts));
  const codePin = simulatedRuntimeCodeDigest();
  const members: MemberRuntime[] = opts.memberIds.map((id) => ({
    memberId: id,
    expectedInstance: { ...invitation },
    expectedRuntimeCodeDigest: codePin,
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

  public async extractView(
    cfg: AresConfig,
    deadline?: number,
  ): Promise<SignedView> {
    return this.mutate(await this.base.extractView(cfg, deadline));
  }
}

// ---- Escrow fixtures ----------------------------------------------------------

/**
 * The committee a standalone escrow is deployed for, and its quorum: the
 * prepares that prepare it, and the approvals a commit needs.
 */
export const ESCROW_COMMITTEE: readonly string[] = ["M1", "M2", "M3"];
export const ESCROW_QUORUM = 2;

/** Labels of the standalone escrow fixtures: bytes32 strings, the form the escrow compares. */
export const C_STAR = `0x${"ab".repeat(32)}`;
export const FINAL_CHECKPOINT = `0x${"ef".repeat(32)}`;

export interface EscrowFixture {
  /** The escrow, deployed for ESCROW_COMMITTEE and prepared for the plan. */
  readonly target: InMemoryTargetLedger;
  readonly cStar: string;
  /** d*: the root of the plan's tree, the label the proofs verify against. */
  readonly dStar: string;
  readonly leafCount: number;
  readonly depth: number;
  /** The plan's transactions with their leaf index and proof. */
  readonly transactions: readonly StagedPlanTransaction[];
}

/** An escrow prepared for `transactions` (the plan's tree is built for them). */
export async function preparedEscrowFor(
  transactions: readonly PlanTransaction[],
): Promise<EscrowFixture> {
  const target = new InMemoryTargetLedger({
    ledgerId: "mock-target",
    committee: ESCROW_COMMITTEE,
    quorum: ESCROW_QUORUM,
  });
  const tree = buildPlanTree(keccak256Hashing, transactions);
  // Preparing is an act of the quorum: the first members of the committee prepare.
  for (const memberId of ESCROW_COMMITTEE.slice(0, ESCROW_QUORUM)) {
    await target.prepare(
      memberId,
      C_STAR,
      tree.root,
      tree.leafCount,
      tree.depth,
    );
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

/** An escrow prepared for a plan of `count` independent writes of one layer. */
export async function preparedEscrow(count: number): Promise<EscrowFixture> {
  return preparedEscrowFor(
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
    await fixture.target.storeBatch(
      fixture.cStar,
      fixture.dStar,
      singleEntryBatchOf(transaction),
    );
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
  const fixture = await preparedEscrow(count);
  await stageAll(fixture);
  await approveQuorum(fixture);
  return fixture;
}
