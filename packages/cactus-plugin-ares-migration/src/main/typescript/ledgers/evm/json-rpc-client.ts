/*
 * A client of the JSON-RPC interface of an EVM node, as far as the target
 * ledger needs it: one request per call, over the fetch that Node provides,
 * with a timeout. The client is transport only; it knows no method and no
 * type, so that every method of the ledger adapter states what it sends
 * and what it expects back.
 */

import { bytesToHex } from "./hex";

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

export interface JsonRpcClientOptions {
  /** The URL of the node, e.g. http://127.0.0.1:8545. */
  readonly url: string;
  /** The fetch to use; the global one when omitted. */
  readonly fetchImpl?: FetchLike;
  /** The timeout of one call; 30 seconds when omitted. */
  readonly timeoutMs?: number;
}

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

export class JsonRpcClient {
  private readonly url: string;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly timeoutMs: number;
  private nextId = 1;

  constructor(options: JsonRpcClientOptions) {
    this.url = options.url;
    this.fetchImpl =
      options.fetchImpl ?? (globalThis as { fetch?: FetchLike }).fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (this.fetchImpl === undefined) {
      throw new JsonRpcError("json-rpc: no fetch is available");
    }
  }

  /**
   * Calls a method. The result is returned as the node gave it, as JSON;
   * the caller reads it with the types it expects.
   */
  async call<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    const fetchImpl = this.fetchImpl;
    if (fetchImpl === undefined) {
      throw new JsonRpcError("json-rpc: no fetch is available");
    }
    const id = this.nextId;
    this.nextId += 1;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    let status = 0;
    let text = "";
    try {
      const response = await fetchImpl(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = response.status;
      text = await response.text();
      if (!response.ok) {
        throw new JsonRpcError(
          `json-rpc: ${method} failed with HTTP ${status}: ${text.slice(0, 200)}`,
        );
      }
    } catch (error) {
      if (error instanceof JsonRpcError) {
        throw error;
      }
      throw new JsonRpcError(
        `json-rpc: ${method} could not reach ${this.url}: ${String(error)}`,
      );
    }
    return readEnvelope<T>(method, id, text);
  }
}

/** The result of a response, or the error it carries. */
function readEnvelope<T>(method: string, id: number, text: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new JsonRpcError(
      `json-rpc: ${method} returned a body that is not JSON: ${String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new JsonRpcError(`json-rpc: ${method} returned no object`);
  }
  const envelope = parsed as RpcEnvelope;
  if (envelope.id !== id) {
    throw new JsonRpcError(
      `json-rpc: ${method} answered for request ${String(envelope.id)}, not ${id}`,
    );
  }
  if (envelope.error !== undefined && envelope.error !== null) {
    const error = envelope.error as {
      code?: unknown;
      message?: unknown;
      data?: unknown;
    };
    throw new JsonRpcError(
      `json-rpc: ${method} failed: ${String(error.message)}`,
      typeof error.code === "number" ? error.code : null,
      error.data,
    );
  }
  if (!("result" in envelope)) {
    throw new JsonRpcError(
      `json-rpc: ${method} returned neither a result nor an error`,
    );
  }
  return envelope.result as T;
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
