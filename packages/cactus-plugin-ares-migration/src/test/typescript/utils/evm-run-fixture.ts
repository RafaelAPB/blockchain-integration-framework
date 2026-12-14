import {
  AresConfig,
  EscrowGranularity,
  ILedgerReader,
  ISourceLedgerAnchor,
  InMemoryLedger,
  JsonRpcTargetLedger,
  MemberKeyPair,
  bindTargetKey,
  endorsementQuorumOf,
  migrationInvitation,
  planGeneratorCodeDigest,
} from "../../../main/typescript/index";
import { nodeMemberKeyPair } from "../experiments/scenarios/eval-node-scenario";
import { expectedEscrowRuntimeDigest } from "../../../main/typescript/ledgers/evm/escrow-runtime";

type ReaderFactory = (keyPair: MemberKeyPair) => ILedgerReader;

export function sourceCommittee(
  committee: readonly string[],
  createReader: ReaderFactory,
) {
  const members = committee.map((memberId) => {
    const keyPair = nodeMemberKeyPair(memberId);
    return { memberId, keyPair, reader: createReader(keyPair) };
  });
  const pubKeyring = Object.fromEntries(
    members.map(({ memberId, keyPair }) => [memberId, keyPair.publicKey]),
  );
  return { members, pubKeyring };
}

/** Source shared by the Anvil and Besu target-port suites. */
export function seededPublicSource(state: Readonly<Record<string, string>>) {
  const sourceAnchor = new InMemoryLedger({ ledgerId: "mock-source" });
  const cutoffHeight = sourceAnchor.appendBlock(state);
  const createReader: ReaderFactory = (keyPair) =>
    sourceAnchor.createReader({
      keyPair,
      readerId: keyPair.memberId,
      visibility: { kind: "public" },
    });
  return {
    sourceAnchor,
    cutoffHeight,
    scope: Object.keys(state),
    createReader,
  };
}

interface IEvmRunFixtureOptions {
  readonly sourceAnchor: ISourceLedgerAnchor;
  readonly cutoffHeight: number;
  readonly scope: readonly string[];
  readonly createReader: ReaderFactory;
  readonly targetLedger: JsonRpcTargetLedger;
  readonly committee: readonly string[];
  readonly controllers: Readonly<Record<string, { readonly address: string }>>;
  readonly migrationGranularity?: EscrowGranularity;
}

export function evmRunFixture({
  sourceAnchor,
  cutoffHeight,
  scope,
  createReader,
  targetLedger,
  committee,
  controllers,
  migrationGranularity = "packed",
}: IEvmRunFixtureOptions) {
  // Provision the invitation from the fixture's snapshot and deployment, not
  // from a proposed config. Pin the trusted local build, not RPC readback.
  const migratorAddress = targetLedger.escrowAddress();
  const instance = {
    migrationId: `ares-test-${migratorAddress}`,
    sourceLedgerId: sourceAnchor.ledgerId,
    targetLedgerId: targetLedger.ledgerId,
    migratorAddress,
    committee,
    endorsementQuorumSize: endorsementQuorumOf(committee.length),
    scope,
    cutoffHeight,
    confirmationBufferDepth: 0,
    identityMap: {},
    migrationGranularity,
  };
  const invitation = migrationInvitation(instance);
  const codePin = expectedEscrowRuntimeDigest(migrationGranularity);
  const { members, pubKeyring } = sourceCommittee(committee, createReader);
  const config: AresConfig = {
    ...instance,
    escrowCodeDigest: codePin,
    planGeneratorDigest: planGeneratorCodeDigest(),
    targetKeyBindings: members.map(({ memberId, keyPair }) =>
      bindTargetKey(invitation, keyPair, controllers[memberId].address),
    ),
  };
  return {
    config,
    members: members.map((member) => ({
      ...member,
      expectedInstance: { ...invitation },
      expectedRuntimeCodeDigest: codePin,
    })),
    pubKeyring,
    sourceAnchor,
    targetLedger,
  };
}
