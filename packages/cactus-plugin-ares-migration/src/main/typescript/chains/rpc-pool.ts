/*
 * A pool of RPC endpoints for one chain. A JSON-RPC call goes to the
 * first endpoint of the order that is not set aside; when that endpoint
 * refuses the call by a limit, cannot answer it, or cannot answer the
 * method, the call goes to the next one.
 *
 * Three kinds of failure make a call change endpoint. `limit` is an
 * endpoint that answers with a limit; `unavailable` is one that cannot be
 * reached or answers nothing usable; `unsupported` is one that cannot
 * answer the method. Every other answer goes back to the caller as it
 * is: the error of a method - a revert, an invalid input, a fault of
 * execution - is the node's answer to the request, and never a reason to
 * change endpoint.
 *
 * The pool is a `FetchLike` for `JsonRpcClient`, which needs no change:
 * the client sends the request to the pool, and the pool sends it to an
 * endpoint. Three invariants hold throughout:
 *
 * 1. A credential is read from a variable of the environment at the time
 *    of a call, lives in a local of that call, and is never kept in a
 *    field: no description, no error and no statistic can print it. What
 *    an endpoint answered, or what the transport raised, is quoted with
 *    the value of the credential replaced.
 * 2. A redirect is never followed: a credential in the path of a URL must
 *    not travel to another host.
 * 3. An endpoint that refused or failed is set aside for a while, so that
 *    a call does not spend its time on the endpoints that just refused.
 */

import { readFileSync } from "fs";
import { dirname, join } from "path";

import {
  ChainDefinition,
  CREDENTIAL_PLACEHOLDER,
  credentialPlacementOf,
  credentialVariableOf,
  describedUrl,
  hostOfEndpoint,
  RpcEndpoint,
  RpcTier,
} from "./chain-definition";
import { chainNamed } from "./chain-registry";
import { isEvmLedgerType } from "./network-id";
import { FetchLike, JsonRpcClient } from "../ledgers/evm/json-rpc-client";

/** Which tier is tried first: the public endpoints (the default), or those with an account. */
export type RpcOrder = "public-first" | "account-first";

/** Why a call left an endpoint: it answered with a limit, it could not be reached or answered nothing usable, or it cannot answer the method. */
export type RpcFailureKind = "limit" | "unavailable" | "unsupported";

/** Reads the value of a variable of the environment. The default reads the environment of the process. */
export type CredentialReader = (variable: string) => string | undefined;

/** What the pool sends a call with. The redirect is always an error: see invariant 2 of the module. */
export interface PoolRequestInit {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
  readonly redirect: "error";
}

/** What the pool needs from the fetch it sends a call with: the status, the body, and the headers when the fetch gives them. */
export interface PoolResponse {
  readonly status: number;
  text(): Promise<string>;
  readonly headers?: { get(name: string): string | null };
}

/** The fetch the pool sends with; the global one when none is given. */
export type PoolFetch = (
  url: string,
  init: PoolRequestInit,
) => Promise<PoolResponse>;

/** The failure of an endpoint, as an error and a statistic name it: the endpoint by its provider, its tier and its host, never by a URL that holds a credential. */
export interface EndpointFailure {
  readonly provider: string;
  readonly tier: RpcTier;
  readonly host: string;
  readonly kind: RpcFailureKind;
  /** What the endpoint answered, or what the transport raised, with the value of a credential replaced. */
  readonly detail: string;
  /** When the failure was seen, in milliseconds since the epoch. */
  readonly at: number;
}

/** What an endpoint did since the pool was built. */
export interface EndpointStatistics {
  readonly provider: string;
  readonly tier: RpcTier;
  readonly host: string;
  /** The calls the endpoint was sent. */
  readonly attempts: number;
  /** The calls whose answer went back to the caller as the node answered them. */
  readonly served: number;
  /** The failures by kind. */
  readonly failures: Readonly<Record<RpcFailureKind, number>>;
  /** The last failure, when there was one. */
  readonly lastFailure?: EndpointFailure;
  /** For how long the endpoint is still set aside; zero when it is not. */
  readonly setAsideForMs: number;
  /** Whether the endpoint is in the pool: a public one always is, one with an account only when its variable is set. */
  readonly active: boolean;
}

export interface RpcPoolOptions {
  /** Which tier is tried first; the public endpoints by default, so that the quota of an account is spent only when the public ones refuse. */
  readonly order?: RpcOrder;
  /** Narrows the pool to one tier. */
  readonly only?: RpcTier;
  /** The time one attempt gets at most; 15 seconds by default. */
  readonly attemptTimeoutMs?: number;
  /** The time one call gets at most, from the moment the pool receives it; 30 seconds by default, the timeout of a call of the client. The signal of the call ends it at once when it is aborted. */
  readonly callTimeoutMs?: number;
  /** For how long an endpoint that answered with a limit is set aside; 60 seconds by default. The Retry-After header of the answer wins when it is present. */
  readonly limitCooldownMs?: number;
  /** For how long an endpoint that could not be reached, or answered nothing usable, is set aside; 10 seconds by default. The Retry-After header of the answer wins when it is present. */
  readonly unavailableCooldownMs?: number;
  /** For how long an endpoint that cannot answer a method is set aside; 30 seconds by default. */
  readonly unsupportedCooldownMs?: number;
  /** Reads the variables that hold the credentials; the environment of the process by default. */
  readonly credentialReader?: CredentialReader;
  /** The fetch the pool sends with; the global one by default. */
  readonly fetchImpl?: PoolFetch;
  /** The User-Agent of a request; by default the name of the package and its version. */
  readonly userAgent?: string;
  /** Told of every call that changes endpoint, as a relay that prints a line per failover is. A listener never breaks a call. */
  readonly onFailover?: (event: RpcFailoverEvent) => void;
}

/** The options of {@link clientForChain}: those of the pool, and the timeout of the client. */
export interface ClientForChainOptions extends RpcPoolOptions {
  /** The timeout of one call of the client; the client's own default when omitted. The pool gives a call the same time at most. */
  readonly timeoutMs?: number;
}

/** The error of a call that no endpoint served: it names every endpoint of the pool with its last failure. */
export class RpcPoolError extends Error {
  constructor(
    message: string,
    /** Every endpoint of the pool with its last failure, when there was one. */
    readonly failures: readonly EndpointFailure[],
    /** Whether the signal of the call ended it. */
    readonly aborted: boolean = false,
  ) {
    super(
      `${message}\n` +
        failures
          .map(
            (failure) =>
              `  ${failure.provider} [${failure.tier}] ${failure.host}: ${failure.kind} (${failure.detail})`,
          )
          .join("\n"),
    );
    this.name = "RpcPoolError";
  }
}

/** What a call that changes endpoint tells a listener: the endpoint it left, how the endpoint failed, and the endpoint the call goes to next. No credential is in it: the detail is quoted with the value replaced. */
export interface RpcFailoverEvent {
  readonly chain: string;
  readonly method: string;
  readonly provider: string;
  readonly tier: RpcTier;
  readonly host: string;
  readonly kind: RpcFailureKind;
  readonly detail: string;
  /** The provider the call goes to next, or undefined when every endpoint of the pool is set aside and the call waits for a cooldown. */
  readonly next: string | undefined;
}

/** The statuses through which an endpoint answers that a limit is reached: too many requests, a credential missing, invalid or exhausted, payment required, a request that timed out. */
export const LIMIT_STATUSES: readonly number[] = [429, 401, 403, 402, 408];

/** The statuses through which an endpoint answers that it cannot serve the call now. */
export const UNAVAILABLE_STATUSES: readonly number[] = [500, 502, 503, 504];

/** The code of a JSON-RPC error through which providers say that a limit is reached. */
export const LIMIT_ERROR_CODE = -32005;

/**
 * What the message of a JSON-RPC error says when a limit is reached. The
 * list is explicit, and every pattern is tested with the message of a
 * provider that uses it.
 */
export const LIMIT_MESSAGE_PATTERNS: readonly RegExp[] = [
  /rate[\s_-]*limit/i,
  /too many requests/i,
  /usage limit/i,
  /capacity/i,
  /quota/i,
  /credits? exceeded/i,
  /throttled|throttling/i,
];

/** The code of the JSON-RPC error for a method that does not exist or is not available. */
export const UNSUPPORTED_ERROR_CODE = -32601;

/**
 * What the message of a JSON-RPC error says when the endpoint cannot
 * answer the method, or does not keep the state the method asks for.
 * The list is explicit, and every pattern is tested with the message of a
 * node or a provider that uses it.
 */
export const UNSUPPORTED_MESSAGE_PATTERNS: readonly RegExp[] = [
  // "The method debug_traceCall is not supported", "method eth_traceBlock is disabled".
  /\bmethod\b[^.]*\b(not supported|unsupported|not available|not implemented|disabled|not found|does not exist)\b/i,
  // "eth_traceBlock is not supported": a message that opens with the name of the method.
  /^\s*[a-z][a-z0-9]*_[a-z0-9_]+\b[^\n]*\b(not supported|unsupported|not available|not implemented|disabled)\b/i,
  // geth: "missing trie node 0x... (path ...)", when the state was pruned.
  /missing trie node/i,
  // Nethermind and Erigon: "State for block 0x... is not available", "state is not available".
  /\bstate\b[^\n]*\b(not available|unavailable|not found|does not exist)\b/i,
  // "Historical state unavailable", "this method requires an archive node", "no archive access".
  /\bhistorical state\b/i,
  /\barchive\b/i,
  // "the state has been pruned".
  /\bpruned\b/i,
];

/**
 * The messages that are the answer of a node to the request, whatever
 * they say after the colon: the reason of a revert is text of a contract,
 * and a contract may well revert with the words of a limit.
 */
const EXECUTION_ANSWER =
  /^(execution reverted|vm exception while processing transaction: revert)\b/i;

/** A Retry-After of less than this counts as this much: an endpoint that refuses a call and says to retry at once is not retried in a tight loop. */
export const MIN_RETRY_AFTER_MS = 1_000;

/** How much of an answer is quoted in the detail of a failure. */
const DETAIL_LENGTH = 160;

export const DEFAULT_ATTEMPT_TIMEOUT_MS = 15_000;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const DEFAULT_LIMIT_COOLDOWN_MS = 60_000;
export const DEFAULT_UNAVAILABLE_COOLDOWN_MS = 10_000;
export const DEFAULT_UNSUPPORTED_COOLDOWN_MS = 30_000;

const PACKAGE_NAME = "@hyperledger-cacti/cactus-plugin-ares-migration";

/** The default reader of credentials: the variable of the environment of the process, at the time it is asked. */
export const environmentCredentialReader: CredentialReader = (variable) =>
  process.env[variable];

/**
 * Why a JSON-RPC error makes a call change endpoint, or undefined when
 * the error is the answer of the node to the request.
 *
 * @param code - The code of the JSON-RPC error, or null when there is none.
 * @param message - The message of the JSON-RPC error.
 */
export function classifyRpcError(
  code: number | null,
  message: string,
): RpcFailureKind | undefined {
  if (code === LIMIT_ERROR_CODE) {
    return "limit";
  }
  if (code === UNSUPPORTED_ERROR_CODE) {
    return "unsupported";
  }
  if (EXECUTION_ANSWER.test(message)) {
    return undefined;
  }
  if (LIMIT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))) {
    return "limit";
  }
  if (UNSUPPORTED_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))) {
    return "unsupported";
  }
  return undefined;
}

/**
 * The wait that a Retry-After header asks for, in milliseconds, or
 * undefined when the header is absent or says nothing usable.
 *
 * @param value - The value of the header: a number of seconds, or an HTTP date.
 * @param now - The current time, in milliseconds since the epoch, for a date.
 */
export function retryAfterMs(
  value: string | null | undefined,
  now: number,
): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1_000;
  }
  // A date: only one still to come says how long to wait.
  const date = Date.parse(trimmed);
  return Number.isNaN(date) || date <= now ? undefined : date - now;
}

/** The verdict on the answer of an endpoint: a failure that makes the call change endpoint (`kind`), or an answer that goes back to the caller as it is (`kind` undefined). */
export interface AnswerVerdict {
  readonly kind: RpcFailureKind | undefined;
  readonly detail: string;
  readonly retryAfterMs?: number;
}

/**
 * Classifies the answer of an endpoint: by its status first, then by the
 * JSON-RPC error its body carries, when it carries one. A body that is not
 * JSON is the answer of no node: the endpoint is taken as unavailable.
 *
 * @param status - The status of the answer.
 * @param text - The body of the answer.
 * @param headers - The headers of the answer, when the fetch gives them.
 * @param now - The current time, in milliseconds since the epoch, for a Retry-After that is a date.
 * @param scrub - Replaces the value of a credential in what is quoted; the identity when there is none.
 */
export function classifyAnswer(
  status: number,
  text: string,
  headers: { get(name: string): string | null } | undefined,
  now: number,
  scrub: (text: string) => string = (kept) => kept,
): AnswerVerdict {
  const retryAfter = retryAfterFrom(headers, now);
  if (LIMIT_STATUSES.includes(status)) {
    return {
      kind: "limit",
      detail: `HTTP ${status}: ${summaryOf(text, scrub)}`,
      retryAfterMs: retryAfter,
    };
  }
  if (UNAVAILABLE_STATUSES.includes(status)) {
    return {
      kind: "unavailable",
      detail: `HTTP ${status}: ${summaryOf(text, scrub)}`,
      retryAfterMs: retryAfter,
    };
  }
  if (status >= 300 && status < 400) {
    return {
      kind: "unavailable",
      detail: `a redirect (HTTP ${status}) was refused`,
    };
  }

  const rpcError = rpcErrorOf(text);
  if (rpcError === "not JSON") {
    return {
      kind: "unavailable",
      detail: `a body that is not JSON (HTTP ${status}): ${bodySummary(text, scrub)}`,
    };
  }
  if (rpcError === undefined) {
    return { kind: undefined, detail: "" };
  }
  const kind = classifyRpcError(rpcError.code, rpcError.message);
  if (kind === undefined) {
    return { kind: undefined, detail: "" };
  }
  return {
    kind,
    detail: `JSON-RPC ${rpcError.code === null ? "" : `${rpcError.code} `}${quote(scrub(rpcError.message))}`,
  };
}

/** The JSON-RPC error a body carries, undefined when it carries none, and "not JSON" when it is not JSON. */
function rpcErrorOf(
  text: string,
): { code: number | null; message: string } | undefined | "not JSON" {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "not JSON";
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const error = (parsed as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const { code, message } = error as { code?: unknown; message?: unknown };
  return {
    code: numericCode(code),
    message: typeof message === "string" ? message : "",
  };
}

/** What a refused answer says, for the detail of a failure: the error of the JSON-RPC answer when it carries one, else what its body is; with the value of a credential replaced. */
function summaryOf(text: string, scrub: (text: string) => string): string {
  const rpcError = rpcErrorOf(text);
  return rpcError !== undefined &&
    rpcError !== "not JSON" &&
    rpcError.message.length > 0
    ? `JSON-RPC ${rpcError.code === null ? "" : `${rpcError.code} `}${quote(scrub(rpcError.message))}`
    : bodySummary(text, scrub);
}

/** What the body of an answer is, for the detail of a failure: a page of markup is named, since a line of it says nothing; any other text is quoted. */
function bodySummary(text: string, scrub: (text: string) => string): string {
  return /^\s*(<!doctype|<!--|<[a-z])/i.test(text)
    ? "an HTML page"
    : quote(scrub(text));
}

/** The wait a Retry-After header asks for. */
function retryAfterFrom(
  headers: { get(name: string): string | null } | undefined,
  now: number,
): number | undefined {
  if (headers === undefined) {
    return undefined;
  }
  try {
    return retryAfterMs(headers.get("retry-after"), now);
  } catch {
    return undefined;
  }
}

/** The code of a JSON-RPC error as a number: some providers write it as a string. */
function numericCode(code: unknown): number | null {
  if (typeof code === "number") {
    return code;
  }
  if (
    typeof code === "string" &&
    code.trim() !== "" &&
    Number.isFinite(Number(code))
  ) {
    return Number(code);
  }
  return null;
}

/**
 * The value of a variable of the environment as a credential: undefined
 * when the variable holds nothing but blanks. This is the only way the
 * pool reads a credential: through the reader, at the time of a call.
 *
 * @param reader - The reader of the pool.
 * @param variable - The name of the variable an endpoint reads its credential from.
 */
export function readCredential(
  reader: CredentialReader,
  variable: string | undefined,
): string | undefined {
  if (variable === undefined) {
    return undefined;
  }
  const value = reader(variable);
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Replaces the value of a credential, as it was written and as it is
 * written in a URL, wherever it appears in a text about to be quoted: no
 * description, error or statistic of the pool prints it. The value lives
 * only as long as the call, in a local.
 *
 * @param text - The text about to be quoted.
 * @param credential - The value to replace; the text as it is when there is none.
 */
export function redactCredential(
  text: string,
  credential: string | undefined,
): string {
  if (credential === undefined) {
    return text;
  }
  const forms = [credential, encodeURIComponent(credential)].filter(
    (form, index, all) => form.length > 0 && all.indexOf(form) === index,
  );
  return forms.reduce(
    (scrubbed, form) => scrubbed.split(form).join(CREDENTIAL_PLACEHOLDER),
    text,
  );
}

/** The redaction of one credential as a function, to hand down to what quotes an answer. */
function scrubber(credential: string | undefined): (text: string) => string {
  return (text) => redactCredential(text, credential);
}

/** A text on one line, cut to the length a detail quotes. */
function quote(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > DETAIL_LENGTH
    ? `${line.slice(0, DETAIL_LENGTH)}...`
    : line;
}

/**
 * What the transport raised, for the detail of a failure: the code of a
 * connection when there is one, else the message of the error, with the
 * value of a credential replaced. The URL of the attempt is never quoted:
 * it can hold one.
 *
 * @param error - What the fetch raised.
 * @param scrub - Replaces the value of a credential in what is quoted.
 */
export function describeTransportError(
  error: unknown,
  scrub: (text: string) => string = (kept) => kept,
): string {
  const record = asRecord(error);
  const cause = asRecord(record.cause);
  if (typeof cause.message === "string" && /redirect/i.test(cause.message)) {
    return "a redirect was refused";
  }
  const code =
    typeof record.code === "string"
      ? record.code
      : typeof cause.code === "string"
        ? cause.code
        : undefined;
  if (code !== undefined) {
    return `a network error (${code})`;
  }
  const name = typeof record.name === "string" ? record.name : "Error";
  const message =
    typeof record.message === "string" ? record.message : String(error);
  return quote(scrub(`a network error (${name}: ${message})`));
}

/** A value as a record, when it is an object; an empty record otherwise, so that a hostile error never breaks a message. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/** How far upwards the manifest of the package is looked for: beyond the depth of the built package under the root of the package, short of the root of a file system. */
const MANIFEST_SEARCH_DEPTH = 12;

/**
 * The version stated by the manifest of a package, searched from a
 * directory upwards: the first `package.json` that names the package. The
 * sources and the built package sit at different depths under the root of
 * the package, so a distance fixed in the code would find the manifest in
 * one of the two and miss it in the other. A manifest that names another
 * package is passed over, and the answer is "unknown" when none names this
 * one: a version is never taken from a package that is not this one.
 */
export function manifestVersionFrom(
  start: string,
  packageName: string,
): string {
  let directory = start;
  for (let level = 0; level < MANIFEST_SEARCH_DEPTH; level += 1) {
    try {
      const manifest = JSON.parse(
        readFileSync(join(directory, "package.json"), "utf8"),
      ) as { name?: unknown; version?: unknown };
      if (manifest.name === packageName) {
        return typeof manifest.version === "string" &&
          manifest.version.length > 0
          ? manifest.version
          : "unknown";
      }
    } catch {
      // No manifest in this directory, or one that cannot be read as JSON: the search goes on upwards.
    }
    const above = dirname(directory);
    if (above === directory) {
      break;
    }
    directory = above;
  }
  return "unknown";
}

/** The version of the package as its manifest states it; "unknown" when no manifest of the package sits above this module. */
function packageVersion(): string {
  return manifestVersionFrom(__dirname, PACKAGE_NAME);
}

/** The User-Agent of a request: the name of the package and its version. */
export function defaultUserAgent(): string {
  return `${PACKAGE_NAME}/${packageVersion()}`;
}

/** What a call brings and what it gets back: the shapes of `FetchLike`. */
interface CallInit {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

interface CallResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

/** An endpoint of the pool, with the credential its variable held when the call began. It lives in a local of the call. */
interface ActiveEndpoint {
  readonly endpoint: RpcEndpoint;
  readonly credential: string | undefined;
}

interface SetAside {
  readonly until: number;
  readonly failure: EndpointFailure;
}

interface Counters {
  attempts: number;
  served: number;
  readonly failures: Record<RpcFailureKind, number>;
  lastFailure?: EndpointFailure;
}

/** How one attempt ended. */
type AttemptResult =
  | {
      readonly outcome: "served";
      readonly status: number;
      readonly text: string;
    }
  | {
      readonly outcome: "unsupported";
      readonly status: number;
      readonly text: string;
    }
  | { readonly outcome: "failed" }
  | { readonly outcome: "aborted" };

/** The name of the method of a JSON-RPC request, for the messages of the pool; the pool forwards any body. */
function methodOf(body: string): string {
  try {
    const parsed = JSON.parse(body) as { method?: unknown };
    return typeof parsed.method === "string" ? parsed.method : "(no method)";
  } catch {
    return "(no method)";
  }
}

/** The URL of an attempt: the definition with the credential where its placeholder is, percent-encoded as a part of a URL. */
function resolveUrl(template: string, credential: string | undefined): string {
  return credential === undefined
    ? template
    : template
        .split(CREDENTIAL_PLACEHOLDER)
        .join(encodeURIComponent(credential));
}

/** The headers of an attempt: those of the call, the User-Agent of the pool in place of any other, and the credential where the definition puts it. */
function requestHeaders(
  base: Readonly<Record<string, string>>,
  endpoint: RpcEndpoint,
  credential: string | undefined,
  userAgent: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (name.toLowerCase() !== "user-agent") {
      headers[name] = value;
    }
  }
  headers["User-Agent"] = userAgent;
  if (credential !== undefined && endpoint.credentialHeader !== undefined) {
    headers[endpoint.credentialHeader.name] = endpoint.credentialHeader.value
      .split(CREDENTIAL_PLACEHOLDER)
      .join(credential);
  }
  return headers;
}

/** How an endpoint is reached, as its definition writes it: the placeholder stands where a credential goes. */
function describePlacement(
  chain: ChainDefinition,
  endpoint: RpcEndpoint,
): string {
  const conventional = String(endpoint.credentialEnv);
  const read = String(credentialVariableOf(chain, endpoint));
  const variable =
    read === conventional
      ? read
      : `${read}, named ${conventional} by the endpoint`;
  return endpoint.credentialHeader === undefined
    ? `via ${variable}`
    : `by the header ${endpoint.credentialHeader.name}: ${endpoint.credentialHeader.value} via ${variable}`;
}

/**
 * A pool of the endpoints of one chain, serving JSON-RPC calls as a
 * `FetchLike` for `JsonRpcClient`.
 */
export class RpcPool {
  readonly chainName: string;
  /** The address the client is given: the pool stands for the chain. */
  readonly url: string;
  /** The fetch a `JsonRpcClient` is built over. */
  readonly fetch: FetchLike;

  private readonly chain: ChainDefinition;
  private readonly order: RpcOrder;
  private readonly only: RpcTier | undefined;
  private readonly attemptTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly limitCooldownMs: number;
  private readonly unavailableCooldownMs: number;
  private readonly unsupportedCooldownMs: number;
  private readonly credentialReader: CredentialReader;
  private readonly fetchImpl: PoolFetch;
  private readonly userAgent: string;
  private readonly onFailover: ((event: RpcFailoverEvent) => void) | undefined;
  private readonly setAsideBy = new Map<RpcEndpoint, SetAside>();
  private readonly countersBy = new Map<RpcEndpoint, Counters>();
  private lastServed: string | undefined;

  constructor(chain: ChainDefinition, options: RpcPoolOptions = {}) {
    if (!isEvmLedgerType(chain.network.ledgerType)) {
      throw new RpcPoolError(
        `the chain "${chain.name}" is of ledger ${chain.network.ledgerType}: a pool serves the JSON-RPC of an EVM node only`,
        [],
      );
    }
    const globalFetch = (globalThis as { fetch?: PoolFetch }).fetch;
    if (options.fetchImpl === undefined && globalFetch === undefined) {
      throw new RpcPoolError(
        `the pool of the chain "${chain.name}" has no fetch to send with`,
        [],
      );
    }
    this.chain = chain;
    this.chainName = chain.name;
    this.url = `rpc-pool://${chain.name}`;
    this.order = options.order ?? "public-first";
    this.only = options.only;
    this.attemptTimeoutMs =
      options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.limitCooldownMs = options.limitCooldownMs ?? DEFAULT_LIMIT_COOLDOWN_MS;
    this.unavailableCooldownMs =
      options.unavailableCooldownMs ?? DEFAULT_UNAVAILABLE_COOLDOWN_MS;
    this.unsupportedCooldownMs =
      options.unsupportedCooldownMs ?? DEFAULT_UNSUPPORTED_COOLDOWN_MS;
    this.credentialReader =
      options.credentialReader ?? environmentCredentialReader;
    this.fetchImpl = options.fetchImpl ?? (globalFetch as PoolFetch);
    this.userAgent = options.userAgent ?? defaultUserAgent();
    this.onFailover = options.onFailover;
    for (const endpoint of chain.endpoints) {
      this.countersBy.set(endpoint, this.counters());
    }
    this.fetch = (_url, init) => this.serve(init);
  }

  private counters(): Counters {
    return {
      attempts: 0,
      served: 0,
      failures: { limit: 0, unavailable: 0, unsupported: 0 },
    };
  }

  /**
   * The endpoints of the pool, in the order a call tries them: the public
   * ones, then those with an account whose variable is set, or the other
   * way round. The variables are read each time, so that one that is set
   * later is used without building the pool again. The credentials
   * themselves stay in the locals of a call.
   */
  endpointsInOrder(): readonly RpcEndpoint[] {
    return this.activeEndpoints().map(({ endpoint }) => endpoint);
  }

  private activeEndpoints(): readonly ActiveEndpoint[] {
    const inTier = this.chain.endpoints
      .map((endpoint) => ({
        endpoint,
        credential:
          endpoint.tier === "account"
            ? readCredential(
                this.credentialReader,
                credentialVariableOf(this.chain, endpoint),
              )
            : undefined,
      }))
      .filter(
        ({ endpoint, credential }) =>
          (this.only === undefined || endpoint.tier === this.only) &&
          (endpoint.tier === "public" || credential !== undefined),
      );
    const rankOf = (tier: RpcTier): number => {
      if (this.order === "public-first") {
        return tier === "public" ? 0 : 1;
      }
      return tier === "public" ? 1 : 0;
    };
    return inTier
      .map((entry, index) => ({
        entry,
        rank: rankOf(entry.endpoint.tier),
        index,
      }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map(({ entry }) => entry);
  }

  /** The name of the provider whose answer the last call returned, or undefined when no call returned one. */
  lastEndpoint(): string | undefined {
    return this.lastServed;
  }

  /** What every endpoint of the chain did, in the order of its definition. */
  statistics(): readonly EndpointStatistics[] {
    const now = Date.now();
    const active = new Set(
      this.activeEndpoints().map(({ endpoint }) => endpoint),
    );
    return this.chain.endpoints.map((endpoint) => {
      const counters = this.countersBy.get(endpoint) as Counters;
      const until = this.setAsideBy.get(endpoint)?.until ?? 0;
      return {
        provider: endpoint.provider,
        tier: endpoint.tier,
        host: hostOfEndpoint(endpoint),
        attempts: counters.attempts,
        served: counters.served,
        failures: { ...counters.failures },
        ...(counters.lastFailure === undefined
          ? {}
          : { lastFailure: counters.lastFailure }),
        setAsideForMs: Math.max(0, until - now),
        active: active.has(endpoint),
      };
    });
  }

  /**
   * The pool as text: one line per endpoint of the chain, in the order of
   * its definition, with each URL as its definition writes it, so with the
   * placeholder where a credential goes; a part of a path that has the
   * length of a credential is an ellipsis, since an endpoint that declares
   * none can still carry one.
   */
  describe(): string {
    return this.chain.endpoints
      .map((endpoint) => {
        const placed =
          credentialPlacementOf(endpoint) === undefined
            ? ""
            : ` (${describePlacement(this.chain, endpoint)})`;
        return `${endpoint.provider} [${endpoint.tier}] ${describedUrl(endpoint.url)}${placed}: ${endpoint.limit}`;
      })
      .join("\n");
  }

  /** Serves one JSON-RPC call: the body of the `FetchLike` the client is built over. */
  private async serve(init: CallInit): Promise<CallResponse> {
    const callSignal = init.signal;
    const startedAt = Date.now();
    const deadline = startedAt + this.callTimeoutMs;
    const method = methodOf(init.body);
    const active = this.activeEndpoints();

    if (callSignal.aborted) {
      throw this.callError(
        "the call was aborted before an endpoint was tried",
        active,
        method,
        true,
      );
    }
    if (active.length === 0) {
      throw this.noActiveEndpointError(method);
    }

    // What the call has met: the endpoints it tried, and those of them
    // that said they cannot answer the method.
    const tried = new Set<RpcEndpoint>();
    const unsupported = new Set<RpcEndpoint>();
    let lastUnsupported:
      | {
          status: number;
          text: string;
          provider: string;
        }
      | undefined;
    let attemptsOfRound = 0;

    for (;;) {
      if (callSignal.aborted) {
        throw this.callError(
          "the call was aborted before an endpoint served it",
          active,
          method,
          true,
        );
      }
      const now = Date.now();
      if (now >= deadline) {
        throw this.callError(
          `the time of the call (${this.callTimeoutMs} ms) ran out`,
          active,
          method,
        );
      }
      const next = active.find(
        ({ endpoint }) => !((this.setAsideBy.get(endpoint)?.until ?? 0) > now),
      );
      if (next === undefined) {
        if (
          attemptsOfRound > 0 &&
          tried.size === active.length &&
          unsupported.size === active.length
        ) {
          // Every endpoint of the pool was asked in this call, and each
          // said it cannot answer the method. That is the answer of the
          // network to the request: it goes back as it is, and the caller
          // is not left with a failure of transport. An endpoint that was
          // not asked, because an earlier call set it aside, keeps the
          // call on the rule below: its answer is still to be had.
          const last = lastUnsupported as {
            status: number;
            text: string;
            provider: string;
          };
          this.lastServed = last.provider;
          return answerOf(last);
        }
        attemptsOfRound = 0;
        const earliest = Math.min(
          ...active.map(
            ({ endpoint }) => this.setAsideBy.get(endpoint)?.until ?? now,
          ),
        );
        if (earliest > deadline) {
          throw this.callError(
            `every endpoint is set aside, and the wait of ${earliest - now} ms for the earliest one does not fit in the ${deadline - now} ms that remain`,
            active,
            method,
          );
        }
        const slept = await this.sleep(earliest - now, callSignal);
        if (!slept) {
          throw this.callError(
            "the call was aborted while every endpoint was set aside",
            active,
            method,
            true,
          );
        }
        continue;
      }

      attemptsOfRound += 1;
      tried.add(next.endpoint);
      const result = await this.attempt(next, init, callSignal, deadline);
      if (result.outcome === "served") {
        return answerOf(result);
      }
      if (result.outcome === "aborted") {
        throw this.callError(
          "the call was aborted before an endpoint served it",
          active,
          method,
          true,
        );
      }
      if (result.outcome === "unsupported") {
        unsupported.add(next.endpoint);
        lastUnsupported = {
          status: result.status,
          text: result.text,
          provider: next.endpoint.provider,
        };
      }
      this.tellOfFailover(next, active, method);
    }
  }

  /** Tells the listener of a call that changed endpoint: the endpoint it left, how the endpoint failed, and where the call goes next. */
  private tellOfFailover(
    left: ActiveEndpoint,
    active: readonly ActiveEndpoint[],
    method: string,
  ): void {
    if (this.onFailover === undefined) {
      return;
    }
    const now = Date.now();
    const following = active.find(
      ({ endpoint }) =>
        endpoint !== left.endpoint &&
        !((this.setAsideBy.get(endpoint)?.until ?? 0) > now),
    );
    try {
      this.onFailover({
        chain: this.chainName,
        method,
        ...this.lastFailureOf(left.endpoint),
        next: following === undefined ? undefined : following.endpoint.provider,
      });
    } catch {
      // What a listener does with the event is its own: a call goes on.
    }
  }

  /** The error of a call that no endpoint served: it names every endpoint of the pool with its last failure. */
  private callError(
    message: string,
    active: readonly ActiveEndpoint[],
    method: string,
    aborted = false,
  ): RpcPoolError {
    return new RpcPoolError(
      `${message} (chain "${this.chainName}", method ${method})`,
      active.map(({ endpoint }) => this.lastFailureOf(endpoint)),
      aborted,
    );
  }

  private lastFailureOf(endpoint: RpcEndpoint): EndpointFailure {
    const recorded = this.setAsideBy.get(endpoint)?.failure;
    return (
      recorded ?? {
        provider: endpoint.provider,
        tier: endpoint.tier,
        host: hostOfEndpoint(endpoint),
        kind: "unavailable",
        detail: "not tried",
        at: Date.now(),
      }
    );
  }

  /** The error of a pool that has no endpoint: it names the variables that would make one with an account active. */
  private noActiveEndpointError(method: string): RpcPoolError {
    const waiting = this.chain.endpoints
      .filter(
        (endpoint) =>
          endpoint.tier === "account" &&
          (this.only === undefined || this.only === "account"),
      )
      .map((endpoint) => ({
        provider: endpoint.provider,
        tier: endpoint.tier,
        host: hostOfEndpoint(endpoint),
        kind: "unavailable" as const,
        detail: `not active: the variable ${String(credentialVariableOf(this.chain, endpoint))} is not set`,
        at: Date.now(),
      }));
    return new RpcPoolError(
      `no endpoint of the chain "${this.chainName}" is active${
        this.only === undefined ? "" : ` in the tier "${this.only}"`
      } (method ${method})`,
      waiting,
    );
  }

  /** Waits for a while, or until the signal is aborted; whether the whole while passed. */
  private sleep(ms: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((done) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        done(false);
      };
      const timer = setTimeout(
        () => {
          signal.removeEventListener("abort", onAbort);
          done(true);
        },
        Math.max(0, ms),
      );
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort);
    });
  }

  /** Sends the call to one endpoint, once, with at most the time of an attempt and never more than what remains of the call. */
  private async attempt(
    entry: ActiveEndpoint,
    init: CallInit,
    callSignal: AbortSignal,
    deadline: number,
  ): Promise<AttemptResult> {
    const { endpoint, credential } = entry;
    const scrub = scrubber(credential);
    const counters = this.countersBy.get(endpoint) as Counters;
    const budgetMs = Math.max(
      1,
      Math.floor(Math.min(this.attemptTimeoutMs, deadline - Date.now())),
    );
    counters.attempts += 1;

    const attemptAbort = new AbortController();
    const onAbort = (): void => attemptAbort.abort(callSignal.reason);
    callSignal.addEventListener("abort", onAbort);
    const timer = setTimeout(() => attemptAbort.abort(), budgetMs);
    try {
      const response = await this.fetchImpl(
        resolveUrl(endpoint.url, credential),
        {
          method: init.method,
          headers: requestHeaders(
            init.headers,
            endpoint,
            credential,
            this.userAgent,
          ),
          body: init.body,
          signal: attemptAbort.signal,
          redirect: "error",
        },
      );
      const text = await response.text();
      const verdict = classifyAnswer(
        response.status,
        text,
        response.headers,
        Date.now(),
        scrub,
      );
      if (verdict.kind === undefined) {
        counters.served += 1;
        this.lastServed = endpoint.provider;
        return { outcome: "served", status: response.status, text };
      }
      this.setAside(entry, verdict.kind, verdict.detail, verdict.retryAfterMs);
      return verdict.kind === "unsupported"
        ? { outcome: "unsupported", status: response.status, text }
        : { outcome: "failed" };
    } catch (error) {
      if (callSignal.aborted) {
        return { outcome: "aborted" };
      }
      this.setAside(
        entry,
        "unavailable",
        attemptAbort.signal.aborted
          ? `the attempt timed out after ${budgetMs} ms`
          : describeTransportError(error, scrub),
        undefined,
      );
      return { outcome: "failed" };
    } finally {
      clearTimeout(timer);
      callSignal.removeEventListener("abort", onAbort);
    }
  }

  /** Sets an endpoint aside after a failure: for as long as the kind of the failure asks, or as long as the endpoint asked. */
  private setAside(
    entry: ActiveEndpoint,
    kind: RpcFailureKind,
    detail: string,
    retryAfter: number | undefined,
  ): void {
    const { endpoint } = entry;
    const defaultMs =
      kind === "limit"
        ? this.limitCooldownMs
        : kind === "unavailable"
          ? this.unavailableCooldownMs
          : this.unsupportedCooldownMs;
    const waitMs =
      retryAfter !== undefined && Number.isFinite(retryAfter)
        ? Math.max(MIN_RETRY_AFTER_MS, retryAfter)
        : defaultMs;
    const failure: EndpointFailure = {
      provider: endpoint.provider,
      tier: endpoint.tier,
      host: hostOfEndpoint(endpoint),
      kind,
      detail,
      at: Date.now(),
    };
    this.setAsideBy.set(endpoint, { until: Date.now() + waitMs, failure });
    const counters = this.countersBy.get(endpoint) as Counters;
    counters.failures[kind] += 1;
    counters.lastFailure = failure;
  }
}

/** The response a caller of the pool gets for the answer of an endpoint: the answer as the endpoint gave it. */
function answerOf(answer: { status: number; text: string }): CallResponse {
  return {
    ok: answer.status >= 200 && answer.status < 300,
    status: answer.status,
    text: async () => answer.text,
  };
}

/** A pool over the endpoints of the chain of a name. */
export function poolForChain(
  name: string,
  options: RpcPoolOptions = {},
): RpcPool {
  return new RpcPool(chainNamed(name), options);
}

/**
 * A `JsonRpcClient` over the pool of the chain of a name: the client
 * sends its calls to the pool, and the pool sends each one to an endpoint.
 *
 * @param name - The name of the chain in the registry.
 * @param options - Those of the pool, and `timeoutMs`, the timeout of a call of the client.
 */
export function clientForChain(
  name: string,
  options: ClientForChainOptions = {},
): JsonRpcClient {
  const { timeoutMs, ...poolOptions } = options;
  const pool = poolForChain(name, { callTimeoutMs: timeoutMs, ...poolOptions });
  return new JsonRpcClient({
    url: pool.url,
    fetchImpl: pool.fetch,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}
