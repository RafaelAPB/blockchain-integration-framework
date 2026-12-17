/*
 * Shared scenario wiring for the Ares evaluation harness and demos: builds
 * both ledger descriptors, resolves their (by default simulated) adapters,
 * seeds the source, and assembles the committee, configuration, and readers
 * the protocol core needs.
 *
 * Two assets (ASSET):
 *  - "oracle" (the default): the source is a deployed SATP oracle
 *    (use-case re-scope, 2026-11-17: content-addressed records + nonce
 *    scalar in `satp-oracle` namespaces, see oracle-scenario.ts), read by
 *    the ledger's own adapters, which name the keys by namespace;
 *  - "token": the source holds ERC-20 tokens that implement
 *    IMigrationCapable (token-scenario.ts), on the Besu side. Each token
 *    takes a snapshot, and the members read against it through the reader
 *    and the anchor of capability.ts.
 *
 * Building a scenario is asynchronous: the seeding goes through the ledger
 * facades, which answer with promises.
 *
 * The same two assets are seeded on an EVM node by eval-node-scenario.ts,
 * with signed transactions in place of the writes to a simulation. What the
 * two builders share is here, as pure functions: the checks of the
 * variables, the committee, the adversary, the quorum policy of the ABORT_AT
 * knob, and the grids of the records and of the holders, so that the same
 * variables seed the same source on every ledger.
 *
 * The committee stays in-process (documented deviation from the paper's
 * multi-process consortium): every member runs inside one process and
 * quorum "collection" is the in-process assembly of endorsement offers.
 */

import {
  AresConfig,
  endorsementQuorumOf,
  MigrationGranularity,
} from "../../../../main/typescript/protocol/ares-cfg";
import { randomUUID } from "node:crypto";
import { keccak256Hex } from "../../../../main/typescript/cryptography/canonical";
import {
  bindTargetKey,
  controllerAddress,
  migrationInvitation,
} from "../../../../main/typescript/evidence/judge-bindings";
import {
  planGeneratorCodeDigest,
  simulatedRuntimeCodeDigest,
} from "../../../../main/typescript/protocol/code-digests";
import {
  MemberKeyPair,
  PublicKeyring,
  generateMemberKeyPair,
} from "../../../../main/typescript/cryptography/crypto";
import {
  ILedgerReader,
  SignedView,
} from "../../../../main/typescript/views/ledger-reader";
import {
  QuorumRoundPolicy,
  MemberRuntime,
} from "../../../../main/typescript/protocol/run";
import type { JsonRpcTransport } from "../../../../main/typescript/ledgers/evm/json-rpc-client";
import {
  ORACLE_NONCE_KEY,
  ORACLE_OPERATOR_IDENTITY,
  OracleScenarioMetadata,
  oracleNamespaceNames,
  oracleNonceValue,
  oracleObservation,
  oracleRecordId,
} from "../../../../main/typescript/ledgers/oracle-scenario";
import {
  DEFAULT_TOKEN_HOLDERS,
  TOKEN_ISSUER,
  TokenScenarioMetadata,
  TokenScenarioToken,
  tokenHolderAddress,
  tokenHolderBalance,
  tokenKeyNamerOf,
  tokenNamespaceNames,
} from "../../../../main/typescript/ledgers/token-scenario";
import {
  CapabilityAnchor,
  CapabilityReader,
  CapabilitySource,
} from "../../../../main/typescript/ledgers/capability";
import { namespacedKey } from "../../../../main/typescript/ledgers/simulated/simulated-kv-core";
import {
  LedgerDescriptor,
  LedgerAdapterSet,
  capabilitySourceOf,
  resolveLedgerAdapters,
} from "../../../../main/typescript/ledgers/adapter-registry";
import { SimulatedBesuLedger } from "../../../../main/typescript/ledgers/besu/simulated-besu-ledger";
import { SimulatedFabricLedger } from "../../../../main/typescript/ledgers/fabric/simulated-fabric-ledger";

/** The two migration directions of the evaluation. */
export type EvalDirection = "besu-to-fabric" | "fabric-to-besu";

/** What the source of a scenario holds. */
export type EvalAsset = "oracle" | "token";

/** Env-parameterized variables of one evaluation cell. */
export interface EvalScenarioVariables {
  readonly direction: EvalDirection;
  /**
   * ASSET: what the source holds. "oracle" (the default): the namespaces of
   * the SATP oracle, seeded with KEYS records. "token": CONTRACTS tokens
   * that implement IMigrationCapable, each with HOLDERS holders; on the
   * Besu side only, as the source of the besu-to-fabric direction.
   */
  readonly asset?: EvalAsset;
  /** KEYS: number of oracle records migrated (one setData each). */
  readonly keys: number;
  /**
   * CONTRACTS: instances deployed on the source: oracle namespaces, or
   * tokens when the asset is the token.
   */
  readonly contracts: number;
  /** HOLDERS: holders per token, when the asset is the token (10 when omitted). */
  readonly holdersPerContract?: number;
  /** N: committee size (1 for smoke, 3 for the paper's worked example). */
  readonly committeeSize: number;
  /** QUORUM: endorsement quorum size Q_e. */
  readonly quorumSize: number;
  /**
   * CONFLICTS (stretch, off by default): number of scope keys whose value
   * one Byzantine reader mutates; the fabricated view is expected to be
   * rejected at acceptance (I3), not resolved as a decision.
   */
  readonly conflicts: number;
  /**
   * ABORT_AT (stretch, off by default): starve a quorum round to measure
   * time-to-abort and the evidence an abort produces.
   */
  readonly abortAt: "agree" | "consolidation" | undefined;
  /**
   * GRANULARITY: what the target holds for each migrated entry. The escrow
   * on the target is deployed for it, and the configuration names it. The
   * latest value of each key when omitted.
   */
  readonly migrationGranularity?: MigrationGranularity;
  /** Maximum leaves per staging batch (`batchSize`). */
  readonly batchSize?: number;
  /** @deprecated Alias for `batchSize`. */
  readonly stageBatchSize?: number;
  /** Number of parallel staging callers (`>= 1`). */
  readonly stagingCallers?: number;
  /** When true, callers submit all batches without coordination (B7 duplicate-caller check). */
  readonly duplicateStagingCallers?: boolean;
  /** Default true; set false to disable automatic aligned-half splitting. */
  readonly allowBatchHalving?: boolean;
  /** Optional extra view check mode (`"equal"` or `"none"`). */
  readonly viewCheck?: "equal" | "none";
  /** Member execution mode (`"in-process"` default or `"multiprocess"`). */
  readonly memberExecutionMode?: "in-process" | "multiprocess";
  /** One-way IPC message delay (ms) in `"multiprocess"` mode. */
  readonly messageDelayMs?: number;
  /** Optional target global timeout height offset above deployment height. */
  readonly globalTimeoutHeight?: number;
}

/** What the builder of a scenario takes beside the variables of the cell. */
export interface EvalScenarioOptions {
  /** Simulate the invitations that returned a target key before deployment.
   * Omit for all. Fewer than Q returns produce an Agreement abort. */
  readonly bindingMembers?: readonly string[];
  /**
   * Predicted config endorsers (fault scenario metadata). The deployment
   * cannot depend on the result of a round not yet held: its controllers
   * come from returned binding signatures, not config endorsements.
   */
  readonly agreementMembers?: readonly string[];
}

export interface BuiltEvalScenario {
  readonly variables: EvalScenarioVariables;
  /**
   * The config endorsers the scenario expects, in committee order.
   */
  readonly agreementMembers: readonly string[];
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
  /** The asset the source holds. */
  readonly asset: EvalAsset;
  /** SATP-oracle metadata of the seeded use case (records + nonces); empty counts when the asset is the token. */
  readonly oracle: OracleScenarioMetadata;
  /** Token metadata of the seeded source; null when the asset is the oracle. */
  readonly token: TokenScenarioMetadata | null;
  /**
   * How the requests that a reported number passes through reach the node
   * of a scenario, those of its escrow (eval-node-scenario.ts); left out
   * by a scenario on the simulated facades. Whatever is timed beside the
   * runs of a scenario reaches its node the same way, as it waits for its
   * receipts the same way.
   */
  readonly measuredTransport?: JsonRpcTransport;
  /**
   * The final state of the escrow as a reader outside a run reads it, for
   * what the harness reads once a run is over (finalStateAfterTheRun in
   * eval-node-scenario.ts); left out where the port is read as it is.
   */
  readonly settledFinalState?: () => Promise<ReadonlyMap<
    string,
    string
  > | null>;
  /**
   * Releases what the scenario holds outside the process, for example the
   * local node a factory started for it. A simulated scenario holds nothing
   * and leaves it out; the driver calls it once the scenario is no longer
   * used, whether its run ended well or not.
   */
  readonly dispose?: () => Promise<void>;
}

/** Pin of the local simulated escrow implementation (not an EVM bytecode hash). */
export const ARES_ESCROW_CODE_DIGEST = simulatedRuntimeCodeDigest();

/**
 * Deterministic value for a seeded key: 64-char hex, data-independent.
 * Legacy generic plain-KV seed helper; the oracle scenario seeds realistic
 * observation payloads instead (oracle-scenario.ts) - kept for backward
 * compatibility of the package's exported surface.
 */
export function seededValue(namespaced: string): string {
  return keccak256Hex({ kind: "ares-eval-seed", key: namespaced });
}

/** The ids of the members of a committee of `size` members: M1, M2, ... */
export function evalMemberIdsOf(size: number): string[] {
  return Array.from({ length: size }, (_, i) => `M${i + 1}`);
}

/** Ordered subset of invitees whose binding was returned to the leader. */
export function returnedBindingMembers(
  committee: readonly string[],
  returned?: readonly string[],
): readonly string[] {
  if (!returned) return committee;
  const ids = new Set(returned);
  if (
    ids.size !== returned.length ||
    returned.some((id) => !committee.includes(id))
  ) {
    throw new Error("Binding participants must be distinct invited members");
  }
  return committee.filter((id) => ids.has(id));
}

/**
 * The expected agreement record of a fault scenario (`named`), in the
 * order of the committee, or the whole committee when none is named. A
 * record is refused that names a member outside the committee, a member
 * twice, or fewer members than the quorum: no escrow commits on it.
 */
export function agreementMembersOf(
  variables: Pick<EvalScenarioVariables, "committeeSize" | "quorumSize">,
  named: readonly string[] | undefined,
  builder: string,
): readonly string[] {
  const committee = evalMemberIdsOf(variables.committeeSize);
  const record = new Set(named ?? committee);
  const wellFormed =
    record.size === (named ?? committee).length &&
    [...record].every((memberId) => committee.includes(memberId));
  const members = committee.filter((memberId) => record.has(memberId));
  if (!wellFormed || members.length < variables.quorumSize) {
    throw new Error(
      `${builder}: the members of the agreement record must be distinct members of the committee, at least as many as the quorum (QUORUM = ${variables.quorumSize}); got [${(named ?? []).join(", ")}]`,
    );
  }
  return members;
}

/**
 * Checks the variables of a scenario before anything is built for it, under
 * the name of the builder: the oracle keeps at least one record (KEYS), a
 * token at least one holder (HOLDERS), the source at least one contract
 * (CONTRACTS), the committee at least one member (N), and the endorsement
 * quorum required for that committee (QUORUM). Which ledger a token may be the
 * source of is left to the builder: the pair of ledgers decides it.
 */
export function checkEvalVariables(
  variables: EvalScenarioVariables,
  builder: string,
): void {
  const asset = variables.asset ?? "oracle";
  const holdersPerContract =
    variables.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS;
  if (asset === "oracle" && variables.keys < 1) {
    throw new Error(`${builder}: KEYS must be >= 1`);
  }
  if (asset === "token" && holdersPerContract < 1) {
    throw new Error(`${builder}: HOLDERS must be >= 1`);
  }
  if (variables.contracts < 1) {
    throw new Error(`${builder}: CONTRACTS must be >= 1`);
  }
  if (
    !Number.isInteger(variables.committeeSize) ||
    variables.committeeSize < 1
  ) {
    throw new Error(`${builder}: N must be >= 1`);
  }
  const quorum = endorsementQuorumOf(variables.committeeSize);
  if (variables.quorumSize !== quorum) {
    throw new Error(
      `${builder}: QUORUM must equal ${quorum} for N = ${variables.committeeSize}`,
    );
  }
}

/**
 * The quorum policy of the ABORT_AT stretch knob: it starves the round the
 * knob names of one endorsement, so that the run aborts there for want of a
 * quorum. Undefined when the knob is off, and the rounds take every member.
 */
export function evalRoundsPolicyOf(
  variables: EvalScenarioVariables,
): QuorumRoundPolicy | undefined {
  const memberIds = evalMemberIdsOf(variables.committeeSize);
  const short = memberIds.slice(0, Math.max(variables.quorumSize - 1, 0));
  return variables.abortAt === undefined
    ? undefined
    : variables.abortAt === "agree"
      ? { configEndorsers: short }
      : { cStarEndorsers: short };
}

/**
 * The holders of a token of a scenario and their balances, by index: the
 * ones token-scenario.ts derives from the name of the token and from the
 * index, so that the same CONTRACTS and HOLDERS seed the same source on
 * every ledger.
 */
export function tokenHoldersOf(
  namespace: string,
  holdersPerContract: number,
): TokenScenarioToken["holders"] {
  return Array.from({ length: holdersPerContract }, (_, index) => ({
    address: tokenHolderAddress(namespace, index),
    balance: tokenHolderBalance(namespace, index),
  }));
}

/**
 * Writes the tokens of a scenario into its scope and into the state the
 * target is expected to hold: the key of the balance of every holder (the
 * address alone when one token is the whole source, qualified by its token
 * otherwise) and the balance as decimal text. Returns the number of the
 * balances: the entries of the scope.
 */
export function recordTokenScope(
  tokens: readonly TokenScenarioToken[],
  scope: string[],
  expectedFinalState: Record<string, string>,
): number {
  const keyOf = tokenKeyNamerOf(tokens);
  for (const token of tokens) {
    for (const holder of token.holders) {
      const key = keyOf(token.namespace, holder.address);
      scope.push(key);
      expectedFinalState[key] = holder.balance.toString();
    }
  }
  scope.sort();
  return tokens.reduce((sum, token) => sum + token.holders.length, 0);
}

/**
 * The oracle of a scenario before anything is written: KEYS observations
 * spread over the CONTRACTS namespaces, round robin, every record
 * content-addressed by its keccak256(abi.encodePacked(data)) id, and the
 * reserved nonce scalar of every namespace, which the contract increments
 * once per record written to it. Fills the scope and the state the target is
 * expected to hold, and returns the names of the namespaces with the keys of
 * the records and those of the nonces.
 */
export function oracleGridOf(
  keys: number,
  contracts: number,
  scope: string[],
  expectedFinalState: Record<string, string>,
): {
  readonly names: readonly string[];
  readonly recordKeys: readonly string[];
  readonly nonceKeys: readonly string[];
} {
  const names = oracleNamespaceNames(contracts);
  const recordsPerNamespace: Record<string, number> = {};
  for (let i = 0; i < keys; i += 1) {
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
  return { names, recordKeys, nonceKeys };
}

/**
 * Deterministic 20-byte pseudo-address for a simulated Besu deployment, so
 * that descriptor, facade routing, and adapters all agree on the same address.
 */
function besuAddressOf(seed: string): string {
  return `0x${keccak256Hex({ kind: "simulated-besu-address", seed }).slice(0, 40)}`;
}

/**
 * Builds one ledger descriptor for the given kind, with `kvCount` KV
 * namespaces and `tokenCount` tokens (the Besu side only).
 */
function descriptorFor(
  kind: "besu" | "fabric",
  ledgerId: string,
  kvCount: number,
  tokenCount = 0,
): LedgerDescriptor {
  const escrowId = kind === "besu" ? "AresEscrow" : "ares-escrow";
  const kvContractId = (name: string) =>
    kind === "besu" ? `AresKVStore-${name}` : `ares-kv-${name}`;
  const tokenContractId = (name: string) => `AresMigrationToken-${name}`;
  const tokens =
    kind === "besu" && tokenCount > 0
      ? tokenNamespaceNames(tokenCount).map((name) => ({
          name,
          contractId: tokenContractId(name),
          address: besuAddressOf(`${ledgerId}:${tokenContractId(name)}`),
          issuer: TOKEN_ISSUER,
        }))
      : undefined;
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
      tokens,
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
 * fabricated view must be REJECTED at acceptance (I3) and the
 * reader blamed by the judge - which is what the knob measures. Per-key
 * conflict DECISIONS would need a dual-visibility source (follow-up).
 */
export class ConflictInjectingReader implements ILedgerReader {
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

  public async extractView(
    cfg: AresConfig,
    deadline?: number,
  ): Promise<SignedView> {
    const honest = await this.base.extractView(cfg, deadline);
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
 *
 * The target reserves the instance for `bindingMembers`. The leader deploys
 * it in Agreement, before collecting config endorsements.
 */
export async function buildEvalScenario(
  variables: EvalScenarioVariables,
  options: EvalScenarioOptions = {},
): Promise<BuiltEvalScenario> {
  const asset: EvalAsset = variables.asset ?? "oracle";
  const holdersPerContract =
    variables.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS;
  if (asset === "token" && variables.direction !== "besu-to-fabric") {
    throw new Error(
      "buildEvalScenario: ASSET=token is the source of the besu-to-fabric direction; the Fabric side deploys no token",
    );
  }
  checkEvalVariables(variables, "buildEvalScenario");

  const sourceKind =
    variables.direction === "besu-to-fabric" ? "besu" : "fabric";
  const targetKind =
    variables.direction === "besu-to-fabric" ? "fabric" : "besu";
  const sourceDescriptor = descriptorFor(
    sourceKind,
    `sim-${sourceKind}-source`,
    asset === "oracle" ? variables.contracts : 0,
    asset === "token" ? variables.contracts : 0,
  );
  const targetDescriptor = descriptorFor(
    targetKind,
    `sim-${targetKind}-target`,
    // The target needs its escrow deployment; one spare KV namespace keeps
    // the simulated chain's height model uniform (never migrated into).
    1,
  );

  // Reserve the instance. Its controllers are fixed before the first
  // endorsement, independent of which invited members end up signing.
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
      : agreementMembersOf(
          variables,
          options.agreementMembers,
          "buildEvalScenario",
        );
  const route = targetDescriptor.contracts.escrow;
  const instance = {
    migrationId: `ares-eval-${randomUUID()}`,
    sourceLedgerId: sourceDescriptor.ledgerId,
    targetLedgerId: targetDescriptor.ledgerId,
    migratorAddress:
      route.address ?? `${route.channelName}/${route.contractId}`,
  };
  const controllerKeys = Object.fromEntries(
    participants.map((id) => [
      id,
      controllerAddress(generateMemberKeyPair(id).publicKey),
    ]),
  );
  const adapters = resolveLedgerAdapters({
    source: sourceDescriptor,
    target: targetDescriptor,
    escrow: {
      deferDeployment: true,
      controllerKeys,
      committee: participants,
      quorum: variables.quorumSize,
      migrationGranularity,
      ...(variables.globalTimeoutHeight === undefined
        ? {}
        : { globalTimeoutHeight: variables.globalTimeoutHeight }),
    },
  });

  // ---- Seed the source ------------------------------------------------------
  const scope: string[] = [];
  const expectedFinalState: Record<string, string> = {};
  // The adapters of the source: the ledger's own; over the snapshots of the
  // tokens when the asset is the token.
  let source = adapters.source;
  let oracle: OracleScenarioMetadata = {
    records: 0,
    recordKeys: [],
    nonceKeys: [],
  };
  let token: TokenScenarioMetadata | null = null;
  if (asset === "token") {
    token = await seedTokens(
      adapters.source,
      sourceDescriptor,
      variables.contracts,
      holdersPerContract,
      scope,
      expectedFinalState,
    );
    source = overTheSnapshotsOf(adapters.source, token);
  } else {
    oracle = await seedOracle(
      adapters.source,
      sourceDescriptor,
      variables.keys,
      variables.contracts,
      scope,
      expectedFinalState,
    );
  }
  const sourceSeedTxCount = txCountOf(adapters.source);

  // ---- Committee, configuration, readers --------------------------------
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
    const reader = source.createReader({
      readerId: id,
      keyPair: keyPairs[id],
    });
    return {
      memberId: id,
      expectedRuntimeCodeDigest: ARES_ESCROW_CODE_DIGEST,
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

  const proposal = {
    ...instance,
    planGeneratorDigest: planGeneratorCodeDigest(),
    committee: memberIds,
    scope,
    cutoffHeight: await heightOf(source),
    confirmationBufferDepth: 0,
    endorsementQuorumSize: variables.quorumSize,
    // Identity mapping: source users equal target users. The oracle operator
    // identity maps too (its ORACLE_ROLE re-grant at redeploy goes to the
    // identity-mapped target operator; roles are configuration, so they are
    // re-established, never migrated). The holders of the tokens keep their
    // addresses.
    identityMap: {
      "ares-eval-user": "ares-eval-user",
      ...(asset === "oracle" && {
        [ORACLE_OPERATOR_IDENTITY]: ORACLE_OPERATOR_IDENTITY,
      }),
    },
    escrowCodeDigest: ARES_ESCROW_CODE_DIGEST,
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
      bindTargetKey(invitation, keyPairs[id], controllerKeys[id]),
    ),
  };

  // ---- Stretch knobs ------------------------------------------------------
  const roundsPolicy: QuorumRoundPolicy | undefined =
    evalRoundsPolicyOf(variables);

  return {
    variables,
    agreementMembers,
    config,
    members: members.map((member) => ({
      ...member,
      expectedInstance: { ...invitation },
    })),
    keyPairs,
    pubKeyring,
    source,
    target: adapters.target,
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
  };
}

/**
 * Seeds the source as a deployed SATP oracle (real tx accounting) and fills
 * the scope and the state the target is expected to hold. Returns the
 * metadata of the use case.
 */
async function seedOracle(
  source: LedgerAdapterSet,
  descriptor: LedgerDescriptor,
  keys: number,
  contracts: number,
  scope: string[],
  expectedFinalState: Record<string, string>,
): Promise<OracleScenarioMetadata> {
  // KEYS oracle observations (one setData each), spread across the deployed
  // oracle namespaces; every record is content-addressed by its
  // keccak256(abi.encodePacked(data)) id, and every namespace carries its
  // reserved nonce scalar (the contract increments it once per setData).
  const grid = oracleGridOf(keys, contracts, scope, expectedFinalState);
  // One seeding transaction per key (per-namespace batching would understate
  // the baseline); values are written through the facade's Put surface.
  for (const namespaced of scope) {
    const separator = namespaced.indexOf("/");
    const namespace = namespaced.slice(0, separator);
    const rawKey = namespaced.slice(separator + 1);
    await writeKv(
      source,
      namespace,
      rawKey,
      expectedFinalState[namespaced],
      descriptor,
    );
  }
  return {
    records: keys,
    recordKeys: grid.recordKeys,
    nonceKeys: grid.nonceKeys,
  };
}

/**
 * Seeds the tokens of the source (ASSET=token) and fills the scope and the
 * state the target is expected to hold: one mint per holder, in the issuer's
 * name (one transaction per entry, like the oracle's one setData per
 * record), then the snapshot of every token, which commits the namespace the
 * cut-off reads. Returns the metadata of the tokens.
 */
async function seedTokens(
  source: LedgerAdapterSet,
  descriptor: LedgerDescriptor,
  contracts: number,
  holdersPerContract: number,
  scope: string[],
  expectedFinalState: Record<string, string>,
): Promise<TokenScenarioMetadata> {
  const facade = source.facade;
  if (facade.kind !== "besu" || !(facade.besu instanceof SimulatedBesuLedger)) {
    throw new Error(
      "buildEvalScenario: ASSET=token seeds a simulated Besu ledger; a facade that fronts a real ledger is seeded through its connector",
    );
  }
  const ledger = facade.besu;
  /** Sends one transaction of a token, in the issuer's name; a refusal fails the seeding. */
  const send = async (
    token: TokenScenarioToken,
    methodName: string,
    params: readonly string[],
  ): Promise<void> => {
    const response = await ledger.invokeContract({
      contractName: token.contractId,
      contractAddress: token.address,
      invocationType: "SEND",
      methodName,
      params,
      signer: TOKEN_ISSUER,
    });
    if (!response.success) {
      throw new Error(
        `buildEvalScenario: ${methodName} on the token ${token.namespace} was refused`,
      );
    }
  };
  const tokens: TokenScenarioToken[] = tokenNamespaceNames(contracts).map(
    (namespace) => {
      const deployment = descriptor.contracts.tokens?.find(
        (entry) => entry.name === namespace,
      );
      if (deployment === undefined || deployment.address === undefined) {
        throw new Error(
          `buildEvalScenario: no token deployment for the namespace ${namespace}`,
        );
      }
      return {
        namespace,
        contractId: deployment.contractId,
        address: deployment.address,
        holders: tokenHoldersOf(namespace, holdersPerContract),
      };
    },
  );
  const entries = recordTokenScope(tokens, scope, expectedFinalState);
  for (const token of tokens) {
    for (const holder of token.holders) {
      await send(token, "mint", [holder.address, holder.balance.toString()]);
    }
  }
  // The snapshot of every token: the commitment the members read against.
  for (const token of tokens) {
    await send(token, "snapshot", []);
  }
  return { holdersPerContract, tokens, entries };
}

/**
 * The adapters of a token source: those of the ledger, with the reader and
 * the anchor standing on the snapshots of the tokens (capability.ts) in
 * place of the ones that read the namespaces.
 */
function overTheSnapshotsOf(
  source: LedgerAdapterSet,
  token: TokenScenarioMetadata,
): LedgerAdapterSet {
  // One token is the whole source: its keys are the keys of the scope;
  // several qualify theirs by the name of the token.
  const spec = capabilitySourceOf({
    namespaces: [],
    tokens: token.tokens.map((entry) => ({
      domain: entry.namespace,
      contract: source.capability(entry.namespace, TOKEN_ISSUER),
    })),
  });
  const readerSource: CapabilitySource =
    "contract" in spec
      ? { contract: spec.contract }
      : { contracts: spec.contracts };
  return {
    ...source,
    anchor: new CapabilityAnchor(spec),
    createReader: (options) =>
      new CapabilityReader({
        readerId: options.readerId,
        keyPair: options.keyPair,
        ...readerSource,
      }),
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
  const facade = adapters.facade;
  if (facade.kind === "fabric") {
    await facade.fabric.transact({
      channelName: deployment.channelName ?? "mychannel",
      contractName: deployment.contractId,
      invocationType: "SEND",
      methodName: "Put",
      params: [rawKey, value],
    });
    return;
  }
  if (facade.kind === "besu") {
    await facade.besu.invokeContract({
      contractName: deployment.contractId,
      contractAddress: deployment.address ?? "",
      invocationType: "SEND",
      methodName: "put",
      params: [rawKey, value],
    });
    return;
  }
  // The namespaces of a ledger on a node are written with signed
  // transactions (eval-node-scenario.ts), never through a facade.
  throw new Error(
    `writeKv: ${descriptor.ledgerId} is a ledger on a node, with no facade to write through`,
  );
}

/** The height of a ledger: the latest block of its facade, or of the node it is on. */
async function heightOf(adapters: LedgerAdapterSet): Promise<number> {
  const facade = adapters.facade;
  return facade.kind === "fabric"
    ? facade.fabric.getLedgerHeight()
    : facade.kind === "besu"
      ? (await facade.besu.getBlock("latest"))?.number ?? 0
      : Number(await facade.blockNumber());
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
