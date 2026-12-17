/*
 * Token scenario layer: the source of the migration holds ERC-20 tokens that
 * implement IMigrationCapable (AresMigrationToken), in place of the
 * namespaces of the SATP oracle (oracle-scenario.ts). The plumbing
 * underneath (adapter registry, simulated Besu ledger, escrow discipline) is
 * unchanged: the token enters a migration through the two steps its
 * interface facilitates, the snapshot the members read against and the
 * decommission that closes it.
 *
 * Ground truth of the contract, mirrored here:
 *   - the namespace of a token is its holders: the key is the address as
 *     lowercase 0x-prefixed text, the value the balance as decimal text;
 *   - the scope over one token carries the addresses as its keys; over
 *     several tokens every key is qualified by the name of its token, since
 *     an address may hold several of them.
 *
 * Determinism: the address of a holder and its balance derive from the name
 * of the token and from the index of the holder, so that the same CONTRACTS
 * and HOLDERS always seed the same source.
 */

import { keccak256Hex } from "../cryptography/canonical";
import type { ITargetLedger } from "../migration/target-ledger";
import { sampleIndicesOf } from "./oracle-scenario";

/** Namespace of the first seeded token; the others are `ares-token-2`, ... */
export const TOKEN_NAMESPACE = "ares-token";

/**
 * The account that mints every token and signs its snapshot: the issuer the
 * constructor takes. An account of the simulation; no key exists.
 */
export const TOKEN_ISSUER = `0x${"11".repeat(20)}`;

/** Holders per token when the scenario names none. */
export const DEFAULT_TOKEN_HOLDERS = 10;

/**
 * Namespace names of the seeded tokens: `ares-token` for the first, then
 * `ares-token-2`, ... when CONTRACTS > 1 deploys several of them.
 */
export function tokenNamespaceNames(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    i === 0 ? TOKEN_NAMESPACE : `${TOKEN_NAMESPACE}-${i + 1}`,
  );
}

/** The contract id of a token on the Besu side. */
export function tokenContractId(namespace: string): string {
  return `AresMigrationToken-${namespace}`;
}

/** The address of holder `index` of a token: derived from both, as the address of an account. */
export function tokenHolderAddress(namespace: string, index: number): string {
  return `0x${keccak256Hex({ kind: "ares-token-holder", namespace, index }).slice(0, 40)}`;
}

/** The balance minted to holder `index`: derived from the token and the index; at least one unit, below 10^18. */
export function tokenHolderBalance(namespace: string, index: number): bigint {
  return (
    BigInt(
      `0x${keccak256Hex({ kind: "ares-token-balance", namespace, index }).slice(0, 14)}`,
    ) + 1n
  );
}

/** The key of a holder's balance in the scope: the address alone when the token is the whole source, qualified by its token otherwise. */
export function tokenScopeKey(
  namespace: string | null,
  address: string,
): string {
  return namespace === null ? address : `${namespace}/${address}`;
}

/** How the scope names the balances of the tokens of a scenario. */
export type TokenKeyNamer = (namespace: string, address: string) => string;

/**
 * The names of the keys of the scope for the tokens of a scenario: the
 * address alone when one token is the whole source, the token and the
 * address when there are several.
 */
export function tokenKeyNamerOf(
  tokens: readonly TokenScenarioToken[],
): TokenKeyNamer {
  const single = tokens.length === 1;
  return (namespace, address) =>
    tokenScopeKey(single ? null : namespace, address);
}

/** One seeded token. */
export interface TokenScenarioToken {
  readonly namespace: string;
  readonly contractId: string;
  readonly address: string;
  /** Its holders with their balances, by index: the entries of its namespace. */
  readonly holders: ReadonlyArray<{
    readonly address: string;
    readonly balance: bigint;
  }>;
}

/** Token metadata attached to a built evaluation scenario (ASSET=token). */
export interface TokenScenarioMetadata {
  /** HOLDERS: holders per token. */
  readonly holdersPerContract: number;
  /** The tokens seeded, in deployment order. */
  readonly tokens: readonly TokenScenarioToken[];
  /** The number of balances the source holds: the entries of the scope. */
  readonly entries: number;
}

// ---- Post-migration checks ------------------------------------------------

/** One sampled balance read on the target, compared against the balance of the source. */
export interface TokenBalanceProbe {
  /** The key of the holder's balance in the scope. */
  readonly key: string;
  /** The balance of the source, as decimal text. */
  readonly expected: string;
  /** What the target holds (undefined: nothing served). */
  readonly served: string | undefined;
  readonly ok: boolean;
}

import type { MigratedTokenTransferMetrics } from "./evm/json-rpc-migrated-token";

/** Result of the post-migration checks of the token scenario. */
export interface TokenLivenessReport {
  readonly sampledBalances: readonly TokenBalanceProbe[];
  /** Every sampled balance on the target equals the balance of the source. */
  readonly balancesServeSource: boolean;
  /** Optional on-chain `AresMigratedToken` transfer check on EVM targets (Part G). */
  readonly onChainTransfer?: MigratedTokenTransferMetrics;
  readonly ok: boolean;
}

export interface TokenLivenessOptions {
  /** How many balances to sample deterministically (default 3). */
  readonly sampleSize?: number;
}

/** Minimal scenario surface required to verify post-migration token balances. */
export interface ITokenLivenessScenario {
  readonly token: TokenScenarioMetadata | null;
  readonly config: {
    readonly scope: readonly string[];
  };
  readonly expectedFinalState: Readonly<Record<string, string>>;
  readonly target: {
    readonly target: Pick<ITargetLedger, "finalState"> &
      Partial<Pick<ITargetLedger, "finalGet" | "isCommitted">>;
  };
  readonly settledFinalState?: () => Promise<ReadonlyMap<
    string,
    string
  > | null>;
  /** Optional on-chain transfer check over `AresMigratedToken` + `IMigratedState` (Part G). */
  readonly checkOnChainTransfer?: () => Promise<MigratedTokenTransferMetrics>;
}

/**
 * Post-migration checks of the token scenario:
 *  1. Off-chain check: the balances the target holds match the source
 *     (via O(1) `finalGet(key)` or `settledFinalState`).
 *  2. On-chain check (when `checkOnChainTransfer` is provided): deploys
 *     `AresMigratedToken` over `IMigratedState`, activates a digest balance if
 *     needed, executes cold and warm transfers, and verifies resulting balances.
 */
export async function checkTokenLiveness(
  scenario: ITokenLivenessScenario,
  options: TokenLivenessOptions = {},
): Promise<TokenLivenessReport> {
  const token = scenario.token;
  if (token === null) {
    throw new Error(
      "checkTokenLiveness: the scenario holds no token (ASSET=oracle)",
    );
  }
  const sampleSize = Math.max(1, options.sampleSize ?? 3);
  const scope = scenario.config.scope;
  const indices = sampleIndicesOf(scope.length, sampleSize);
  const targetPort = scenario.target.target;
  let sampledBalances: TokenBalanceProbe[];
  if (
    scenario.settledFinalState === undefined &&
    typeof targetPort.finalGet === "function"
  ) {
    sampledBalances = [];
    for (const index of indices) {
      const key = scope[index] as string;
      const expected = scenario.expectedFinalState[key] as string;
      const raw = await targetPort.finalGet(key);
      const served = raw ?? undefined;
      sampledBalances.push({ key, expected, served, ok: served === expected });
    }
  } else {
    const finalState = await (scenario.settledFinalState !== undefined
      ? scenario.settledFinalState()
      : targetPort.finalState());
    sampledBalances = indices.map((index) => {
      const key = scope[index] as string;
      const expected = scenario.expectedFinalState[key] as string;
      const served = finalState === null ? undefined : finalState.get(key);
      return { key, expected, served, ok: served === expected };
    });
  }
  const balancesServeSource =
    sampledBalances.length > 0 && sampledBalances.every((probe) => probe.ok);
  const onChainTransfer =
    scenario.checkOnChainTransfer !== undefined
      ? await scenario.checkOnChainTransfer()
      : undefined;
  const ok =
    balancesServeSource &&
    (onChainTransfer === undefined ||
      onChainTransfer.balancesMatchAfterTransfer);
  return {
    sampledBalances,
    balancesServeSource,
    ...(onChainTransfer === undefined ? {} : { onChainTransfer }),
    ok,
  };
}
