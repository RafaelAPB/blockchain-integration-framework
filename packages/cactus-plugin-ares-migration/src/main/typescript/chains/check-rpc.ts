/*
 * A basic check of the endpoints of a chain, repeatable, that sends
 * nothing but its reads. For each active endpoint it makes the reads one
 * at a time - the chain id, the block number, and three reads of the
 * deposit contract of the consensus layer - then one read through the
 * pool, and prints what each endpoint answered and how long it took.
 *
 * The reads of one endpoint go through a pool of that endpoint alone, so
 * that the classification of the pool names the failure (a limit, an
 * endpoint that cannot be reached, a method it cannot answer) and quotes
 * the answer with the value of a credential replaced. The check itself
 * decides nothing: whether an endpoint is good for an experiment is left
 * to whoever reads the table.
 */

import {
  ChainDefinition,
  credentialVariableOf,
  RpcEndpoint,
  RpcTier,
} from "./chain-definition";
import { chainNamed } from "./chain-registry";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  environmentCredentialReader,
  readCredential,
  redactCredential,
  RpcFailureKind,
  RpcPool,
  RpcPoolError,
  RpcPoolOptions,
} from "./rpc-pool";

/** The chain checked when none is named. */
export const DEFAULT_CHECK_NETWORK = "ethereum";

/** The most reads one invocation makes of an endpoint, so that a mistyped option cannot hammer a provider. */
export const MAX_CHECK_READS = 100;

/** How far apart the block numbers of two endpoints may be for them to be in step: about six minutes of mainnet. */
export const AGREEMENT_BLOCK_TOLERANCE = 32n;

/** The deposit contract of the consensus layer of Ethereum: the contract the reads are made on. */
export const DEPOSIT_CONTRACT = "0x00000000219ab540356cbb839cbe05303d7705fa";

/** The reads, in the order they are made: the chain id, the block number, then three of the deposit contract. */
export const CHECK_READS: readonly {
  readonly method: string;
  readonly params: readonly unknown[];
}[] = [
  { method: "eth_chainId", params: [] },
  { method: "eth_blockNumber", params: [] },
  { method: "eth_getCode", params: [DEPOSIT_CONTRACT, "latest"] },
  { method: "eth_getStorageAt", params: [DEPOSIT_CONTRACT, "0x0", "latest"] },
  // get_deposit_root(): a view of the deposit contract that answers on
  // every node that keeps the state of the latest block.
  {
    method: "eth_call",
    params: [{ to: DEPOSIT_CONTRACT, data: "0xc5f2892f" }, "latest"],
  },
];

/** The method of the read made through the pool at the end. */
export const POOL_READ_METHOD = "eth_blockNumber";

/** A cooldown longer than any call, so that a pool of one endpoint makes one attempt per read and never waits. */
const LONG_COOLDOWN_MS = 24 * 60 * 60 * 1_000;

const NONE = "—";

export interface CheckEndpointsOptions {
  /** The name of the chain in the registry; "ethereum" when omitted. */
  readonly network?: string;
  /** How many reads each endpoint gets, in the order of {@link CHECK_READS} and round again; five when omitted. */
  readonly reads?: number;
  /** Keeps the endpoints whose provider contains the text, or whose tier is the text ("public", "account"); every active one when omitted. */
  readonly only?: string;
  /** Those of the pools the check builds: the fetch, the reader of credentials, the timeouts. */
  readonly poolOptions?: RpcPoolOptions;
}

/** The read at which an endpoint stopped being answered, and how. */
export interface CheckFailure {
  /** The read, counted from one. */
  readonly read: number;
  readonly method: string;
  /** The kind of the failure as the pool names it, or "error" when the node answered with an error. */
  readonly kind: RpcFailureKind | "error";
  readonly detail: string;
}

/** What one endpoint answered. */
export interface EndpointCheck {
  readonly provider: string;
  readonly tier: RpcTier;
  /** How many reads the endpoint answered. */
  readonly answered: number;
  /** Why the reads stopped, when they stopped. */
  readonly failure?: CheckFailure;
  /** The time of each answered read, in milliseconds. */
  readonly timesMs: readonly number[];
  readonly chainId?: bigint;
  readonly blockNumber?: bigint;
}

/** The one read made through the pool at the end. */
export interface PoolRead {
  readonly method: string;
  readonly ms: number;
  /** The provider that served the read, when one did. */
  readonly provider?: string;
  readonly blockNumber?: bigint;
  /** Why the read failed, when it failed. */
  readonly error?: string;
}

export interface ChainCheck {
  /** The chain as the registry holds it. */
  readonly chain: ChainDefinition;
  readonly network: string;
  readonly reads: number;
  readonly only: string | undefined;
  /** When the reads began. */
  readonly at: Date;
  /** The active endpoints checked, in the order of the definition. */
  readonly endpoints: readonly EndpointCheck[];
  /** The endpoints with an account whose variable is not set: they are reported and not read. */
  readonly notSet: readonly RpcEndpoint[];
  /** Whether the endpoints that answered are one chain and in step. */
  readonly agreement: { readonly agree: boolean; readonly text: string };
  readonly pooled: PoolRead;
}

/** The arguments of the command. */
export interface CheckArguments {
  readonly network: string;
  readonly reads: number;
  readonly only: string | undefined;
}

/**
 * Reads the arguments of the command: `--network <name>`, `--reads <n>`
 * and `--only <text>`, each also as `--name=value`. Throws an `Error`
 * naming the argument when one is unknown or has no usable value.
 */
export function parseCheckArguments(argv: readonly string[]): CheckArguments {
  let network = DEFAULT_CHECK_NETWORK;
  let reads: number | undefined;
  let only: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equals = argument.indexOf("=");
    const name = equals < 0 ? argument : argument.slice(0, equals);
    const inline = equals < 0 ? undefined : argument.slice(equals + 1);
    const value = (): string => {
      if (inline !== undefined) {
        return inline;
      }
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${name} needs a value`);
      }
      index += 1;
      return next;
    };
    if (name === "--network") {
      network = value();
    } else if (name === "--reads") {
      const text = value();
      const count = Number(text);
      if (!Number.isInteger(count) || count < 1 || count > MAX_CHECK_READS) {
        throw new Error(
          `--reads must be an integer from 1 to ${MAX_CHECK_READS} (got "${text}")`,
        );
      }
      reads = count;
    } else if (name === "--only") {
      only = value();
    } else {
      throw new Error(`unknown argument ${argument}`);
    }
  }
  return {
    network,
    reads: reads ?? CHECK_READS.length,
    only: only === undefined || only.length === 0 ? undefined : only,
  };
}

type ReadOutcome =
  | { readonly answered: true; readonly result: unknown }
  | {
      readonly answered: false;
      readonly kind: CheckFailure["kind"];
      readonly detail: string;
    };

/** The outcome of a read, with the time it took. */
type TimedRead = ReadOutcome & { readonly ms: number };

/** The identity of a text, when there is no credential to replace in it. */
const asIs = (text: string): string => text;

/** Makes one read through a pool. A pool of one endpoint with a cooldown longer than the call makes one attempt. What is quoted of a refused answer has the value of a credential replaced. */
async function readOnce(
  pool: RpcPool,
  id: number,
  method: string,
  params: readonly unknown[],
  timeoutMs: number,
  scrub: (text: string) => string = asIs,
): Promise<TimedRead> {
  const startedAt = Date.now();
  const ms = (): number => Date.now() - startedAt;
  const refused = (kind: CheckFailure["kind"], detail: string): TimedRead => ({
    answered: false,
    kind,
    detail: scrub(detail),
    ms: ms(),
  });
  let status = 0;
  let text = "";
  try {
    const response = await pool.fetch(pool.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    if (error instanceof RpcPoolError) {
      const failure = error.failures[0];
      return refused(
        failure?.kind ?? "unavailable",
        failure?.detail ?? error.message.split("\n")[0],
      );
    }
    return refused(
      "unavailable",
      `the read did not complete: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return refused("unavailable", `HTTP ${status}: a body that is not JSON`);
  }
  const error = (envelope as { error?: unknown } | null)?.error;
  if (
    status < 200 ||
    status >= 300 ||
    (typeof error === "object" && error !== null)
  ) {
    const message = (error as { message?: unknown } | null)?.message;
    return refused(
      "error",
      typeof message === "string"
        ? `the node answered with an error: ${message}`
        : `HTTP ${status}: the node answered with no result`,
    );
  }
  return {
    answered: true,
    result: (envelope as { result?: unknown }).result,
    ms: ms(),
  };
}

/** A quantity as a node returned it, or undefined when the result is none. */
function quantityOf(result: unknown): bigint | undefined {
  return typeof result === "string" && /^0x[0-9a-fA-F]+$/.test(result)
    ? BigInt(result)
    : undefined;
}

/** Checks one endpoint: the reads one at a time, and none after one is not answered. */
async function checkEndpoint(
  chain: ChainDefinition,
  endpoint: RpcEndpoint,
  reads: number,
  poolOptions: RpcPoolOptions,
  scrub: (text: string) => string,
): Promise<EndpointCheck> {
  const pool = new RpcPool(
    { ...chain, endpoints: [endpoint] },
    {
      ...poolOptions,
      limitCooldownMs: LONG_COOLDOWN_MS,
      unavailableCooldownMs: LONG_COOLDOWN_MS,
      unsupportedCooldownMs: LONG_COOLDOWN_MS,
    },
  );
  const timeoutMs = poolOptions.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const timesMs: number[] = [];
  let chainId: bigint | undefined;
  let blockNumber: bigint | undefined;
  let failure: CheckFailure | undefined;
  for (let read = 0; read < reads; read += 1) {
    const { method, params } = CHECK_READS[read % CHECK_READS.length];
    const outcome = await readOnce(
      pool,
      read + 1,
      method,
      params,
      timeoutMs,
      scrub,
    );
    if (!outcome.answered) {
      failure = {
        read: read + 1,
        method,
        kind: outcome.kind,
        detail: outcome.detail,
      };
      break;
    }
    timesMs.push(outcome.ms);
    if (method === "eth_chainId") {
      chainId = quantityOf(outcome.result);
    } else if (method === "eth_blockNumber") {
      blockNumber = quantityOf(outcome.result);
    }
  }
  return {
    provider: endpoint.provider,
    tier: endpoint.tier,
    answered: timesMs.length,
    timesMs,
    ...(chainId === undefined ? {} : { chainId }),
    ...(blockNumber === undefined ? {} : { blockNumber }),
    ...(failure === undefined ? {} : { failure }),
  };
}

/** Whether an endpoint is kept by the text of `--only`: its tier is the text, or its provider contains it. */
function kept(endpoint: RpcEndpoint, only: string | undefined): boolean {
  if (only === undefined) {
    return true;
  }
  const text = only.toLowerCase();
  return (
    endpoint.tier === text || endpoint.provider.toLowerCase().includes(text)
  );
}

/** Whether the endpoints that answered every read are one chain, the one the definition states, and in step. */
function agreementOf(
  chain: ChainDefinition,
  endpoints: readonly EndpointCheck[],
  reads: number,
): { agree: boolean; text: string } {
  const answered = endpoints.filter(
    (endpoint) => endpoint.failure === undefined,
  );
  const count = `${answered.length} of ${endpoints.length} endpoint${endpoints.length === 1 ? "" : "s"} answered every one of the ${reads} reads`;
  if (answered.length === 0) {
    return { agree: false, text: `${count}: there is nothing to compare.` };
  }
  const problems: string[] = [];
  const facts: string[] = [];

  const ids = answered.map((endpoint) => endpoint.chainId);
  const knownIds = ids.filter((id): id is bigint => id !== undefined);
  if (knownIds.length !== ids.length) {
    problems.push(
      `${ids.length - knownIds.length} answered without a chain id`,
    );
  }
  const distinct = [...new Set(knownIds.map(String))];
  if (distinct.length > 1) {
    problems.push(`the chain ids seen differ: ${distinct.join(", ")}`);
  } else if (distinct.length === 1) {
    facts.push(`chain id ${distinct[0]}`);
    if (chain.chainId !== undefined && distinct[0] !== String(chain.chainId)) {
      problems.push(`the chain states chain id ${chain.chainId}`);
    }
  }

  const blocks = answered.map((endpoint) => endpoint.blockNumber);
  const knownBlocks = blocks.filter(
    (block): block is bigint => block !== undefined,
  );
  if (knownBlocks.length === 0) {
    // No read reached a block number: with fewer than two reads there is none to compare.
  } else if (knownBlocks.length !== blocks.length) {
    problems.push(
      `${blocks.length - knownBlocks.length} answered without a block number`,
    );
  } else {
    const lowest = knownBlocks.reduce((left, right) =>
      left < right ? left : right,
    );
    const highest = knownBlocks.reduce((left, right) =>
      left > right ? left : right,
    );
    const spread = highest - lowest;
    if (spread > AGREEMENT_BLOCK_TOLERANCE) {
      problems.push(
        `their block numbers are ${spread} blocks apart (${lowest} to ${highest}), more than ${AGREEMENT_BLOCK_TOLERANCE}`,
      );
    } else {
      facts.push(
        `their block numbers are at most ${spread} blocks apart (${lowest} to ${highest})`,
      );
    }
  }
  return problems.length === 0
    ? { agree: true, text: `${count}, and they agree: ${facts.join("; ")}.` }
    : {
        agree: false,
        text: `${count}, and they are not in step: ${problems.join("; ")}.`,
      };
}

/** The median of times, with the mean of the two middle ones when they are an even number. */
export function medianOf(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

/** A time in milliseconds, with a decimal only when it has one; a dash when there is none. */
function milliseconds(value: number | undefined): string {
  if (value === undefined) {
    return NONE;
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** The verdict of an endpoint in the table. */
function verdictOf(endpoint: EndpointCheck, reads: number): string {
  if (endpoint.failure === undefined) {
    return `answered ${endpoint.answered} of ${reads}`;
  }
  return `${endpoint.failure.kind} on read ${endpoint.failure.read} (${endpoint.failure.method}): ${endpoint.failure.detail}`;
}

/** The text of a cell of the table: no pipe or newline, which would break the table, and no markup, which a reader of markdown would take for its own. */
function cellText(text: string): string {
  return text
    .replace(/[|\n\r]/g, " ")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** One endpoint of the table, in the order of the definition of the chain. A provider may be in both tiers: an endpoint is found by its provider and its tier. */
function rowOf(endpoint: RpcEndpoint, check: ChainCheck): string {
  const result = check.endpoints.find(
    (entry) =>
      entry.provider === endpoint.provider && entry.tier === endpoint.tier,
  );
  if (result === undefined) {
    return `| ${endpoint.provider} | ${endpoint.tier} | not set, skipped | ${NONE} | ${NONE} | ${NONE} | ${NONE} | ${NONE} |`;
  }
  const times = result.timesMs;
  const shortest = times.length === 0 ? undefined : Math.min(...times);
  const longest = times.length === 0 ? undefined : Math.max(...times);
  return `| ${result.provider} | ${result.tier} | ${cellText(verdictOf(result, check.reads))} | ${milliseconds(medianOf(times))} | ${milliseconds(shortest)} | ${milliseconds(longest)} | ${result.chainId ?? NONE} | ${result.blockNumber ?? NONE} |`;
}

/**
 * The check as a markdown table: provider, tier, verdict, the median, the
 * minimum and the maximum of the answered reads in milliseconds, the
 * chain id and the block number each endpoint saw; then whether the
 * endpoints agree, and the read through the pool. An endpoint with an
 * account whose variable is not set is a row that says so and nothing more.
 *
 * @param check - The check to print.
 * @param at - When the check was made; the moment its reads began when omitted.
 */
export function formatChainCheck(
  check: ChainCheck,
  at: Date = check.at,
): string {
  const lines: string[] = [
    `### Endpoints of \`${check.network}\` (${check.reads} read${check.reads === 1 ? "" : "s"} each, ${at.toISOString()})`,
    "",
    "| Provider | Tier | Verdict | Median (ms) | Min (ms) | Max (ms) | Chain id | Block |",
    "| --- | --- | --- | ---: | ---: | ---: | --- | ---: |",
    ...check.chain.endpoints
      .filter(
        (endpoint) =>
          check.notSet.includes(endpoint) ||
          check.endpoints.some(
            (entry) =>
              entry.provider === endpoint.provider &&
              entry.tier === endpoint.tier,
          ),
      )
      .map((endpoint) => rowOf(endpoint, check)),
    "",
    check.agreement.text,
    "",
    check.pooled.error === undefined
      ? `Through the pool: \`${check.pooled.method}\` was answered by ${String(check.pooled.provider)} at block ${String(check.pooled.blockNumber)} in ${milliseconds(check.pooled.ms)} ms.`
      : `Through the pool: \`${check.pooled.method}\` failed after ${milliseconds(check.pooled.ms)} ms: ${cellText(check.pooled.error)}`,
  ];
  return `${lines.join("\n")}\n`;
}

/** 0 when every endpoint answered every read, they agree, and the pool served its read; 1 otherwise. */
export function chainCheckExitCode(check: ChainCheck): number {
  const everyAnswered =
    check.endpoints.length > 0 &&
    check.endpoints.every(
      (endpoint) =>
        endpoint.failure === undefined && endpoint.answered === check.reads,
    );
  return everyAnswered &&
    check.agreement.agree &&
    check.pooled.error === undefined
    ? 0
    : 1;
}

/**
 * Checks the endpoints of a chain: every active one, each with its reads
 * one at a time, then one read through the pool. An endpoint with an
 * account whose variable is not set is not read.
 */
export async function checkChainEndpoints(
  options: CheckEndpointsOptions = {},
): Promise<ChainCheck> {
  const network = options.network ?? DEFAULT_CHECK_NETWORK;
  const reads = options.reads ?? CHECK_READS.length;
  const chain = chainNamed(network);
  const poolOptions = options.poolOptions ?? {};
  const at = new Date();

  const ofChain = new RpcPool(chain, poolOptions);
  const active = ofChain.endpointsInOrder();
  const selected = chain.endpoints.filter(
    (endpoint) => active.includes(endpoint) && kept(endpoint, options.only),
  );
  const notSet = chain.endpoints.filter(
    (endpoint) =>
      endpoint.tier === "account" &&
      !active.includes(endpoint) &&
      kept(endpoint, options.only),
  );

  // What the check quotes of a refused answer has the value of every
  // credential of the endpoints it reads replaced: a node may echo one in
  // an error the pool hands on as the answer to the request. The values
  // stay in a local of the check.
  const reader = poolOptions.credentialReader ?? environmentCredentialReader;
  const scrub = (text: string): string =>
    selected.reduce(
      (quoted, endpoint) =>
        redactCredential(
          quoted,
          readCredential(reader, credentialVariableOf(chain, endpoint)),
        ),
      text,
    );

  const endpoints: EndpointCheck[] = [];
  for (const endpoint of selected) {
    endpoints.push(
      await checkEndpoint(chain, endpoint, reads, poolOptions, scrub),
    );
  }

  const pool = new RpcPool({ ...chain, endpoints: selected }, poolOptions);
  const timeoutMs = poolOptions.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const pooled = await readOnce(
    pool,
    1,
    POOL_READ_METHOD,
    [],
    timeoutMs,
    scrub,
  );
  const pooledRead: PoolRead = pooled.answered
    ? {
        method: POOL_READ_METHOD,
        ms: pooled.ms,
        provider: pool.lastEndpoint(),
        blockNumber: quantityOf(pooled.result),
      }
    : { method: POOL_READ_METHOD, ms: pooled.ms, error: pooled.detail };

  return {
    chain,
    network,
    reads,
    only: options.only,
    at,
    endpoints,
    notSet,
    agreement: agreementOf(chain, endpoints, reads),
    pooled: pooledRead,
  };
}
