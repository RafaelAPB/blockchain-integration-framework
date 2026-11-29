/*
 * Shared scenario wiring for the Ares evaluation harness and demos: builds
 * both ledger descriptors, resolves their (by default simulated) adapters,
 * seeds the source as a deployed SATP oracle (use-case re-scope,
 * 2026-11-17: content-addressed records + nonce scalar in `satp-oracle`
 * namespaces, see oracle-scenario.ts), and assembles the committee,
 * configuration, and readers the protocol core needs.
 *
 * Building a scenario is asynchronous: the seeding goes through the ledger
 * facades, which answer with promises.
 *
 * The committee stays in-process (documented deviation from the paper's
 * multi-process consortium): every member runs inside one process and
 * quorum "collection" is the in-process assembly of endorsement offers.
 */

import { AresConfig, MigrationDetail } from "../ares-cfg";
import { keccak256Hex } from "../canonical";
import { MemberKeyPair, PublicKeyring, generateMemberKeyPair } from "../crypto";
import { ILedgerReader, SignedView } from "../ledger-reader";
import { QuorumRoundPolicy, MemberRuntime } from "../run";
import {
  ORACLE_NONCE_KEY,
  ORACLE_OPERATOR_IDENTITY,
  OracleScenarioMetadata,
  oracleNamespaceNames,
  oracleNonceValue,
  oracleObservation,
  oracleRecordId,
} from "./oracle-scenario";
import { namespacedKey } from "./simulated/simulated-kv-core";
import {
  LedgerDescriptor,
  LedgerAdapterSet,
  resolveLedgerAdapters,
} from "./adapter-registry";
import { SimulatedBesuLedger } from "./besu/simulated-besu-ledger";
import { SimulatedFabricLedger } from "./fabric/simulated-fabric-ledger";

/** The two migration directions of the evaluation. */
export type EvalDirection = "besu-to-fabric" | "fabric-to-besu";

/** Env-parameterized variables of one evaluation cell. */
export interface EvalScenarioVariables {
  readonly direction: EvalDirection;
  /** KEYS: number of oracle records migrated (one setData each). */
  readonly keys: number;
  /** CONTRACTS: deployed oracle instances on the source (key namespaces). */
  readonly contracts: number;
  /** N: committee size (1 for smoke, 3 for the paper's worked example). */
  readonly committeeSize: number;
  /** QUORUM: endorsement quorum size Q_e. */
  readonly quorumSize: number;
  /**
   * CONFLICTS (stretch, off by default): number of scope keys whose value
   * one Byzantine reader mutates; the fabricated view is expected to be
   * rejected at acceptance (Invariant 2), not resolved as a decision.
   */
  readonly conflicts: number;
  /**
   * ABORT_AT (stretch, off by default): starve a quorum round to measure
   * time-to-abort and the evidence an abort produces.
   */
  readonly abortAt: "agree" | "consolidation" | undefined;
}

export interface BuiltEvalScenario {
  readonly variables: EvalScenarioVariables;
  readonly config: AresConfig;
  readonly members: readonly MemberRuntime[];
  readonly keyPairs: Readonly<Record<string, MemberKeyPair>>;
  readonly pubKeyring: PublicKeyring;
  readonly source: LedgerAdapterSet;
  readonly target: LedgerAdapterSet;
  readonly sourceDescriptor: LedgerDescriptor;
  readonly targetDescriptor: LedgerDescriptor;
  /** Identity-mapped source scope at the cut-off (expected target state). */
  readonly expectedFinalState: Readonly<Record<string, string>>;
  /** Transactions the seeding of the source consumed (cost baseline). */
  readonly sourceSeedTxCount: number;
  /** Quorum policy implementing the ABORT_AT stretch knob, if set. */
  readonly roundsPolicy: QuorumRoundPolicy | undefined;
  /** Scope keys the CONFLICTS knob mutates in the Byzantine reader's view. */
  readonly conflictKeys: readonly string[];
  /** SATP-oracle metadata of the seeded use case (records + nonces). */
  readonly oracle: OracleScenarioMetadata;
}

/** Fixed digest binding the escrow code (both ledger families). */
export const ARES_ESCROW_CODE_DIGEST = "ares-escrow-v1-plain-kv";

/**
 * Deterministic value for a seeded key: 64-char hex, data-independent.
 * Legacy generic plain-KV seed helper; the oracle scenario seeds realistic
 * observation payloads instead (oracle-scenario.ts) - kept for backward
 * compatibility of the package's exported surface.
 */
export function seededValue(namespaced: string): string {
  return keccak256Hex({ kind: "ares-eval-seed", key: namespaced });
}

function memberIdsOf(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `M${i + 1}`);
}

/**
 * Deterministic 20-byte pseudo-address for a simulated Besu deployment, so
 * descriptor, facade routing, and adapters all agree on the same address.
 */
function besuAddressOf(seed: string): string {
  return `0x${keccak256Hex({ kind: "simulated-besu-address", seed }).slice(0, 40)}`;
}

/** Builds one ledger descriptor for the given kind and KV namespace count. */
function descriptorFor(
  kind: "besu" | "fabric",
  ledgerId: string,
  kvCount: number,
): LedgerDescriptor {
  const escrowId = kind === "besu" ? "AresEscrow" : "ares-escrow";
  const kvContractId = (name: string) =>
    kind === "besu" ? `AresKVStore-${name}` : `ares-kv-${name}`;
  return {
    kind,
    ledgerId,
    endpoints:
      kind === "besu" ? ["http://localhost:8545"] : ["http://localhost:8050"],
    contracts: {
      kv: oracleNamespaceNames(kvCount).map((name) =>
        kind === "besu"
          ? {
              name,
              contractId: kvContractId(name),
              address: besuAddressOf(`${ledgerId}:${kvContractId(name)}`),
            }
          : {
              name,
              contractId: kvContractId(name),
              channelName: "mychannel",
            },
      ),
      escrow:
        kind === "besu"
          ? {
              contractId: escrowId,
              address: besuAddressOf(`${ledgerId}:${escrowId}`),
            }
          : { contractId: escrowId, channelName: "mychannel" },
    },
  };
}

/**
 * A Byzantine reader for the CONFLICTS stretch knob: wraps an honest reader
 * and mutates the values of a fixed key subset. Because the mutated entries
 * no longer match their inclusion proofs or the header's view root, the
 * fabricated view must be REJECTED at acceptance (Invariant 2) and the
 * reader blamed by the judge - which is what the knob measures. Per-key
 * conflict DECISIONS would need a dual-visibility source (follow-up).
 */
class ConflictInjectingReader implements ILedgerReader {
  constructor(
    private readonly base: ILedgerReader,
    private readonly keys: readonly string[],
  ) {}

  public get readerId(): string {
    return this.base.readerId;
  }

  public get sourceLedgerId(): string {
    return this.base.sourceLedgerId;
  }

  public async extractView(cfg: AresConfig): Promise<SignedView> {
    const honest = await this.base.extractView(cfg);
    const mutate = new Set(this.keys);
    return {
      ...honest,
      entries: honest.entries.map((entry) =>
        mutate.has(entry.key)
          ? { ...entry, value: `${entry.value}-byzantine` }
          : entry,
      ),
    };
  }
}

/**
 * Builds a complete evaluation scenario. Fresh per call: a completed
 * migration decommissions (burns) its source, so every run rebuilds.
 */
export async function buildEvalScenario(
  variables: EvalScenarioVariables,
): Promise<BuiltEvalScenario> {
  if (variables.keys < 1) {
    throw new Error("buildEvalScenario: KEYS must be >= 1");
  }
  if (variables.contracts < 1) {
    throw new Error("buildEvalScenario: CONTRACTS must be >= 1");
  }
  if (variables.committeeSize < 1) {
    throw new Error("buildEvalScenario: N must be >= 1");
  }
  if (variables.quorumSize > variables.committeeSize) {
    throw new Error("buildEvalScenario: QUORUM must not exceed N");
  }

  const sourceKind =
    variables.direction === "besu-to-fabric" ? "besu" : "fabric";
  const targetKind =
    variables.direction === "besu-to-fabric" ? "fabric" : "besu";
  const sourceDescriptor = descriptorFor(
    sourceKind,
    `sim-${sourceKind}-source`,
    variables.contracts,
  );
  const targetDescriptor = descriptorFor(
    targetKind,
    `sim-${targetKind}-target`,
    // The target needs its escrow deployment; one spare KV namespace keeps
    // the simulated chain's height model uniform (never migrated into).
    1,
  );

  // The target's escrow is deployed for the committee of the run and its
  // quorum, as the contract's constructor and the chaincode's InitEscrow
  // fix them - and for the migration detail of the run's configuration:
  // the whole record, the only level the escrow implements.
  const migrationDetail: MigrationDetail = "full";
  const adapters = resolveLedgerAdapters({
    source: sourceDescriptor,
    target: targetDescriptor,
    escrow: {
      committee: memberIdsOf(variables.committeeSize),
      quorum: variables.quorumSize,
      migrationDetail,
    },
  });

  // ---- Seed the source as a deployed SATP oracle (real tx accounting) --
  // KEYS oracle observations (one setData each), spread across the deployed
  // oracle namespaces; every record is content-addressed by its
  // keccak256(abi.encodePacked(data)) id, and every namespace carries its
  // reserved nonce scalar (the contract increments it once per setData).
  const names = oracleNamespaceNames(variables.contracts);
  const recordsPerNamespace: Record<string, number> = {};
  const expectedFinalState: Record<string, string> = {};
  const scope: string[] = [];
  for (let i = 0; i < variables.keys; i += 1) {
    const namespace = names[i % names.length];
    const observation = oracleObservation(i);
    const namespaced = namespacedKey(namespace, oracleRecordId(observation));
    scope.push(namespaced);
    expectedFinalState[namespaced] = observation;
    recordsPerNamespace[namespace] = (recordsPerNamespace[namespace] ?? 0) + 1;
  }
  const nonceKeys: string[] = [];
  for (const namespace of names) {
    const namespaced = namespacedKey(namespace, ORACLE_NONCE_KEY);
    scope.push(namespaced);
    nonceKeys.push(namespaced);
    expectedFinalState[namespaced] = oracleNonceValue(
      recordsPerNamespace[namespace] ?? 0,
    );
  }
  scope.sort();
  nonceKeys.sort();
  const nonceKeySet = new Set(nonceKeys);
  const recordKeys = scope.filter((key) => !nonceKeySet.has(key));
  const oracle: OracleScenarioMetadata = {
    records: variables.keys,
    recordKeys,
    nonceKeys,
  };
  // One seeding transaction per key (per-namespace batching would understate
  // the baseline); values are written through the facade's Put surface.
  for (const namespaced of scope) {
    const separator = namespaced.indexOf("/");
    const namespace = namespaced.slice(0, separator);
    const rawKey = namespaced.slice(separator + 1);
    await writeKv(
      adapters.source,
      namespace,
      rawKey,
      expectedFinalState[namespaced],
      sourceDescriptor,
    );
  }
  const sourceSeedTxCount = txCountOf(adapters.source);

  // ---- Committee, configuration, readers --------------------------------
  const memberIds = memberIdsOf(variables.committeeSize);
  const keyPairs: Record<string, MemberKeyPair> = {};
  const pubKeyring: Record<string, Uint8Array> = {};
  for (const id of memberIds) {
    const keyPair = generateMemberKeyPair(id);
    keyPairs[id] = keyPair;
    pubKeyring[id] = keyPair.publicKey;
  }
  const byzantine =
    variables.conflicts > 0 ? memberIds[memberIds.length - 1] : undefined;
  const members: MemberRuntime[] = memberIds.map((id) => {
    const reader = adapters.source.createReader({
      readerId: id,
      keyPair: keyPairs[id],
    });
    return {
      memberId: id,
      keyPair: keyPairs[id],
      reader:
        byzantine === id
          ? new ConflictInjectingReader(
              reader,
              scope.slice(0, variables.conflicts),
            )
          : reader,
    };
  });

  const adversaryModel = variables.committeeSize >= 3 ? "byzantine" : "crash";
  const maxFaults =
    adversaryModel === "byzantine"
      ? Math.floor((variables.committeeSize - 1) / 3)
      : 0;
  const config: AresConfig = {
    migrationId: `ares-eval-${variables.direction}`,
    sourceLedgerId: sourceDescriptor.ledgerId,
    targetLedgerId: targetDescriptor.ledgerId,
    committee: memberIds,
    scope,
    cutoffHeight: await heightOf(adapters.source),
    confirmationBufferDepth: 0,
    endorsementQuorumSize: variables.quorumSize,
    adversaryModel,
    maxFaults,
    // agg = final state only; hist is a typed dead end in the core.
    fidelityLevel: "agg",
    // Identity mapping: source users equal target users; the oracle
    // operator identity maps too (its ORACLE_ROLE re-grant at redeploy goes
    // to the identity-mapped target operator; roles are configuration, so
    // they are re-established, never migrated).
    identityMap: {
      "ares-eval-user": "ares-eval-user",
      [ORACLE_OPERATOR_IDENTITY]: ORACLE_OPERATOR_IDENTITY,
    },
    escrowCodeDigest: ARES_ESCROW_CODE_DIGEST,
    migrationDetail,
  };

  // ---- Stretch knobs ------------------------------------------------------
  const roundsPolicy: QuorumRoundPolicy | undefined =
    variables.abortAt === undefined
      ? undefined
      : variables.abortAt === "agree"
        ? {
            configEndorsers: memberIds.slice(
              0,
              Math.max(variables.quorumSize - 1, 0),
            ),
          }
        : {
            cStarEndorsers: memberIds.slice(
              0,
              Math.max(variables.quorumSize - 1, 0),
            ),
          };

  return {
    variables,
    config,
    members,
    keyPairs,
    pubKeyring,
    source: adapters.source,
    target: adapters.target,
    sourceDescriptor,
    targetDescriptor,
    expectedFinalState,
    sourceSeedTxCount,
    roundsPolicy,
    conflictKeys:
      variables.conflicts > 0 ? scope.slice(0, variables.conflicts) : [],
    oracle,
  };
}

// ---- Kind-specific facade helpers (fabric PascalCase / besu camelCase) ----

async function writeKv(
  adapters: LedgerAdapterSet,
  namespace: string,
  rawKey: string,
  value: string,
  descriptor: LedgerDescriptor,
): Promise<void> {
  const deployment = descriptor.contracts.kv.find(
    (kv) => kv.name === namespace,
  );
  if (deployment === undefined) {
    throw new Error(`writeKv: no KV deployment for namespace ${namespace}`);
  }
  if (adapters.facade.kind === "fabric") {
    await adapters.facade.fabric.transact({
      channelName: deployment.channelName ?? "mychannel",
      contractName: deployment.contractId,
      invocationType: "SEND",
      methodName: "Put",
      params: [rawKey, value],
    });
  } else {
    await adapters.facade.besu.invokeContract({
      contractName: deployment.contractId,
      contractAddress: deployment.address ?? "",
      invocationType: "SEND",
      methodName: "put",
      params: [rawKey, value],
    });
  }
}

async function heightOf(adapters: LedgerAdapterSet): Promise<number> {
  return adapters.facade.kind === "fabric"
    ? adapters.facade.fabric.getLedgerHeight()
    : (await adapters.facade.besu.getBlock("latest"))?.number ?? 0;
}

function txCountOf(adapters: LedgerAdapterSet): number {
  const facade = adapters.facade;
  if (
    facade.kind === "fabric" &&
    facade.fabric instanceof SimulatedFabricLedger
  ) {
    return facade.fabric.simulatedCore.txCount;
  }
  if (facade.kind === "besu" && facade.besu instanceof SimulatedBesuLedger) {
    return facade.besu.simulatedCore.txCount;
  }
  return 0;
}
