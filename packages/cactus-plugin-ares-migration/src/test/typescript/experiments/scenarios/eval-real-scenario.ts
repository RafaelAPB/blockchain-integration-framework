/*
 * Real-ledger evaluation scenario builder across all four ledger pairs:
 * `evm-evm`, `evm-fabric`, `fabric-evm`, and `fabric-fabric`.
 *
 * - EVM sides run on Foundry Anvil 1.5.1 in Docker (`anvil_reset` before every
 *   run so chain height, nonces, and state trie start at genesis block 0).
 * - Fabric sides run on `FabricTestLedgerV1` (1 org `Org1MSP`, LevelDB, no CA)
 *   through `PluginLedgerConnectorFabric` (`ConnectorFabricLedgerFacade`),
 *   using fresh per-run namespaces on the block's single `ares-kv` chaincode.
 * - Fabric sources seed in batches via `PutBatch` (eliminating quadratic
 *   per-key Merkle rebuilds) and take a height-pinned `Snapshot` verified via
 *   `qscc.GetBlockByTxID`.
 */

import { randomUUID } from "node:crypto";

import {
  bindTargetKey,
  migrationInvitation,
} from "../../../../main/typescript/evidence/judge-bindings";
import {
  KvContractDeployment,
  LedgerAdapterSet,
  LedgerDescriptor,
  nodeAdapterSetFor,
  resolveLedgerAdapters,
} from "../../../../main/typescript/ledgers/adapter-registry";
import { functionSelector } from "../../../../main/typescript/ledgers/evm/abi";
import { ESCROW_SIGNATURES } from "../../../../main/typescript/ledgers/evm/escrow-calls";
import { expectedEscrowRuntimeDigest } from "../../../../main/typescript/ledgers/evm/escrow-runtime";
import { bytesToHex } from "../../../../main/typescript/ledgers/evm/hex";
import {
  JsonRpcClient,
  JsonRpcTransport,
} from "../../../../main/typescript/ledgers/evm/json-rpc-client";
import { IEvmTransactionSigner } from "../../../../main/typescript/ledgers/evm/json-rpc-escrow";
import { JsonRpcTargetLedger } from "../../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import {
  contractAddress,
  signLegacyTransaction,
} from "../../../../main/typescript/ledgers/evm/legacy-transaction";
import {
  ConnectorFabricLedgerFacade,
  FabricConnectorCredential,
} from "../../../../main/typescript/ledgers/fabric/connector-fabric-facade";
import {
  ORACLE_OPERATOR_IDENTITY,
  OracleScenarioMetadata,
  oracleNamespaceNames,
} from "../../../../main/typescript/ledgers/oracle-scenario";
import {
  DEFAULT_TOKEN_HOLDERS,
  TokenScenarioMetadata,
} from "../../../../main/typescript/ledgers/token-scenario";
import {
  AresConfig,
  MigrationGranularity,
} from "../../../../main/typescript/protocol/ares-cfg";
import {
  fabricChaincodeRuntimeDigest,
  planGeneratorCodeDigest,
} from "../../../../main/typescript/protocol/code-digests";
import { MemberKeyPair } from "../../../../main/typescript/cryptography/crypto";
import {
  MemberRuntime,
  QuorumRoundPolicy,
} from "../../../../main/typescript/protocol/run";
import type { DockerAnvilNode } from "../../utils/docker-anvil-node";
import type { FabricBlockLedger } from "../../utils/fabric-aio-ledger";
import {
  contractCreationCode,
  escrowCreationCode,
  fund,
} from "../../utils/local-evm-node";
import {
  BlockLedgerSession,
  EvalLedgerPair,
  RunLedgerInstanceRefs,
  pairUsesEvm,
  sourceKindOfPair,
  startBlockLedgers,
  targetKindOfPair,
} from "../utils/eval-block-ledgers";
import {
  NODE_MEASURED_TRANSPORT,
  NODE_TRANSPORT,
  RECEIPT_WAIT_MS,
} from "../utils/eval-node-factory";
import {
  EvalNodeScenarioOptions,
  buildEvalNodeScenario,
  nodeAccount,
  nodeMemberKeyPair,
  nodeMemberSigner,
  nodeReceiptWaitingOf,
} from "./eval-node-scenario";
import {
  BuiltEvalScenario,
  ConflictInjectingReader,
  EvalAsset,
  EvalScenarioVariables,
  agreementMembersOf,
  checkEvalVariables,
  evalMemberIdsOf,
  evalRoundsPolicyOf,
  oracleGridOf,
  returnedBindingMembers,
} from "./eval-scenario";

const BUILDER = "buildEvalRealScenario";
const ACCOUNT_BALANCE_ETHER = 1_000n;
const FABRIC_SEED_BATCH_KEYS = 500;
const FABRIC_ESCROW_CONTRACT_ID = "ares-escrow";
const EVM_ESCROW_CONTRACT_ID = "AresEscrow";

export interface BuiltRealEvalScenario extends BuiltEvalScenario {
  readonly pair: EvalLedgerPair;
  readonly ledgerInstanceRefs: RunLedgerInstanceRefs;
}

export interface EvalRealScenarioOptions {
  readonly pair: EvalLedgerPair;
  readonly session?: BlockLedgerSession;
  readonly slotHint?: string;
  readonly bindingMembers?: readonly string[];
  readonly agreementMembers?: readonly string[];
  readonly confirmationBufferDepth?: number;
  readonly receiptPauseMs?: number;
  readonly receiptWaitMs?: number;
  readonly transport?: JsonRpcTransport;
  readonly measuredTransport?: JsonRpcTransport;
  readonly readBatchSize?: number;
}

async function fundAnvil(
  anvil: DockerAnvilNode,
  variables: EvalScenarioVariables,
): Promise<void> {
  const rpc = new JsonRpcClient({ url: anvil.url });
  const accounts = [
    nodeAccount("issuer"),
    nodeAccount("writer"),
    ...evalMemberIdsOf(variables.committeeSize).map(nodeMemberSigner),
  ];
  for (const account of accounts) {
    await fund(rpc, account.address, ACCOUNT_BALANCE_ETHER);
  }
}

function fabricMemberCredentialMap(
  fabric: FabricBlockLedger,
): Readonly<Record<string, FabricConnectorCredential>> {
  const map: Record<string, FabricConnectorCredential> = {};
  for (const [memberId, enrolled] of fabric.members.entries()) {
    map[memberId] = enrolled.credential;
    map[enrolled.clientIdentityId] = enrolled.credential;
  }
  return map;
}

/**
 * Seeds an oracle scope on a real Fabric source using `PutBatch` (at most 500
 * keys per transaction, rebuilding the Merkle tree once per batch) and takes
 * one height-pinned `Snapshot` per namespace.
 */
async function seedOracleOnRealFabric(
  fabric: FabricBlockLedger,
  runNamespacePrefix: string,
  keys: number,
  contracts: number,
  confirmationBufferDepth: number,
  scope: string[],
  expectedFinalState: Record<string, string>,
): Promise<{
  readonly source: LedgerAdapterSet;
  readonly sourceDescriptor: LedgerDescriptor;
  readonly oracle: OracleScenarioMetadata;
  readonly cutoffHeight: number;
  readonly seedTxCount: number;
}> {
  const grid = oracleGridOf(keys, contracts, scope, expectedFinalState);
  const kvDeployments: KvContractDeployment[] = oracleNamespaceNames(
    contracts,
  ).map((name) => ({
    name,
    contractId: `ares-kv-${name}`,
    channelName: fabric.channelName,
  }));
  const sourceDescriptor: LedgerDescriptor = {
    kind: "fabric",
    ledgerId: "fabric-source",
    endpoints: [`fabric://${fabric.info.containerName}/${fabric.channelName}`],
    contracts: {
      kv: kvDeployments,
      escrow: {
        contractId: FABRIC_ESCROW_CONTRACT_ID,
        channelName: fabric.channelName,
      },
    },
  };

  const facade = new ConnectorFabricLedgerFacade({
    ledgerId: sourceDescriptor.ledgerId,
    connector: fabric.connector,
    deployedContractName: fabric.contractName,
    channelName: fabric.channelName,
    runNamespacePrefix,
    kvDeployments: [
      ...kvDeployments.map((d) => ({
        contractId: d.contractId,
        namespaceName: d.name,
      })),
      ...(confirmationBufferDepth > 0
        ? [
            {
              contractId: "ares-kv-confirm-pad",
              namespaceName: "__confirm_pad",
            },
          ]
        : []),
    ],
    escrowContractId: FABRIC_ESCROW_CONTRACT_ID,
    defaultCredential: fabric.adminCredential,
    memberCredentials: fabricMemberCredentialMap(fabric),
  });

  // Group scoped keys by namespace for batched seeding (`PutBatch`).
  const byNamespace = new Map<string, Array<[string, string]>>();
  for (const namespaced of scope) {
    const sep = namespaced.indexOf("/");
    const nsName = namespaced.slice(0, sep);
    const plainKey = namespaced.slice(sep + 1);
    const list = byNamespace.get(nsName) ?? [];
    list.push([plainKey, expectedFinalState[namespaced] as string]);
    byNamespace.set(nsName, list);
  }

  let seedTxCount = 0;
  let cutoffHeight = 0;

  for (const deployment of kvDeployments) {
    const entries = byNamespace.get(deployment.name) ?? [];
    for (
      let offset = 0;
      offset < entries.length;
      offset += FABRIC_SEED_BATCH_KEYS
    ) {
      const slice = Object.fromEntries(
        entries.slice(offset, offset + FABRIC_SEED_BATCH_KEYS),
      );
      await facade.transact({
        channelName: fabric.channelName,
        contractName: deployment.contractId,
        invocationType: "SEND",
        methodName: "PutBatch",
        params: [JSON.stringify(slice)],
      });
      seedTxCount += 1;
    }

    const snapRes = await facade.transact({
      channelName: fabric.channelName,
      contractName: deployment.contractId,
      invocationType: "SEND",
      methodName: "Snapshot",
      params: [],
    });
    seedTxCount += 1;
    const snapMeta = JSON.parse(snapRes.functionOutput) as {
      readonly txId: string;
    };
    const snapBlock = await facade.blockNumberOfTx(snapMeta.txId);
    if (snapBlock > cutoffHeight) {
      cutoffHeight = snapBlock;
    }
  }

  // Advance channel blocks if confirmationBufferDepth > 0 so readers extract immediately.
  if (confirmationBufferDepth > 0) {
    while (
      (await facade.getLedgerHeight()) - cutoffHeight <
      confirmationBufferDepth
    ) {
      await facade.transact({
        channelName: fabric.channelName,
        contractName: "ares-kv-confirm-pad",
        invocationType: "SEND",
        methodName: "Put",
        params: ["pad", String(Date.now())],
      });
    }
  }

  const resolved = resolveLedgerAdapters({
    source: sourceDescriptor,
    target: sourceDescriptor,
    facades: { fabric: facade },
  });

  return {
    source: resolved.source,
    sourceDescriptor,
    oracle: {
      records: keys,
      recordKeys: grid.recordKeys,
      nonceKeys: grid.nonceKeys,
    },
    cutoffHeight,
    seedTxCount,
  };
}

/** Builds a real Fabric target adapter set over `ConnectorFabricLedgerFacade`. */
function buildRealFabricTarget(options: {
  readonly fabric: FabricBlockLedger;
  readonly runNamespacePrefix: string;
  readonly participants: readonly string[];
  readonly quorumSize: number;
  readonly migrationGranularity: MigrationGranularity;
  readonly globalTimeoutHeight?: number;
}): {
  readonly target: LedgerAdapterSet;
  readonly targetDescriptor: LedgerDescriptor;
  readonly migratorAddress: string;
  readonly expectedCodeDigest: string;
  readonly controllerKeys: Readonly<Record<string, string>>;
} {
  const { fabric, participants } = options;
  const targetDescriptor: LedgerDescriptor = {
    kind: "fabric",
    ledgerId: "fabric-target",
    endpoints: [`fabric://${fabric.info.containerName}/${fabric.channelName}`],
    contracts: {
      kv: [],
      escrow: {
        contractId: FABRIC_ESCROW_CONTRACT_ID,
        channelName: fabric.channelName,
      },
    },
  };
  const migratorAddress = `${fabric.channelName}/${FABRIC_ESCROW_CONTRACT_ID}`;
  const controllerKeys: Record<string, string> = {};
  for (const id of participants) {
    const enrolled = fabric.members.get(id);
    if (enrolled === undefined) {
      throw new Error(
        `${BUILDER}: Fabric target ledger has no enrolled X.509 identity for member ${id}`,
      );
    }
    controllerKeys[id] = enrolled.clientIdentityId;
  }
  const expectedCodeDigest = fabricChaincodeRuntimeDigest();
  const escrowDeployment = {
    deferDeployment: true,
    controllerKeys,
    committee: participants,
    quorum: options.quorumSize,
    migrationGranularity: options.migrationGranularity,
    ...(options.globalTimeoutHeight === undefined
      ? {}
      : { globalTimeoutHeight: options.globalTimeoutHeight }),
  };
  const facade = new ConnectorFabricLedgerFacade({
    ledgerId: targetDescriptor.ledgerId,
    connector: fabric.connector,
    deployedContractName: fabric.contractName,
    channelName: fabric.channelName,
    runNamespacePrefix: options.runNamespacePrefix,
    kvDeployments: [],
    escrowContractId: FABRIC_ESCROW_CONTRACT_ID,
    defaultCredential: fabric.adminCredential,
    memberCredentials: fabricMemberCredentialMap(fabric),
    escrow: escrowDeployment,
    codeDigest: expectedCodeDigest,
  });
  const resolved = resolveLedgerAdapters({
    source: targetDescriptor,
    target: targetDescriptor,
    facades: { fabric: facade },
    escrow: escrowDeployment,
  });
  return {
    target: resolved.target,
    targetDescriptor,
    migratorAddress,
    expectedCodeDigest,
    controllerKeys,
  };
}

/** Builds a real EVM target adapter set (`JsonRpcTargetLedger.reserve`) on Docker Anvil. */
async function buildRealEvmTarget(options: {
  readonly anvil: DockerAnvilNode;
  readonly memberIds: readonly string[];
  readonly participants: readonly string[];
  readonly quorumSize: number;
  readonly migrationGranularity: MigrationGranularity;
  readonly globalTimeoutHeight?: number;
  readonly receiptPauseMs?: number;
  readonly receiptWaitMs?: number;
  readonly measuredTransport: JsonRpcTransport;
  readonly readBatchSize: number;
}): Promise<{
  readonly target: LedgerAdapterSet;
  readonly targetDescriptor: LedgerDescriptor;
  readonly escrow: JsonRpcTargetLedger;
  readonly migratorAddress: string;
  readonly expectedCodeDigest: string;
  readonly controllerKeys: Readonly<Record<string, string>>;
}> {
  const { anvil, memberIds, participants, migrationGranularity } = options;
  if (migrationGranularity === "full") {
    throw new Error(
      `${BUILDER}: no escrow implementation for full granularity`,
    );
  }
  const waiting = nodeReceiptWaitingOf({
    receiptPauseMs: options.receiptPauseMs,
    receiptWaitMs: options.receiptWaitMs ?? RECEIPT_WAIT_MS,
  });
  const receiptReadings = {
    receiptPauseMs: waiting.receiptPauseMs,
    receiptAttempts: waiting.receiptAttempts,
  };
  const leader = nodeMemberSigner(memberIds[0] as string);
  const rpc = new JsonRpcClient({
    url: anvil.url,
    transport: options.measuredTransport,
  });
  const nonceHex = await rpc.call<string>("eth_getTransactionCount", [
    leader.address,
    "latest",
  ]);
  const migratorAddress = contractAddress(leader.address, BigInt(nonceHex));
  const expectedCodeDigest = expectedEscrowRuntimeDigest(
    migrationGranularity,
    options.globalTimeoutHeight,
  );
  const voteSelectors = new Set(
    [ESCROW_SIGNATURES.prepare, ESCROW_SIGNATURES.approve].map((sig) =>
      bytesToHex(functionSelector(sig)),
    ),
  );
  const targetSigner = (id: string): IEvmTransactionSigner => {
    const account = nodeMemberSigner(id);
    return {
      address: account.address,
      sign: (transaction, chain) => {
        if (
          chain !== anvil.chainId ||
          transaction.to !== migratorAddress ||
          transaction.value !== 0n ||
          !voteSelectors.has(bytesToHex(transaction.data.subarray(0, 4)))
        ) {
          throw new Error(
            "Member signer only authorizes votes at its migrator",
          );
        }
        return signLegacyTransaction(transaction, chain, account.privateKey);
      },
    };
  };
  const escrow = JsonRpcTargetLedger.reserve(
    {
      escrowAddress: migratorAddress,
      expectedCodeDigest,
      ledgerId: "evm-target",
      url: anvil.url,
      chainId: anvil.chainId,
      committee: participants,
      quorum: options.quorumSize,
      migrationGranularity,
      ...(options.globalTimeoutHeight === undefined
        ? {}
        : { globalTimeoutHeight: options.globalTimeoutHeight }),
      signers: Object.fromEntries(
        participants.map((id) => [id, targetSigner(id)]),
      ),
      extraSigners: Object.fromEntries(
        participants.map((id) => [id, nodeMemberSigner(id)]),
      ),
      writer: leader,
      transport: options.measuredTransport,
      readBatchSize: options.readBatchSize,
      ...receiptReadings,
    },
    escrowCreationCode(),
  );
  const targetDescriptor: LedgerDescriptor = {
    kind: "besu",
    ledgerId: "evm-target",
    endpoints: [anvil.url],
    contracts: {
      kv: [],
      escrow: {
        contractId: EVM_ESCROW_CONTRACT_ID,
        address: escrow.escrowAddress(),
      },
    },
  };
  const target = nodeAdapterSetFor(
    targetDescriptor,
    {
      url: anvil.url,
      chainId: anvil.chainId,
      operator: nodeAccount("issuer"),
      probeRecipient: nodeAccount("writer").address,
      receiptWaiting: {
        receiptPauseMs: waiting.receiptPauseMs,
        receiptWaitMs: waiting.receiptWaitMs,
      },
    },
    escrow,
  );
  const controllerKeys = Object.fromEntries(
    participants.map((id) => [id, nodeMemberSigner(id).address]),
  );
  return {
    target,
    targetDescriptor,
    escrow,
    migratorAddress,
    expectedCodeDigest,
    controllerKeys,
  };
}

/**
 * Builds one complete real-ledger evaluation scenario for `options.pair`.
 * When `options.session` is omitted, opens a dedicated single-run
 * `BlockLedgerSession` and closes it inside `dispose()`.
 */
export async function buildEvalRealScenario(
  variables: EvalScenarioVariables,
  options: EvalRealScenarioOptions,
): Promise<BuiltRealEvalScenario> {
  const { pair } = options;
  const asset: EvalAsset = variables.asset ?? "oracle";
  if (asset === "token" && sourceKindOfPair(pair) === "fabric") {
    throw new Error(
      `${BUILDER}: ASSET=token requires an EVM source pair (evm-evm or evm-fabric); Fabric deploys no ERC-20 token contract (got ${pair})`,
    );
  }
  checkEvalVariables(variables, BUILDER);

  const estimatedEntries =
    asset === "token"
      ? (variables.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS) *
        variables.contracts
      : variables.keys + variables.contracts;
  const ownSession = options.session === undefined;
  const session =
    options.session ??
    (await startBlockLedgers({
      pair,
      blockName: `${pair}-${asset}-${estimatedEntries}`,
      committeeSize: variables.committeeSize,
      estimatedEntries,
    }));

  let runAnvil: DockerAnvilNode | undefined;
  const disposeScenario = async (): Promise<void> => {
    await runAnvil?.stop().catch(() => undefined);
    if (ownSession) {
      await session.close().catch(() => undefined);
    }
  };

  try {
    if (pairUsesEvm(pair)) {
      runAnvil = await session.openRunAnvil();
      await fundAnvil(runAnvil, variables);
    }
    const ledgerInstanceRefs = session.nextRunBinding(
      options.slotHint,
      runAnvil,
    );
    const transport = options.transport ?? NODE_TRANSPORT;
    const measuredTransport =
      options.measuredTransport ?? NODE_MEASURED_TRANSPORT;
    const receiptWaitMs = options.receiptWaitMs ?? RECEIPT_WAIT_MS;
    const confirmationBufferDepth = options.confirmationBufferDepth ?? 0;

    // 1. Pair `evm-evm`: run against the fresh per-run Docker Anvil container.
    if (pair === "evm-evm") {
      const anvil = runAnvil!;
      const nodeOpts: EvalNodeScenarioOptions = {
        url: anvil.url,
        chainId: anvil.chainId,
        escrowCreationCode: escrowCreationCode(),
        tokenCreationCode: contractCreationCode("AresMigrationToken"),
        kvStoreCreationCode: contractCreationCode("AresKVStore"),
        transport,
        measuredTransport,
        receiptWaitMs,
        ...(options.receiptPauseMs === undefined
          ? {}
          : { receiptPauseMs: options.receiptPauseMs }),
        ...(options.readBatchSize === undefined
          ? {}
          : { readBatchSize: options.readBatchSize }),
        ...(options.confirmationBufferDepth === undefined
          ? {}
          : { confirmationBufferDepth: options.confirmationBufferDepth }),
        ...(options.bindingMembers === undefined
          ? {}
          : { bindingMembers: options.bindingMembers }),
        ...(options.agreementMembers === undefined
          ? {}
          : { agreementMembers: options.agreementMembers }),
      };
      const base = await buildEvalNodeScenario(variables, nodeOpts);
      return {
        ...base,
        pair,
        ledgerInstanceRefs,
        dispose: disposeScenario,
      };
    }

    const migrationGranularity: MigrationGranularity =
      variables.migrationGranularity ?? "packed";
    const memberIds = evalMemberIdsOf(variables.committeeSize);
    const participants = returnedBindingMembers(
      memberIds,
      options.bindingMembers,
    );
    const agreementMembers =
      options.agreementMembers === undefined
        ? participants
        : agreementMembersOf(variables, options.agreementMembers, BUILDER);

    // 2. Build & seed the real source side (`evm` or `fabric`).
    let source: LedgerAdapterSet;
    let sourceDescriptor: LedgerDescriptor;
    let scope: string[] = [];
    let expectedFinalState: Record<string, string> = {};
    let cutoffHeight: number;
    let sourceSeedTxCount: number;
    let oracle: OracleScenarioMetadata = {
      records: 0,
      recordKeys: [],
      nonceKeys: [],
    };
    let token: TokenScenarioMetadata | null = null;

    if (sourceKindOfPair(pair) === "evm") {
      const anvil = runAnvil!;
      const evmSourceScenario = await buildEvalNodeScenario(variables, {
        url: anvil.url,
        chainId: anvil.chainId,
        escrowCreationCode: escrowCreationCode(),
        tokenCreationCode: contractCreationCode("AresMigrationToken"),
        kvStoreCreationCode: contractCreationCode("AresKVStore"),
        transport,
        measuredTransport,
        receiptWaitMs,
        confirmationBufferDepth,
        bindingMembers: options.bindingMembers,
        agreementMembers: options.agreementMembers,
      });
      source = evmSourceScenario.source;
      sourceDescriptor = evmSourceScenario.sourceDescriptor;
      scope = [...evmSourceScenario.config.scope];
      expectedFinalState = { ...evmSourceScenario.expectedFinalState };
      cutoffHeight = evmSourceScenario.config.cutoffHeight;
      sourceSeedTxCount = evmSourceScenario.sourceSeedTxCount;
      oracle = evmSourceScenario.oracle;
      token = evmSourceScenario.token;
    } else {
      const seededFabric = await seedOracleOnRealFabric(
        session.sourceFabric!,
        `${ledgerInstanceRefs.runNamespacePrefix}:src`,
        variables.keys,
        variables.contracts,
        confirmationBufferDepth,
        scope,
        expectedFinalState,
      );
      source = seededFabric.source;
      sourceDescriptor = seededFabric.sourceDescriptor;
      cutoffHeight = seededFabric.cutoffHeight;
      sourceSeedTxCount = seededFabric.seedTxCount;
      oracle = seededFabric.oracle;
    }

    // 3. Build the real target side (`fabric` or `evm`).
    let target: LedgerAdapterSet;
    let targetDescriptor: LedgerDescriptor;
    let migratorAddress: string;
    let expectedCodeDigest: string;
    let controllerKeys: Readonly<Record<string, string>>;
    let settledFinalState:
      | (() => Promise<ReadonlyMap<string, string> | null>)
      | undefined;

    if (targetKindOfPair(pair) === "fabric") {
      const builtFabricTarget = buildRealFabricTarget({
        fabric: session.targetFabric!,
        runNamespacePrefix: `${ledgerInstanceRefs.runNamespacePrefix}:tgt`,
        participants,
        quorumSize: variables.quorumSize,
        migrationGranularity,
        globalTimeoutHeight: variables.globalTimeoutHeight,
      });
      target = builtFabricTarget.target;
      targetDescriptor = builtFabricTarget.targetDescriptor;
      migratorAddress = builtFabricTarget.migratorAddress;
      expectedCodeDigest = builtFabricTarget.expectedCodeDigest;
      controllerKeys = builtFabricTarget.controllerKeys;
    } else {
      const anvil = runAnvil!;
      const builtEvmTarget = await buildRealEvmTarget({
        anvil,
        memberIds,
        participants,
        quorumSize: variables.quorumSize,
        migrationGranularity,
        globalTimeoutHeight: variables.globalTimeoutHeight,
        receiptPauseMs: options.receiptPauseMs,
        receiptWaitMs,
        measuredTransport,
        readBatchSize: options.readBatchSize ?? 1,
      });
      target = builtEvmTarget.target;
      targetDescriptor = builtEvmTarget.targetDescriptor;
      migratorAddress = builtEvmTarget.migratorAddress;
      expectedCodeDigest = builtEvmTarget.expectedCodeDigest;
      controllerKeys = builtEvmTarget.controllerKeys;
      settledFinalState = () => builtEvmTarget.escrow.settledFinalState();
    }

    // 4. Assemble committee keys, readers, signed targetKeyBindings, and AresConfig.
    const keyPairs: Record<string, MemberKeyPair> = {};
    const pubKeyring: Record<string, Uint8Array> = {};
    for (const id of memberIds) {
      keyPairs[id] = nodeMemberKeyPair(id);
      pubKeyring[id] = keyPairs[id].publicKey;
    }
    const byzantine =
      variables.conflicts > 0 ? memberIds[memberIds.length - 1] : undefined;
    const members: MemberRuntime[] = memberIds.map((id) => {
      const reader = source.createReader({
        readerId: id,
        keyPair: keyPairs[id]!,
      });
      return {
        memberId: id,
        keyPair: keyPairs[id]!,
        reader:
          byzantine === id
            ? new ConflictInjectingReader(
                reader,
                scope.slice(0, variables.conflicts),
              )
            : reader,
      };
    });

    const proposal = {
      migrationId: `ares-eval-${pair}-${randomUUID()}`,
      migratorAddress,
      sourceLedgerId: source.ledgerId,
      targetLedgerId: target.ledgerId,
      committee: memberIds,
      scope,
      cutoffHeight,
      confirmationBufferDepth,
      endorsementQuorumSize: variables.quorumSize,
      identityMap: {
        "ares-eval-user": "ares-eval-user",
        ...(asset === "oracle" && {
          [ORACLE_OPERATOR_IDENTITY]: ORACLE_OPERATOR_IDENTITY,
        }),
      },
      escrowCodeDigest: expectedCodeDigest,
      planGeneratorDigest: planGeneratorCodeDigest(),
      migrationGranularity,
      ...((variables.batchSize ?? variables.stageBatchSize) === undefined
        ? {}
        : { batchSize: variables.batchSize ?? variables.stageBatchSize }),
      ...(variables.viewCheck === undefined
        ? {}
        : { viewCheck: variables.viewCheck }),
      ...(variables.globalTimeoutHeight === undefined
        ? {}
        : { timeouts: { deltaGHeight: variables.globalTimeoutHeight } }),
    } satisfies AresConfig;

    const invitation = migrationInvitation(proposal);
    const config: AresConfig = {
      ...proposal,
      targetKeyBindings: participants.map((id) =>
        bindTargetKey(invitation, keyPairs[id]!, controllerKeys[id]!),
      ),
    };
    const roundsPolicy: QuorumRoundPolicy | undefined =
      evalRoundsPolicyOf(variables);

    return {
      variables,
      pair,
      ledgerInstanceRefs,
      agreementMembers,
      config,
      members: members.map((member) => ({
        ...member,
        expectedInstance: { ...invitation },
        expectedRuntimeCodeDigest: expectedCodeDigest,
      })),
      keyPairs,
      pubKeyring,
      source,
      target,
      sourceDescriptor,
      targetDescriptor,
      expectedFinalState,
      sourceSeedTxCount,
      roundsPolicy,
      conflictKeys:
        variables.conflicts > 0 ? scope.slice(0, variables.conflicts) : [],
      asset,
      oracle,
      token,
      measuredTransport,
      ...(settledFinalState === undefined ? {} : { settledFinalState }),
      ...(ownSession || runAnvil !== undefined
        ? { dispose: disposeScenario }
        : {}),
    };
  } catch (error) {
    await disposeScenario();
    throw error;
  }
}
