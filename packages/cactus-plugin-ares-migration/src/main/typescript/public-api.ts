/*
 * Public API of @hyperledger-cacti/cactus-plugin-ares-migration.
 *
 * Ares: a fault-tolerant blockchain migration protocol (Agreement,
 * Initialization, Migration), implemented over ledger seam interfaces.
 * Paper constructs -> symbols:
 *
 *   Protocol Agreement               -> AresMigrationRun (agreement phase),
 *                                       AgreementRecord, RunLog
 *   Protocol Initialization          -> ILedgerReader / extractView,
 *                                       acceptSignedView, detectConflicts,
 *                                       mergeViews, AresMigrationRun
 *   Protocol Migration               -> buildPlanWithDigest,
 *                                       stagingUnitsOf, ITargetLedger,
 *                                       checkpointDigest, AresMigrationRun
 *   Run's log (single publication)   -> RunLog
 *   Plan digest d*                   -> plan-digest (buildPlanTree,
 *                                       planBlock), plan (buildPlanWithDigest)
 *   Migration escrow                 -> escrow-rules (the discipline),
 *                                       target-ledger (the port),
 *                                       InMemoryTargetLedger
 *   I1 (config binding)     -> AresConfig, digestConfig
 *   I3 (height/root)        -> acceptSignedView, ISourceLedgerAnchor
 *   I4 (determinism)        -> mergeViews, MergeAbortedError
 *   I5 (endorsement)        -> evaluateEndorsements,
 *                                       decisionRecordDigest
 *   I6 (checkpoints)        -> checkpointDigest, CheckpointRecord
 *   Definition 6 (run/trace)         -> TraceEvent
 *   Definition 7 (predicates A/S/C)  -> ViolationPredicates (judgeReport)
 *   Definition 8 (evidence/judge)    -> EvidenceBundle, judgeReport,
 *                                       judgeBlame, judgeVerifies
 *   Fig. fig:stages state machine    -> MemberStateMachine, MemberPhase
 *   Run phases and progress events   -> AresRunPhase, AresRunEvent
 *   Burn-on-source (Protocol Migration) -> ISourceLedgerAnchor.decommission,
 *                                       SourceDecommission
 *   Proof format of a view           -> ProofFormat, proofFormatOf,
 *                                       EntryNotarization,
 *                                       notarizationDigest
 *   Migration granularity of the escrow   -> MigrationGranularity, migrationGranularityOf,
 *                                       batchSizeOf, deliveredValueOf,
 *                                       EscrowDeployment.migrationGranularity
 *   Migratable contracts             -> IMigratable, IMigratableContract,
 *                                       MigrationCapableContract,
 *                                       CapabilityReader, CapabilityAnchor,
 *                                       JsonRpcCapability, JsonRpcMigratable
 *   Chains and their RPC endpoints   -> NetworkId, ChainDefinition,
 *                                       RpcEndpoint, RpcPool, clientForChain
 *   Cacti plugin                     -> PluginAresMigration,
 *                                       PluginFactoryAresMigration,
 *                                       createPluginFactory
 *
 * The protocol core above is ledger-free and asynchronous only at its
 * three ledger ports (ILedgerReader, ISourceLedgerAnchor, ITargetLedger),
 * which AresMigrationRun.execute() awaits; its pure functions - view
 * acceptance, Merge, the plan digest, endorsement evaluation, the escrow
 * discipline, the judge, and the invariant self-check over a plain
 * EscrowSnapshot - are synchronous. The `ledgers/` module family adds
 * besu/fabric seam implementations (readers, state anchors, escrow targets)
 * behind the adapter registry, with in-process simulated facades standing in
 * for real connector deployments where infrastructure is unavailable.
 */

import type { IPluginFactoryOptions } from "@hyperledger-cacti/cactus-core-api";

import { PluginFactoryAresMigration } from "./plugin-factory-ares-migration";

export { PluginAresMigration } from "./plugin-ares-migration";
// A type-only export: Bun, which runs the command of the campaign, compiles
// one file at a time and cannot tell that the name is an interface.
export type { IPluginAresMigrationOptions } from "./plugin-ares-migration";

export * from "./cryptography/canonical";
export * from "./cryptography/crypto";
export * from "./cryptography/merkle";
export * from "./protocol/ares-cfg";
export * from "./evidence/judge-bindings";
export * from "./protocol/code-digests";
export * from "./cryptography/hashing";
export * from "./migration/plan-digest";
export * from "./migration/escrow-rules";
export * from "./views/ledger-reader";
export { signBungeeSnapshot } from "./views/bungee-view";
export type { IBungeeHeightSnapshot } from "./views/bungee-view";
export * from "./ledgers/in-memory-ledger";
export * from "./views/conflict";
export * from "./views/merge";
export * from "./migration/target-ledger";
export * from "./migration/plan";
export * from "./protocol/state-machine";
export * from "./evidence/judge";
export * from "./evidence/audit-context";
export * from "./evidence/run-log";
export * from "./views/view-transport";
export * from "./evidence/operation-log";
export * from "./evidence/protocol-record";
export * from "./protocol/run";
export * from "./evidence/invariants";
export * from "./migration/baseline";

// Ledger seam implementations (adapter registry + besu/fabric adapters).
export * from "./ledgers/adapter-registry";
export * from "./ledgers/kv-view";
export * from "./ledgers/fabric/fabric-client";
export { ConnectorFabricLedgerFacade } from "./ledgers/fabric/connector-fabric-facade";
export type {
  ConnectorFabricLedgerFacadeOptions,
  ConnectorKvDeployment,
  FabricConnectorCredential,
  IFabricConnectorLike,
} from "./ledgers/fabric/connector-fabric-facade";
export * from "./ledgers/fabric/simulated-fabric-ledger";
export * from "./ledgers/fabric/FabricLedgerReader";
export * from "./ledgers/fabric/FabricStateAnchor";
export * from "./ledgers/fabric/FabricEscrowTarget";
export * from "./ledgers/besu/besu-client";
export * from "./ledgers/besu/simulated-besu-ledger";
export * from "./ledgers/besu/BesuLedgerReader";
export * from "./ledgers/besu/BesuStateAnchor";
export * from "./ledgers/besu/BesuEscrowTarget";

// SATP oracle scenario layer (use case: migrating the oracle contract).
export * from "./ledgers/oracle-scenario";
// Token scenario layer (the example asset that implements IMigrationCapable).
export * from "./ledgers/token-scenario";
export * from "./ledgers/evm/hex";
export * from "./ledgers/evm/rlp";
export * from "./ledgers/evm/abi";
export * from "./ledgers/evm/legacy-transaction";
export * from "./ledgers/evm/json-rpc-client";
export * from "./ledgers/evm/escrow-calls";
export * from "./ledgers/evm/json-rpc-escrow";
export * from "./ledgers/evm/json-rpc-target-ledger";
export * from "./ledgers/evm/json-rpc-migrated-token";
export * from "./ledgers/evm/persisting-json-rpc-client";
export * from "./ledgers/evm/json-rpc-kv-store";
// A contract that implements IMigrationCapable: the reader and the anchor over one or several.
export * from "./ledgers/capability";
// The same contract on an EVM node, through JSON-RPC.
export * from "./ledgers/evm/json-rpc-capable";
export * from "./chains";

export { PluginFactoryAresMigration } from "./plugin-factory-ares-migration";

/**
 * Instantiates a {@link PluginFactoryAresMigration} for dynamic or in-process
 * Cacti plugin registration.
 */
export async function createPluginFactory(
  pluginFactoryOptions: IPluginFactoryOptions,
): Promise<PluginFactoryAresMigration> {
  return new PluginFactoryAresMigration(pluginFactoryOptions);
}
