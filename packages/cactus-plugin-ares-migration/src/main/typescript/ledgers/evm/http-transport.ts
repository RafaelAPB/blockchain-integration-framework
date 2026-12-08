/*
 * The transport of the requests to a node over the http module of Node: a
 * connection kept open from one request to the next, and nothing else
 * around a request. It stands where the client of a node takes a fetch
 * (FetchLike in json-rpc-client.ts), so that a client sends what it sends
 * and reads of the answer what it reads, whatever carries the request.
 *
 * It costs about a third of what the global fetch costs for the same
 * request to a local node: fetch wraps every request in the objects of its
 * own interface, and here the request is written on the connection as it
 * is. Nothing of what the node answers is interpreted: the status and the
 * text are handed over as they came.
 *
 * A connection back from a request waits for the next one. While it waits
 * it holds nothing: not the process, which ends though the node still
 * runs, and not its place on the node for ever, as it is closed after the
 * time a connection of fetch waits (IDLE_CONNECTION_MS) unless a request
 * takes it before. A request ends by the signal of the caller, as it does
 * for fetch.
 */

import { EventEmitter } from "events";
import { Agent, request as httpRequest } from "http";
import { Agent as SecureAgent, request as secureRequest } from "https";
import type { Socket } from "net";

/** A request as the client hands it to its transport: what a POST carries, and the signal that ends it. */
export interface TransportRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

/** What a transport answers: whether the request went through, with which status, and the text of the answer. */
export interface TransportAnswer {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

/** Carries the requests of one client, to the address the client was made for. */
export type Transport = (request: TransportRequest) => Promise<TransportAnswer>;

/** How long a connection waits for a next request, in milliseconds, before it is closed. */
const IDLE_CONNECTION_MS = 4_000;

/** How many connections wait at most for a next request: the rest are closed as they come back. */
const IDLE_CONNECTIONS = 8;

/**
 * A connection back from a request: it holds neither the process nor its
 * place on the node while nothing takes it. The head of the next request
 * is the first thing written on a connection that is taken again, and that
 * is where it is taken back.
 */
function released(socket: Socket): void {
  const idle = setTimeout(() => socket.destroy(), IDLE_CONNECTION_MS);
  idle.unref();
  socket.unref();
  const write = socket.write;
  const taken = (...args: unknown[]): boolean => {
    clearTimeout(idle);
    socket.ref();
    socket.write = write;
    return Reflect.apply(write, socket, args) as boolean;
  };
  socket.write = taken as unknown as Socket["write"];
}

/** The pool of the connections to a node that speaks http or https. */
function agentOf(secure: boolean): Agent {
  const agent = secure
    ? new SecureAgent({ keepAlive: true, maxFreeSockets: IDLE_CONNECTIONS })
    : new Agent({ keepAlive: true, maxFreeSockets: IDLE_CONNECTIONS });
  // An agent is an emitter, as the types of every version of Node do not say.
  (agent as unknown as EventEmitter).on("free", released);
  return agent;
}

/** The error a request ended with: the one the node or the connection raised, or the reason the caller stopped it. */
function failureOf(error: Error, signal: AbortSignal): Error {
  if (!signal.aborted) {
    return error;
  }
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error(String(reason));
}

/** The transports made so far, by the address of the node they reach. */
const transports = new Map<string, Transport>();

/**
 * The transport that carries the requests to the node at the address, over
 * http or https. One transport for an address, whoever asks: every client
 * of the node shares its connections. Null for an address that speaks
 * another protocol, which fetch carries as before.
 */
export function httpTransportOf(url: string): Transport | null {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  const secure = target.protocol === "https:";
  if (!secure && target.protocol !== "http:") {
    return null;
  }
  const known = transports.get(url);
  if (known !== undefined) {
    return known;
  }
  const agent = agentOf(secure);
  const request = secure ? secureRequest : httpRequest;
  const address = {
    // The brackets of an address of IPv6 are not part of the name.
    host: target.hostname.replace(/^\[|\]$/g, ""),
    port: target.port === "" ? undefined : Number(target.port),
    path: `${target.pathname}${target.search}`,
  };
  const transport: Transport = (message) =>
    new Promise((resolve, reject) => {
      const failed = (error: Error): void =>
        reject(failureOf(error, message.signal));
      const sent = request(
        {
          ...address,
          method: message.method,
          agent,
          headers: {
            ...message.headers,
            "content-length": String(Buffer.byteLength(message.body)),
          },
          signal: message.signal,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("error", failed);
          response.on("aborted", () =>
            failed(
              new Error(
                "the node closed the connection before its answer was complete",
              ),
            ),
          );
          response.on("end", () => {
            const status = response.statusCode ?? 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              text: async () => Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      sent.on("error", failed);
      sent.end(message.body);
    });
  transports.set(url, transport);
  return transport;
}
