/*
 * A client of the JSON-RPC interface of an EVM node, as far as the target
 * ledger needs it: one request per call, with a timeout; and a batch of
 * requests in one call when a caller holds many that depend on nothing
 * (callBatch). The client is transport only; it knows no method and no
 * type, so that every method of the ledger adapter states what it sends
 * and what it expects back.
 *
 * The requests travel through a fetch (FetchLike): the one a caller gives,
 * else the transport the options name. The global fetch of Node is the
 * default. The connections the http module of Node keeps open are the
 * other (transport "http", http-transport.ts): the same request to a
 * local node costs about a third there, and the scenario of an evaluation
 * on a node takes it for the clients it builds (eval-node-scenario.ts).
 *
 * The node answers the requests of one batch as it pleases, together or
 * in turn: a batch is for reads that depend on nothing, never for a write
 * and for what follows it. The answers are handed back in the order of the
 * requests, whatever the order the node answered in.
 */

import { bytesToHex } from "./hex";
import { httpTransportOf } from "./http-transport";

/** What the client needs from fetch; Node's global fetch has it. */
export type FetchLike = (
  url: string,
  init: Readonly<{
    method: string;
    headers: Readonly<Record<string, string>>;
    body: string;
    signal: AbortSignal;
  }>,
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}>;

/** How the requests of a client reach the node when the caller gives no fetch. */
export type JsonRpcTransport = "fetch" | "http";

export interface JsonRpcClientOptions {
  /** The URL of the node, e.g. http://127.0.0.1:8545. */
  readonly url: string;
  /** The fetch the requests go through, in place of the transport. */
  readonly fetchImpl?: FetchLike;
  /** The timeout of one call; 30 seconds when omitted. */
  readonly timeoutMs?: number;
  /**
   * How the requests reach the node when no fetch is given: through the
   * global fetch ("fetch", the default), or over the connections the http
   * module of Node keeps open ("http"). An address of another protocol
   * than http and https is reached through the global fetch either way.
   */
  readonly transport?: JsonRpcTransport;
}

/** One request of a batch. */
export interface JsonRpcRequest {
  readonly method: string;
  /** The parameters of the request; none when omitted. */
  readonly params?: readonly unknown[];
}

/** How many requests one call of a batch carries to the node, at most: a longer batch is cut in calls of this size. */
export const MAX_BATCH_SIZE = 100;

/** The error that a node returned for a request, or that the transport raised. */
export class JsonRpcError extends Error {
  constructor(
    message: string,
    /** The code of the JSON-RPC error, when the node answered with one. */
    readonly code: number | null = null,
    /** The additional data of the JSON-RPC error. */
    readonly data: unknown = undefined,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

interface RpcEnvelope {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** The fetch that carries the requests of a client: the one it was given, else the one its transport names. */
function fetchOf(options: JsonRpcClientOptions): FetchLike {
  if (options.fetchImpl !== undefined) {
    return options.fetchImpl;
  }
  if (options.transport === "http") {
    const transport = httpTransportOf(options.url);
    if (transport !== null) {
      return (_url, init) => transport(init);
    }
  }
  const globalFetch = (globalThis as { fetch?: FetchLike }).fetch;
  if (globalFetch === undefined) {
    throw new JsonRpcError("json-rpc: no fetch is available");
  }
  return globalFetch;
}

export class JsonRpcClient {
  private readonly url: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private nextId = 1;

  constructor(options: JsonRpcClientOptions) {
    this.url = options.url;
    this.fetchImpl = fetchOf(options);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Calls a method. The result is returned as the node gave it, as JSON;
   * the caller reads it with the types it expects.
   */
  async call<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const text = await this.post(
      method,
      JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    );
    return resultOf(method, id, parse(text, method) as RpcEnvelope) as T;
  }

  /**
   * Calls methods in batches: one request to the node for `size` of them
   * at most, in the order given, and the results in that order. The
   * requests of a batch are answered by the node as it pleases, together
   * or in turn, so each must stand on its own. The first answer that
   * carries an error, in the order of the requests, is the failure of the
   * call; an answer the node left out is one too. Nothing is sent for no
   * request.
   */
  async callBatch<T>(
    requests: readonly JsonRpcRequest[],
    size: number = MAX_BATCH_SIZE,
  ): Promise<T[]> {
    const perCall = Math.max(1, Math.min(size, MAX_BATCH_SIZE));
    const results: unknown[] = [];
    for (let at = 0; at < requests.length; at += perCall) {
      const count = Math.min(perCall, requests.length - at);
      const first = this.nextId;
      this.nextId += count;
      const batch: {
        jsonrpc: "2.0";
        id: number;
        method: string;
        params: readonly unknown[];
      }[] = [];
      for (let index = 0; index < count; index += 1) {
        const request = requests[at + index] as JsonRpcRequest;
        batch.push({
          jsonrpc: "2.0",
          id: first + index,
          method: request.method,
          params: request.params ?? [],
        });
      }
      const what = `a batch of ${count} requests`;
      const envelopes = parse(
        await this.post(what, JSON.stringify(batch)),
        what,
      );
      if (!Array.isArray(envelopes) || envelopes.length !== count) {
        throw new JsonRpcError(
          `json-rpc: the node answered ${Array.isArray(envelopes) ? envelopes.length : "no"} requests of ${what}`,
        );
      }
      const answered = new Map<number, RpcEnvelope>();
      for (const envelope of envelopes as RpcEnvelope[]) {
        if (typeof envelope.id === "number") {
          answered.set(envelope.id, envelope);
        }
      }
      for (let index = 0; index < count; index += 1) {
        const id = first + index;
        const request = requests[at + index] as JsonRpcRequest;
        const envelope = answered.get(id);
        if (envelope === undefined) {
          throw new JsonRpcError(
            `json-rpc: the node answered nothing for request ${id} of ${what} (${request.method})`,
          );
        }
        results.push(resultOf(request.method, id, envelope));
      }
    }
    return results as T[];
  }

  /** Sends one POST to the node and returns the text of its answer; a transport failure and a bad status are errors. */
  private async post(what: string, body: string): Promise<string> {
    let status = 0;
    let text = "";
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = response.status;
      text = await response.text();
      if (!response.ok) {
        throw new JsonRpcError(
          `json-rpc: ${what} failed with HTTP ${status}: ${text.slice(0, 200)}`,
        );
      }
    } catch (error) {
      if (error instanceof JsonRpcError) {
        throw error;
      }
      throw new JsonRpcError(
        `json-rpc: ${what} could not reach ${this.url}: ${String(error)}`,
      );
    }
    return text;
  }
}

/** The JSON of a body, whatever it holds; a body that is not JSON is an error. */
function parse(text: string, what: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new JsonRpcError(
      `json-rpc: ${what} returned a body that is not JSON: ${String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new JsonRpcError(`json-rpc: ${what} returned no object`);
  }
  return parsed;
}

/** The result an envelope carries for the request `id`, or the error it carries in its place. */
function resultOf(what: string, id: number, envelope: RpcEnvelope): unknown {
  if (envelope.id !== id) {
    throw new JsonRpcError(
      `json-rpc: ${what} answered for request ${String(envelope.id)}, not ${id}`,
    );
  }
  if (envelope.error !== undefined && envelope.error !== null) {
    const error = envelope.error as {
      code?: unknown;
      message?: unknown;
      data?: unknown;
    };
    throw new JsonRpcError(
      `json-rpc: ${what} failed: ${String(error.message)}`,
      typeof error.code === "number" ? error.code : null,
      error.data,
    );
  }
  if (!("result" in envelope)) {
    throw new JsonRpcError(
      `json-rpc: ${what} returned neither a result nor an error`,
    );
  }
  return envelope.result;
}

/** A quantity that the node returned, as a bigint. */
export function quantityOf(result: unknown, what: string): bigint {
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]+$/.test(result)) {
    throw new JsonRpcError(
      `json-rpc: expected a quantity for ${what}, got ${String(result)}`,
    );
  }
  return BigInt(result);
}

/** Bytes that the node returned, as bytes. */
export function bytesOf(result: unknown, what: string): Uint8Array {
  if (
    typeof result !== "string" ||
    !/^0x[0-9a-fA-F]*$/.test(result) ||
    result.length % 2 !== 0
  ) {
    throw new JsonRpcError(
      `json-rpc: expected bytes for ${what}, got ${String(result)}`,
    );
  }
  return new Uint8Array(Buffer.from(result.slice(2), "hex"));
}

/** A quantity as the node takes it in the parameters of a call. */
export function quantityParam(value: bigint): string {
  if (value < 0n) {
    throw new JsonRpcError(`json-rpc: negative quantity ${value}`);
  }
  return `0x${value.toString(16)}`;
}

/** Bytes as the node takes them in the parameters of a call. */
export function bytesParam(bytes: Uint8Array): string {
  return bytesToHex(bytes);
}
