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
 *   Invariant 1 (config binding)     -> AresConfig, digestConfig
 *   Invariant 2 (height/root)        -> acceptSignedView, ISourceLedgerAnchor
 *   Invariant 3 (determinism)        -> mergeViews, MergeAbortedError
 *   Invariant 4 (endorsement)        -> evaluateEndorsements,
 *                                       decisionRecordDigest
 *   Invariant 5 (checkpoints)        -> checkpointDigest, CheckpointRecord
 *   Definition 6 (run/trace)         -> TraceEvent
 *   Definition 7 (predicates A/S/C/F)-> ViolationPredicates (judgeReport)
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
 *                                       stageBatchSizeOf, deliveredValueOf,
 *                                       EscrowDeployment.migrationGranularity
 *   MigrationCapable contracts       -> MigrationCapableContract, CapabilityReader,
 *                                       CapabilityAnchor, JsonRpcCapability
 *   Chains and their RPC endpoints   -> NetworkId, ChainDefinition,
 *                                       RpcEndpoint, RpcPool, clientForChain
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

export * from "./canonical";
export * from "./crypto";
export * from "./merkle";
export * from "./ares-cfg";
export * from "./hashing";
export * from "./plan-digest";
export * from "./escrow-rules";
export * from "./ledger-reader";
export * from "./in-memory-ledger";
export * from "./conflict";
export * from "./merge";
export * from "./target-ledger";
export * from "./plan";
export * from "./state-machine";
export * from "./judge";
export * from "./run-log";
export * from "./operation-log";
export * from "./run";
export * from "./invariants";
export * from "./baseline";

// Ledger seam implementations (adapter registry + besu/fabric adapters).
export * from "./ledgers/adapter-registry";
export * from "./ledgers/kv-view";
export * from "./ledgers/fabric/fabric-client";
export * from "./ledgers/fabric/simulated-fabric-ledger";
export * from "./ledgers/fabric/FabricLedgerReader";
export * from "./ledgers/fabric/FabricStateAnchor";
export * from "./ledgers/fabric/FabricEscrowTarget";
export * from "./ledgers/besu/besu-client";
export * from "./ledgers/besu/simulated-besu-ledger";
export * from "./ledgers/besu/BesuLedgerReader";
export * from "./ledgers/besu/BesuStateAnchor";
export * from "./ledgers/besu/BesuEscrowTarget";

// Shared wiring for demos and the evaluation harness.
export * from "./ledgers/eval-scenario";
// The same cells on a local EVM node: the source contracts and the escrow deployed there.
export * from "./ledgers/eval-node-scenario";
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
export * from "./ledgers/evm/persisting-json-rpc-client";
export * from "./ledgers/evm/json-rpc-kv-store";
// A contract that implements IMigrationCapable: the reader and the anchor over one or several.
export * from "./ledgers/capability";
// The same contract on an EVM node, through JSON-RPC.
export * from "./ledgers/evm/json-rpc-capable";
export * from "./chains";
