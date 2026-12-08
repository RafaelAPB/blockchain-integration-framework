/*
 * A relay for a node that forks. A node that forks takes one URL to fork
 * from, and cannot fail over by itself: when the endpoint behind that URL
 * rate-limits, the node fails. The relay listens on the loopback interface
 * only, and forwards every request it receives to the pool of a chain, so
 * that the node forks through the pool and the pool changes endpoint.
 *
 * A request is forwarded as it came and its answer goes back as it came:
 * the relay reads a request only to tell one request from a batch, and to
 * answer with a JSON-RPC error when no endpoint served it. It is a server
 * in the foreground of whoever runs it: it has no daemon and no background
 * start, and it prints its statistics when it is stopped.
 */

import { createServer, IncomingMessage, Server, ServerResponse } from "http";

import { ChainDefinition } from "./chain-definition";
import { chainNamed } from "./chain-registry";
import {
  EndpointStatistics,
  RpcFailoverEvent,
  RpcPool,
  RpcPoolError,
  RpcPoolOptions,
} from "./rpc-pool";

/** The interface the relay listens on, and the only one: the loopback. */
export const RELAY_HOST = "127.0.0.1";

/** The port the relay listens on when none is given. */
export const DEFAULT_RELAY_PORT = 8546;

/** The chain whose pool serves the relay when none is named. */
export const DEFAULT_RELAY_NETWORK = "ethereum";

/** The time one forwarded request gets when none is given: the time a node that forks waits for an answer before it gives up. */
export const DEFAULT_RELAY_TIMEOUT_MS = 45_000;

/** The code of the JSON-RPC error the relay answers with when no endpoint served a request. */
export const RELAY_ERROR_CODE = -32000;

export interface RpcRelayOptions {
  /** The port to listen on; 8546 when omitted, and any free port for zero. */
  readonly port?: number;
  /** The name of the chain in the registry whose pool serves the relay; "ethereum" when omitted. */
  readonly network?: string;
  /** Those of the pool: the order of the tiers, the reader of credentials, the fetch, and `onFailover`, told of each request that changes endpoint. */
  readonly poolOptions?: RpcPoolOptions;
  /** The time one forwarded request gets; 45 seconds when omitted. */
  readonly timeoutMs?: number;
}

/** A relay that listens: it forwards requests until it is closed. */
export interface RpcRelay {
  /** The name of the chain whose pool serves the relay. */
  readonly chain: string;
  /** The port the relay listens on. */
  readonly port: number;
  /** The URL a node that forks is given. */
  readonly url: string;
  /** What every endpoint of the chain did since the relay started. */
  statistics(): readonly EndpointStatistics[];
  /** Stops listening and ends the connections that are open. */
  close(): Promise<void>;
}

/** The arguments of the command. */
export interface RelayArguments {
  readonly port: number;
  readonly network: string;
  readonly order: "public-first" | "account-first";
}

/**
 * Reads the arguments of the command: `--port <n>`, `--network <name>`
 * and `--order public-first|account-first`, each also as `--name=value`.
 * Throws an `Error` naming the argument when one is unknown or has no
 * usable value.
 */
export function parseRelayArguments(argv: readonly string[]): RelayArguments {
  let port: number | undefined;
  let network = DEFAULT_RELAY_NETWORK;
  let order: "public-first" | "account-first" = "public-first";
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
    if (name === "--port") {
      const text = value();
      const number = Number(text);
      if (!Number.isInteger(number) || number < 0 || number > 65535) {
        throw new Error(
          `--port must be an integer from 0 to 65535 (got "${text}")`,
        );
      }
      port = number;
    } else if (name === "--network") {
      network = value();
    } else if (name === "--order") {
      const text = value();
      if (text !== "public-first" && text !== "account-first") {
        throw new Error(
          `--order must be public-first or account-first (got "${text}")`,
        );
      }
      order = text;
    } else {
      throw new Error(`unknown argument ${argument}`);
    }
  }
  return { port: port ?? DEFAULT_RELAY_PORT, network, order };
}

/** One line per request that changed endpoint: the provider it left, how the endpoint failed, and the provider it goes to. */
export function formatFailover(event: RpcFailoverEvent): string {
  const target =
    event.next === undefined
      ? "no endpoint left before a cooldown"
      : event.next;
  return `failover on ${event.chain}: ${event.provider} [${event.tier}] ${event.host} ${event.kind} (${event.detail}) -> ${target} (${event.method})`;
}

/** The statistics of the endpoints as a markdown table, in the order of the definition of the chain. */
export function formatStatistics(
  statistics: readonly EndpointStatistics[],
): string {
  const lines = [
    "| Provider | Tier | Host | Attempts | Served | Limit | Unavailable | Unsupported | Set aside (ms) |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...statistics.map(
      (entry) =>
        `| ${entry.provider} | ${entry.tier} | ${entry.host} | ${entry.attempts} | ${entry.served} | ${entry.failures.limit} | ${entry.failures.unavailable} | ${entry.failures.unsupported} | ${entry.setAsideForMs} |`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/** The body of a request, as text. */
async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The id of a JSON-RPC request, or null when the body is not one: what an error that is nobody's answer carries. */
function idOf(request: unknown): unknown {
  return typeof request === "object" && request !== null
    ? (request as { id?: unknown }).id ?? null
    : null;
}

/** The answer the relay gives when no endpoint served a request. */
function unservedError(request: unknown, message: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: idOf(request),
    error: { code: RELAY_ERROR_CODE, message },
  });
}

/** Answers one forwarded request: the status and the body of the endpoint, or an error of the relay. */
interface Forwarded {
  readonly status: number;
  readonly text: string;
}

/**
 * Starts the relay: it listens on the loopback interface, on the port
 * given or on any free port for zero, and forwards every request to the
 * pool of the chain. A node that forks is given {@link RpcRelay.url}.
 *
 * @param options - The port, the chain, the options of the pool, and the time of a request.
 * @returns The relay, listening.
 */
export async function startRpcRelay(
  options: RpcRelayOptions = {},
): Promise<RpcRelay> {
  const network = options.network ?? DEFAULT_RELAY_NETWORK;
  const chain: ChainDefinition = chainNamed(network);
  const timeoutMs = options.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS;
  const pool = new RpcPool(chain, {
    callTimeoutMs: timeoutMs,
    ...options.poolOptions,
  });

  const forward = async (
    body: string,
    signal: AbortSignal,
  ): Promise<Forwarded> => {
    try {
      const response = await pool.fetch(pool.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal,
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      const message =
        error instanceof RpcPoolError
          ? error.message
          : `the relay could not forward the request: ${error instanceof Error ? error.message : String(error)}`;
      return { status: 502, text: unservedError(JSON.parse(body), message) };
    }
  };

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    if (request.method !== "POST") {
      response.writeHead(405, { "Content-Type": "application/json" });
      response.end(
        unservedError(null, "the relay forwards a POST of a JSON-RPC request"),
      );
      return;
    }
    const body = await bodyOf(request);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message:
              "the relay forwards a JSON-RPC request: the body is not JSON",
          },
        }),
      );
      return;
    }

    // A request ends when the one that sent it stops waiting, or when its
    // time is over: the pool stops at once on either.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    response.on("close", () => abort.abort());
    try {
      const signal = abort.signal;
      const answer = Array.isArray(parsed)
        ? await forwardBatch(parsed, signal, forward)
        : await forward(body, signal);
      response.writeHead(answer.status, { "Content-Type": "application/json" });
      response.end(answer.text);
    } finally {
      clearTimeout(timer);
    }
  };

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
      }
      response.end(
        unservedError(
          null,
          `the relay failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    });
  });

  const port = options.port ?? DEFAULT_RELAY_PORT;
  await new Promise<void>((done, reject) => {
    const onError = (error: Error & { code?: string }): void => {
      reject(
        new Error(
          error.code === "EADDRINUSE"
            ? `port ${port} is already in use: pass --port`
            : `the relay could not listen on port ${port}: ${error.message}`,
        ),
      );
    };
    server.once("error", onError);
    server.listen(port, RELAY_HOST, () => {
      server.removeListener("error", onError);
      done();
    });
  });

  const address = server.address();
  const listened =
    typeof address === "object" && address !== null ? address.port : port;
  return {
    chain: chain.name,
    port: listened,
    url: `http://${RELAY_HOST}:${listened}`,
    statistics: () => pool.statistics(),
    close: () =>
      new Promise<void>((done, reject) => {
        server.close((error) => (error ? reject(error) : done()));
        // The connections a node keeps open would hold the server open.
        server.closeAllConnections();
      }),
  };
}

/** Forwards a batch one request at a time, and answers the array of the answers, each as the endpoint gave it. */
async function forwardBatch(
  batch: readonly unknown[],
  signal: AbortSignal,
  forward: (body: string, signal: AbortSignal) => Promise<Forwarded>,
): Promise<Forwarded> {
  const answers: unknown[] = [];
  let status = 200;
  for (const item of batch) {
    const answer = await forward(JSON.stringify(item), signal);
    if (answer.status !== 200) {
      status = answer.status;
    }
    try {
      answers.push(JSON.parse(answer.text));
    } catch {
      answers.push({
        jsonrpc: "2.0",
        id: idOf(item),
        error: {
          code: RELAY_ERROR_CODE,
          message: "the endpoint answered a body that is not JSON",
        },
      });
    }
  }
  return { status, text: JSON.stringify(answers) };
}
