/*
 * SATP oracle scenario layer (use-case re-scope, 2026-11-17): the artifact
 * Ares migrates is the SATP oracle contract
 * (packages/cactus-plugin-satp-hermes/src/test/solidity/contracts/
 * OracleTestContract.sol), not a generic plain-KV store. The KV plumbing
 * underneath (adapter registry, simulated facades, AresKVStore / ares-kv
 * chaincode, escrow discipline) is unchanged - it is the mechanism.
 *
 * Ground truth of the real contract, mirrored here:
 *   - mapping(bytes32 => DataRecord) with DataRecord { bytes32 id; string
 *     data; } where id = keccak256(abi.encodePacked(data)) - the migratable
 *     state is exactly this content-addressed records mapping plus the
 *     uint256 nonce scalar (incremented once per setData);
 *   - AccessControl: DEFAULT_ADMIN_ROLE and ORACLE_ROLE are granted to the
 *     deployer in the constructor. Role assignments are NOT migrated: they
 *     are re-established at redeploy (the cross-authentication / identity-map
 *     step), modeled by {@link reestablishOracleRoles}.
 *
 * The oracle keeps serving reads after migration: post-migration liveness
 * checks ({@link checkOracleLiveness}) sample record ids on the target and
 * require the exact source payload back, plus a matching nonce.
 */

import { readFileSync } from "node:fs";

import { keccak256 } from "js-sha3";

import { keccak256Hex } from "../cryptography/canonical";
import type { ITargetLedger } from "../migration/target-ledger";

/**
 * Reserved scalar key carrying the oracle's `uint256 nonce` so it migrates
 * with the records (one per seeded oracle deployment namespace).
 */
export const ORACLE_NONCE_KEY = "__oracle_nonce";

/** Namespace of the (first) seeded SATP oracle deployment. */
export const ORACLE_NAMESPACE = "satp-oracle";

/** The oracle's writer role, re-granted at redeploy (not migrated). */
export const ORACLE_ROLE_NAME = "ORACLE_ROLE";

/** Identity of the oracle operator (source side of the identity map). */
export const ORACLE_OPERATOR_IDENTITY = "satp-oracle-operator";

/**
 * Namespace names of the seeded oracle deployments: `satp-oracle` for the
 * first (the common single-contract case), then `satp-oracle-2`, ... when
 * CONTRACTS > 1 spreads records across several deployed oracle instances.
 */
export function oracleNamespaceNames(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    i === 0 ? ORACLE_NAMESPACE : `${ORACLE_NAMESPACE}-${i + 1}`,
  );
}

/**
 * keccak256 of the UTF-8 bytes of `data`, 0x-prefixed hex: exactly the
 * contract's `keccak256(abi.encodePacked(data))` id scheme for a string
 * (encodePacked of a string is its unpadded UTF-8 bytes). Uses the same
 * `js-sha3` keccak-256 the protocol core digests with - no new dependency.
 */
export function keccak256Utf8(data: string): string {
  return `0x${keccak256(Buffer.from(data, "utf8"))}`;
}

/** Record id of an oracle observation: keccak256(abi.encodePacked(data)). */
export function oracleRecordId(data: string): string {
  return keccak256Utf8(data);
}

/** The oracle role id: keccak256(abi.encodePacked("ORACLE_ROLE")). */
export function oracleRoleId(): string {
  return keccak256Utf8(ORACLE_ROLE_NAME);
}

// ---- Interface pinning against the satp-hermes dependency -------------------

/**
 * Module path of the compiled oracle artifact (foundry output: ABI, bytecode,
 * method identifiers) inside the `@hyperledger-cacti/cactus-plugin-satp-hermes`
 * dependency. The plugin declares that package as a devDependency and pins
 * this scenario to its oracle: the artifact is loaded at runtime via
 * require.resolve (a compile-time import would place a file from another
 * package under this package's rootDir and break the composite build). When
 * the dependency is absent at runtime the scenario still runs and reports
 * the interface as unpinned.
 */
const SATP_ORACLE_ARTIFACT_MODULE =
  "@hyperledger-cacti/cactus-plugin-satp-hermes/src/test/solidity/generated/OracleTestContract.sol/OracleTestContract.json";

function loadSatpOracleMethodIdentifiers(): Record<string, string> | undefined {
  try {
    const artifact = JSON.parse(
      readFileSync(require.resolve(SATP_ORACLE_ARTIFACT_MODULE), "utf8"),
    ) as {
      abi?: Array<{ type: string; name?: string }>;
      methodIdentifiers?: Record<string, string>;
    };
    return artifact.methodIdentifiers;
  } catch {
    return undefined;
  }
}

/**
 * Method identifiers (4-byte selectors) of the real SATP oracle artifact,
 * or undefined when the satp-hermes dependency is not resolvable at runtime.
 */
export const satpOracleMethodIdentifiers = loadSatpOracleMethodIdentifiers();

/**
 * True when the pinned satp-hermes artifact exposes exactly the interface
 * this scenario mirrors (setData/getData/getNonce and the ORACLE_ROLE
 * getter) - i.e., the scenario and the dependency's oracle contract agree.
 */
export function satpOracleInterfacePinned(): boolean {
  const ids = satpOracleMethodIdentifiers;
  if (ids === undefined) {
    return false;
  }
  return [
    "setData(string)",
    "getData(bytes32)",
    "getNonce()",
    "ORACLE_ROLE()",
  ].every((signature) => typeof ids[signature] === "string");
}

// ---- Deterministic oracle observations -----------------------------------

/** Seeded exchange-rate pairs with realistic integer-dollar bases. */
const ORACLE_OBSERVATION_PAIRS: readonly {
  readonly pair: string;
  readonly base: bigint;
}[] = [
  { pair: "BTC/USD", base: 97_500n },
  { pair: "ETH/USD", base: 3_100n },
  { pair: "XAU/USD", base: 2_650n },
  { pair: "SOL/USD", base: 210n },
];

/** Fixed base instant of the seeded observation stream (deterministic). */
const ORACLE_OBSERVATION_EPOCH_MS = Date.parse("2026-11-17T15:04:05Z");

/**
 * Deterministic oracle observation for record #`index`: an exchange-rate
 * payload like `BTC/USD:97500.12@2026-11-17T15:04:05Z` (pair cycles, price
 * jitters and timestamp advance are all pure functions of the index, so the
 * same KEYS always seeds the same source oracle).
 */
export function oracleObservation(index: number): string {
  const { pair, base } =
    ORACLE_OBSERVATION_PAIRS[index % ORACLE_OBSERVATION_PAIRS.length];
  const digest = keccak256Hex({ kind: "satp-oracle-observation", index });
  const jitter = BigInt(`0x${digest.slice(0, 8)}`) % 750n;
  const cents = BigInt(`0x${digest.slice(8, 16)}`) % 100n;
  const observedAtMs = ORACLE_OBSERVATION_EPOCH_MS + index * 60_000;
  const observedAt = new Date(observedAtMs).toISOString().replace(".000Z", "Z");
  return `${pair}:${(base + jitter).toString()}.${cents
    .toString()
    .padStart(2, "0")}@${observedAt}`;
}

/**
 * Nonce value of a seeded oracle deployment: the contract increments its
 * nonce once per setData, and every seeded record was written exactly once,
 * so nonce == number of records in the deployment.
 */
export function oracleNonceValue(recordCount: number): string {
  return String(recordCount);
}

// ---- Scenario metadata ----------------------------------------------------

/** SATP-oracle metadata attached to a built evaluation scenario. */
export interface OracleScenarioMetadata {
  /** KEYS: number of seeded oracle records (one setData each). */
  readonly records: number;
  /** Namespaced keys of the records (0x-hex keccak256 record ids). */
  readonly recordKeys: readonly string[];
  /** Namespaced keys of the reserved nonce scalars (one per namespace). */
  readonly nonceKeys: readonly string[];
}

// ---- Post-migration liveness checks ----------------------------------------

/** One sampled target-side oracle read compared against the source payload. */
export interface OracleRecordProbe {
  /** Namespaced record key probed (`<namespace>/<0x-hex id>`). */
  readonly key: string;
  /** Exact source payload expected back (getData must serve it verbatim). */
  readonly expected: string;
  /** What the target-side lookup served (undefined: no state served). */
  readonly served: string | undefined;
  readonly ok: boolean;
}

/** One target-side nonce lookup compared against the source nonce. */
export interface OracleNonceProbe {
  readonly key: string;
  readonly expected: string;
  readonly served: string | undefined;
  readonly ok: boolean;
}

/** Result of the post-migration oracle-liveness checks. */
export interface OracleLivenessReport {
  readonly sampledRecords: readonly OracleRecordProbe[];
  readonly nonceProbes: readonly OracleNonceProbe[];
  /** Every sampled record id serves the exact source payload. */
  readonly recordsServeExactPayloads: boolean;
  /** Every migrated nonce equals its source nonce. */
  readonly nonceMatchesSource: boolean;
  readonly ok: boolean;
}

export interface OracleLivenessOptions {
  /** How many record ids to sample deterministically (default 3). */
  readonly sampleSize?: number;
}

/** Deterministic, strictly increasing sample indices spread over `count`. */
export function sampleIndicesOf(count: number, sampleSize: number): number[] {
  if (count <= sampleSize) {
    return Array.from({ length: count }, (_, i) => i);
  }
  return Array.from({ length: sampleSize }, (_, i) =>
    Math.floor((i * count) / sampleSize),
  );
}

/** Minimal scenario surface required to verify post-migration oracle liveness. */
export interface IOracleLivenessScenario {
  readonly oracle: OracleScenarioMetadata;
  readonly expectedFinalState: Readonly<Record<string, string>>;
  readonly target: {
    readonly target: Pick<ITargetLedger, "finalState">;
  };
}

/**
 * Post-migration oracle liveness (alongside the burn-on-source
 * post-conditions): the oracle keeps serving reads after migration. Samples
 * a deterministic subset of the migrated record ids and requires the
 * target-side lookup to return the exact source payload for each, and every
 * migrated nonce to equal its source nonce. Lookups go through the target
 * escrow's finalGetAll surface (the wire shape getData would read through
 * after the redeploy).
 */
export async function checkOracleLiveness(
  scenario: IOracleLivenessScenario,
  options: OracleLivenessOptions = {},
): Promise<OracleLivenessReport> {
  const sampleSize = Math.max(1, options.sampleSize ?? 3);
  const finalState = await scenario.target.target.finalState();
  const servedAt = (key: string): string | undefined =>
    finalState === null ? undefined : finalState.get(key);

  const indices = sampleIndicesOf(
    scenario.oracle.recordKeys.length,
    sampleSize,
  );
  const sampledRecords: OracleRecordProbe[] = indices.map((index) => {
    const key = scenario.oracle.recordKeys[index];
    const expected = scenario.expectedFinalState[key];
    const served = servedAt(key);
    return { key, expected, served, ok: served === expected };
  });
  const nonceProbes: OracleNonceProbe[] = scenario.oracle.nonceKeys.map(
    (key) => {
      const expected = scenario.expectedFinalState[key];
      const served = servedAt(key);
      return { key, expected, served, ok: served === expected };
    },
  );
  const recordsServeExactPayloads =
    sampledRecords.length > 0 && sampledRecords.every((probe) => probe.ok);
  const nonceMatchesSource =
    nonceProbes.length > 0 && nonceProbes.every((probe) => probe.ok);
  return {
    sampledRecords,
    nonceProbes,
    recordsServeExactPayloads,
    nonceMatchesSource,
    ok: recordsServeExactPayloads && nonceMatchesSource,
  };
}

// ---- Role re-establishment at redeploy -------------------------------------

/** One (simulated) ORACLE_ROLE grant on a redeployed oracle. */
export interface OracleRoleRegrant {
  /** Oracle deployment namespace the grant targets. */
  readonly namespace: string;
  /** keccak256("ORACLE_ROLE") - the role id the contract checks. */
  readonly roleId: string;
  /** Source-side operator identity. */
  readonly sourceOperator: string;
  /** Identity-mapped target-side operator receiving the grant. */
  readonly targetOperator: string;
  /**
   * Marker for the grant transaction. TODO-MVP: simulated - a real run
   * invokes `grantRole(ORACLE_ROLE, operator)` on the redeployed
   * OracleTestContract through the target connector and records that tx.
   */
  readonly grantTxId: string;
  readonly simulated: true;
}

/** Minimal scenario surface required to model post-migration role grants. */
export interface IOracleRoleScenario {
  readonly config: {
    readonly identityMap: Readonly<Record<string, string>>;
  };
  readonly sourceDescriptor: {
    readonly contracts: {
      readonly kv: ReadonlyArray<{ readonly name: string }>;
    };
  };
}

/**
 * Re-establishes the oracle's AccessControl roles after the migration
 * commit: role assignments are configuration, not migrated state, so the
 * redeployed oracle starts with the deployer holding DEFAULT_ADMIN_ROLE and
 * ORACLE_ROLE, and the identity-mapped operator is then granted ORACLE_ROLE
 * (the cross-authentication step of the use case).
 *
 * Simulated in-process: records the role grants in the transcript/state;
 * a live deployment sends `grantRole` transactions through the target facade.
 */
export function reestablishOracleRoles(
  scenario: IOracleRoleScenario,
): readonly OracleRoleRegrant[] {
  const sourceOperator = ORACLE_OPERATOR_IDENTITY;
  const targetOperator =
    scenario.config.identityMap[sourceOperator] ?? sourceOperator;
  const roleId = oracleRoleId();
  return scenario.sourceDescriptor.contracts.kv.map((deployment) => ({
    namespace: deployment.name,
    roleId,
    sourceOperator,
    targetOperator,
    grantTxId: `sim-grantRole-${deployment.name}-${targetOperator}`,
    simulated: true as const,
  }));
}
