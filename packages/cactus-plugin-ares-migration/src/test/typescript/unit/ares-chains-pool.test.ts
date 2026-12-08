/*
 * A pool of RPC endpoints over a local node: the order of the endpoints,
 * every answer that makes a call change endpoint and every answer that
 * must not, the cooldowns, the time of an attempt and of a call, the place
 * and the redaction of a credential; and on top of the pool, the client,
 * the check and the relay. The node is an HTTP server on the loopback
 * interface, on a free port: no public endpoint is ever reached.
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { createServer, IncomingHttpHeaders, Server } from "http";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";

import {
  ChainDefinition,
  ChainDefinitionError,
  validateChainDefinition,
} from "../../../main/typescript/chains/chain-definition";
import {
  chainCheckExitCode,
  checkChainEndpoints,
  DEPOSIT_CONTRACT,
  formatChainCheck,
  parseCheckArguments,
} from "../../../main/typescript/chains/check-rpc";
import { loadChains } from "../../../main/typescript/chains/chain-registry";
import {
  formatFailover,
  formatStatistics,
  parseRelayArguments,
  RpcRelay,
  startRpcRelay,
} from "../../../main/typescript/chains/rpc-relay";
import {
  classifyAnswer,
  classifyRpcError,
  clientForChain,
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_LIMIT_COOLDOWN_MS,
  DEFAULT_UNAVAILABLE_COOLDOWN_MS,
  DEFAULT_UNSUPPORTED_COOLDOWN_MS,
  describeTransportError,
  LIMIT_MESSAGE_PATTERNS,
  manifestVersionFrom,
  MIN_RETRY_AFTER_MS,
  PoolFetch,
  PoolRequestInit,
  redactCredential,
  retryAfterMs,
  RpcFailoverEvent,
  RpcPool,
  RpcPoolError,
  RpcPoolOptions,
  UNSUPPORTED_MESSAGE_PATTERNS,
} from "../../../main/typescript/chains/rpc-pool";
import { JsonRpcClient } from "../../../main/typescript/ledgers/evm/json-rpc-client";

/** What the local node saw: one request. */
interface Seen {
  readonly path: string;
  readonly method: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly request: { id?: unknown; method?: string; params?: unknown[] };
}

/** How the local node answers one endpoint. */
interface Reply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly delayMs?: number;
  /** Closes the connection instead of answering. */
  readonly reset?: boolean;
}

type Behavior = (seen: Seen) => Reply | Promise<Reply>;

interface LocalNode {
  readonly origin: string;
  readonly port: number;
  url(path: string): string;
  /** Makes an endpoint answer in a given way from now on. */
  on(path: string, behavior: Behavior): void;
  /** Puts every endpoint back to answering as a correct node. */
  off(path: string): void;
  seen(path: string): readonly Seen[];
  /** Forgets every request seen and every way of answering, so that a test starts from a correct node. */
  forget(): void;
  close(): Promise<void>;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

/** What a correct node answers to the reads a check makes. */
function nodeAnswer(seen: Seen): string {
  const answers: Record<string, unknown> = {
    eth_chainId: "0x1",
    eth_blockNumber: "0x10",
    eth_getCode: "0x6080604052",
    eth_getStorageAt: `0x${"11".repeat(32)}`,
    eth_call: `0x${"22".repeat(32)}`,
  };
  const method = seen.request.method ?? "";
  return JSON.stringify({
    jsonrpc: "2.0",
    id: seen.request.id,
    result: method in answers ? answers[method] : `answer of ${method}`,
  });
}

/** Starts the local node. */
async function startNode(): Promise<LocalNode> {
  const behaviors = new Map<string, Behavior>();
  const records: Seen[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1")
          .pathname;
        let parsed: Seen["request"] = {};
        try {
          parsed = JSON.parse(body) as Seen["request"];
        } catch {
          // A body that is not JSON is answered as the node would.
        }
        const seen: Seen = {
          path: pathname,
          method: request.method ?? "",
          headers: request.headers,
          body,
          request: parsed,
        };
        records.push(seen);
        const behavior = behaviors.get(pathname);
        const reply = behavior === undefined ? {} : await behavior(seen);
        if (reply.delayMs !== undefined) {
          await new Promise<void>((done) => {
            const timer = setTimeout(() => {
              timers.delete(timer);
              done();
            }, reply.delayMs);
            timers.add(timer);
          });
        }
        if (reply.reset) {
          request.socket.destroy();
          return;
        }
        response.writeHead(reply.status ?? 200, {
          "Content-Type": "application/json",
          ...reply.headers,
        });
        response.end(reply.body ?? nodeAnswer(seen));
      })().catch(() => {
        response.destroy();
      });
    });
  });
  // A TLS hello to a server that speaks plain HTTP is one of the reads.
  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      done({
        origin: `http://127.0.0.1:${port}`,
        port,
        url: (path) => `http://127.0.0.1:${port}${path}`,
        on: (path, behavior) => {
          behaviors.set(path, behavior);
        },
        off: (path) => {
          behaviors.delete(path);
        },
        seen: (path) => records.filter((record) => record.path === path),
        forget: () => {
          records.length = 0;
          behaviors.clear();
        },
        close: () =>
          new Promise<void>((resolve, reject) => {
            for (const timer of timers) {
              clearTimeout(timer);
            }
            server.close((error) => (error ? reject(error) : resolve()));
            server.closeAllConnections();
          }),
      });
    });
  });
}

const rpcError =
  (
    code: number | string,
    message: string,
    status = 200,
    headers?: Record<string, string>,
  ): Behavior =>
  (seen) => ({
    status,
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: seen.request.id,
      error: { code, message },
    }),
  });

/** The answer of a provider that rate-limits, as 1RPC answered it: the status, the code and the message. */
const limited =
  (status = 429, headers?: Record<string, string>): Behavior =>
  (seen) => ({
    status,
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: seen.request.id,
      error: {
        code: -32005,
        message: "You have reached the maximum API usage limit",
      },
    }),
  });

const html =
  (status: number, text: string): Behavior =>
  () => ({
    status,
    headers: { "Content-Type": "text/html" },
    body: `<html>${text}</html>`,
  });

const redirect =
  (status: number, location: string): Behavior =>
  () => ({ status, headers: { Location: location }, body: "" });

const slow =
  (ms: number): Behavior =>
  () => ({ delayMs: ms });

const cut = (): Behavior => () => ({ reset: true });

const providerOf = (path: string): string => path.replace(/\W/g, "");

/** A chain of public endpoints on the local node. */
function publicChain(
  node: LocalNode,
  paths: readonly string[],
): ChainDefinition {
  return {
    name: "local",
    network: { id: "LOCAL", ledgerType: "ETHEREUM" },
    chainId: 1,
    kind: "local",
    endpoints: paths.map((path) => ({
      provider: providerOf(path),
      tier: "public" as const,
      url: node.url(path),
      limit: "None.",
    })),
  };
}

/** A reader of credentials that holds nothing. */
const none = (): undefined => undefined;

/** The chain with another URL for the endpoint at a position: a port nothing listens on, or a scheme the node does not speak. */
function withUrlAt(
  chain: ChainDefinition,
  index: number,
  url: string,
): ChainDefinition {
  return {
    ...chain,
    endpoints: chain.endpoints.map((endpoint, at) =>
      at === index ? { ...endpoint, url } : endpoint,
    ),
  };
}

/** A value a test variable holds as a credential: no real one, and found at a glance in any text. */
const HELD = "held-value-0f1e2d3c";
const HEADER_HELD = "header-held-value-5a6b7c8d";

/** A chain with two public endpoints and two with an account: the credential in the path, and in a header. */
function chainWithAccounts(): ChainDefinition {
  const base = publicChain(node, ["/a", "/b"]);
  return {
    ...base,
    endpoints: [
      ...base.endpoints,
      {
        provider: "Keyed",
        tier: "account",
        url: node.url("/k/{credential}"),
        credentialEnv: "TEST_KEY",
        limit: "A free plan.",
      },
      {
        provider: "ByHeader",
        tier: "account",
        url: node.url("/h"),
        credentialEnv: "TEST_HEADER_KEY",
        credentialHeader: {
          name: "Authorization",
          value: "Bearer {credential}",
        },
        limit: "A free plan.",
      },
    ],
  };
}

/** A reader of credentials that holds what the map names. */
const readerOf =
  (variables: Readonly<Record<string, string | undefined>>) =>
  (variable: string): string | undefined =>
    variables[variable];

interface Answer {
  readonly status: number;
  readonly text: string;
}

/** Makes one call through a pool, as a client does. */
async function callThrough(
  pool: RpcPool,
  method = "eth_blockNumber",
  signal: AbortSignal = new AbortController().signal,
): Promise<Answer> {
  const response = await pool.fetch(pool.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
    signal,
  });
  return { status: response.status, text: await response.text() };
}

const resultOf = (answer: Answer): unknown =>
  (JSON.parse(answer.text) as { result?: unknown }).result;

/** The refusal of a call, as the pool raises it; fails the test when the call was served. */
async function refusalOf(run: () => Promise<unknown>): Promise<RpcPoolError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(RpcPoolError);
    return error as RpcPoolError;
  }
  throw new Error("the call should have been refused");
}

let node: LocalNode;
let closedPort: number;

beforeAll(async () => {
  node = await startNode();
  const probe = createServer();
  closedPort = await new Promise((done) => {
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });
});

beforeEach(() => {
  node.forget();
});

afterEach(() => {
  loadChains();
});

describe("the order of the endpoints", () => {
  const names = (pool: RpcPool): string[] =>
    pool.endpointsInOrder().map((endpoint) => endpoint.provider);

  it("is the order of the definition, with the public endpoints only, when no variable is set", () => {
    const pool = new RpcPool(chainWithAccounts(), { credentialReader: none });
    expect(names(pool)).toEqual(["a", "b"]);
    expect(pool.url).toBe("rpc-pool://local");
    expect(pool.chainName).toBe("local");
    expect(pool.lastEndpoint()).toBeUndefined();
  });

  it("puts the endpoints with an account after the public ones, once their variables are set", () => {
    const pool = new RpcPool(chainWithAccounts(), {
      credentialReader: readerOf({
        TEST_KEY: HELD,
        TEST_HEADER_KEY: HEADER_HELD,
      }),
    });
    expect(names(pool)).toEqual(["a", "b", "Keyed", "ByHeader"]);
  });

  it("reverses the two groups when the order is account-first", () => {
    const set = readerOf({ TEST_KEY: HELD, TEST_HEADER_KEY: HEADER_HELD });
    expect(
      names(
        new RpcPool(chainWithAccounts(), {
          order: "account-first",
          credentialReader: set,
        }),
      ),
    ).toEqual(["Keyed", "ByHeader", "a", "b"]);
    expect(
      names(
        new RpcPool(chainWithAccounts(), {
          order: "account-first",
          credentialReader: none,
        }),
      ),
    ).toEqual(["a", "b"]);
  });

  it("narrows the pool to one tier", () => {
    const set = readerOf({ TEST_KEY: HELD });
    expect(
      names(
        new RpcPool(chainWithAccounts(), {
          only: "public",
          credentialReader: set,
        }),
      ),
    ).toEqual(["a", "b"]);
    expect(
      names(
        new RpcPool(chainWithAccounts(), {
          only: "account",
          credentialReader: set,
        }),
      ),
    ).toEqual(["Keyed"]);
  });

  it("reads the variables at the time of each call, so that one set later is used", () => {
    const variables: Record<string, string | undefined> = {};
    const pool = new RpcPool(chainWithAccounts(), {
      credentialReader: readerOf(variables),
    });
    expect(names(pool)).toEqual(["a", "b"]);
    variables.TEST_KEY = HELD;
    expect(names(pool)).toEqual(["a", "b", "Keyed"]);
    // A blank value holds no credential.
    variables.TEST_KEY = "   ";
    expect(names(pool)).toEqual(["a", "b"]);
  });

  it("reads a credential from the variable the chain names, not the one the endpoint names", () => {
    const asked: string[] = [];
    const pool = new RpcPool(
      { ...chainWithAccounts(), credentials: { TEST_KEY: "OTHER_VARIABLE" } },
      {
        credentialReader: (variable) => {
          asked.push(variable);
          return variable === "OTHER_VARIABLE" ? HELD : undefined;
        },
      },
    );
    expect(names(pool)).toEqual(["a", "b", "Keyed"]);
    // Every endpoint with an account is asked for its variable; only the
    // one the chain renames is asked for the other name.
    expect(asked).toEqual(["OTHER_VARIABLE", "TEST_HEADER_KEY"]);
  });

  it("names the variables that would make an endpoint active, when none is", async () => {
    const pool = new RpcPool(chainWithAccounts(), {
      only: "account",
      credentialReader: none,
    });
    const refusal = await refusalOf(() => callThrough(pool));
    expect(refusal.message).toContain(
      'no endpoint of the chain "local" is active',
    );
    expect(refusal.message).toContain("Keyed [account]");
    expect(refusal.message).toContain("TEST_KEY is not set");
    expect(node.seen("/k")).toHaveLength(0);
    expect(node.seen("/h")).toHaveLength(0);
  });

  it("refuses a chain whose ledger is not one a node answers over JSON-RPC", () => {
    const chain = publicChain(node, ["/a"]);
    expect(
      () =>
        new RpcPool({ ...chain, network: { id: "F", ledgerType: "FABRIC_2" } }),
    ).toThrow(RpcPoolError);
  });
});

describe("an answer with a limit", () => {
  it.each([429, 401, 403, 402, 408])(
    "makes the call go to the next endpoint on HTTP %i",
    async (status) => {
      node.on("/a", limited(status));
      const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
      const answer = await callThrough(pool);
      expect(resultOf(answer)).toBe("0x10");
      expect(node.seen("/a")).toHaveLength(1);
      expect(node.seen("/b")).toHaveLength(1);
      expect(pool.statistics()[0].failures).toEqual({
        limit: 1,
        unavailable: 0,
        unsupported: 0,
      });
      expect(pool.lastEndpoint()).toBe("b");
      node.off("/a");
    },
  );

  it("goes on with the status, the code and the message 1RPC answered", async () => {
    node.on("/a", limited());
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(pool.statistics()[0].lastFailure?.detail).toBe(
      "HTTP 429: JSON-RPC -32005 You have reached the maximum API usage limit",
    );
    node.off("/a");
  });

  it.each([
    [-32005, "limit exceeded"],
    [-32000, "You have reached the maximum API usage limit"],
    [429, "Your app has exceeded its compute units per second capacity"],
    [-32007, "Request throttled"],
    ["429", "Too many requests"],
  ])("goes on with the JSON-RPC error %s %s", async (code, message) => {
    node.on("/a", rpcError(code, message));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(node.seen("/a")).toHaveLength(1);
    expect(pool.statistics()[0].failures.limit).toBe(1);
    node.off("/a");
  });

  it("recognizes every message that says a limit is reached", () => {
    const messages = [
      "daily request count exceeded, request rate limited",
      "Rate limit exceeded",
      "rate_limit_exceeded",
      "Too Many Requests",
      "You have reached the maximum API usage limit",
      "Your app has exceeded its compute units per second capacity",
      "Daily quota exceeded",
      "API credits exceeded",
      "Request throttled",
      "Service is throttling requests",
    ];
    for (const message of messages) {
      expect(classifyRpcError(null, message)).toBe("limit");
    }
    // Each pattern of the list is met by at least one of the messages.
    for (const pattern of LIMIT_MESSAGE_PATTERNS) {
      expect(messages.some((message) => pattern.test(message))).toBe(true);
    }
  });
});

describe("an endpoint that cannot be reached, or answers nothing usable", () => {
  it.each([500, 502, 503, 504])(
    "makes the call go on on HTTP %i",
    async (status) => {
      node.on("/a", html(status, "bad gateway"));
      const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
      expect(resultOf(await callThrough(pool))).toBe("0x10");
      expect(pool.statistics()[0].failures).toEqual({
        limit: 0,
        unavailable: 1,
        unsupported: 0,
      });
      node.off("/a");
    },
  );

  it("goes on when the connection is refused", async () => {
    const chain = withUrlAt(
      publicChain(node, ["/a", "/b"]),
      0,
      `http://127.0.0.1:${closedPort}/refused`,
    );
    const pool = new RpcPool(chain);
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(pool.statistics()[0].lastFailure?.detail).toBe(
      "a network error (ECONNREFUSED)",
    );
  });

  it("goes on when the connection is reset", async () => {
    node.on("/a", cut());
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(pool.statistics()[0].lastFailure?.detail).toMatch(
      /^a network error \([A-Z_]+\)$/,
    );
    node.off("/a");
  });

  it("goes on when TLS is at fault", async () => {
    const chain = withUrlAt(
      publicChain(node, ["/a", "/b"]),
      0,
      `https://127.0.0.1:${node.port}/tls`,
    );
    const pool = new RpcPool(chain);
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(pool.statistics()[0].failures.unavailable).toBe(1);
    expect(pool.statistics()[0].lastFailure?.detail).toMatch(
      /^a network error \([A-Z_]+\)$/,
    );
  });

  it("goes on when the answer is not JSON", async () => {
    node.on("/a", html(200, "maintenance"));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(pool.statistics()[0].failures.unavailable).toBe(1);
    node.off("/a");
  });

  it("goes on when a redirect is refused, and never follows it", async () => {
    node.on("/a", redirect(301, node.url("/elsewhere")));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(node.seen("/elsewhere")).toHaveLength(0);
    expect(pool.statistics()[0].lastFailure?.detail).toBe(
      "a redirect was refused",
    );
    node.off("/a");
  });

  it("always sends with the redirect as an error, whatever the fetch does with it", async () => {
    const inits: PoolRequestInit[] = [];
    const fetchImpl: PoolFetch = async (_url, init) => {
      inits.push(init);
      return {
        status: 200,
        text: async () =>
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x10" }),
      };
    };
    const pool = new RpcPool(publicChain(node, ["/a"]), { fetchImpl });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(inits).toHaveLength(1);
    expect(inits[0].redirect).toBe("error");
    expect(inits[0].method).toBe("POST");
    expect(inits[0].body).toContain('"eth_blockNumber"');
  });
});

describe("an endpoint that cannot answer the method", () => {
  it("makes the call go to the next endpoint on -32601", async () => {
    node.on("/a", rpcError(-32601, "Method not found"));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    const answer = await callThrough(pool, "debug_traceBlockByNumber");
    expect(answer.text).toContain("answer of debug_traceBlockByNumber");
    expect(node.seen("/a")).toHaveLength(1);
    expect(pool.statistics()[0].failures).toEqual({
      limit: 0,
      unavailable: 0,
      unsupported: 1,
    });
    node.off("/a");
  });

  it("makes the call go to the next endpoint on a message that says the method is not supported", async () => {
    node.on(
      "/a",
      rpcError(
        -32602,
        "The method debug_traceBlockByNumber is not supported",
        400,
      ),
    );
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    expect(await callThrough(pool, "debug_traceBlockByNumber")).toEqual({
      status: 200,
      text: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: "answer of debug_traceBlockByNumber",
      }),
    });
    node.off("/a");
  });

  it("recognizes every message that says the method cannot be answered, or the state is not kept", () => {
    const messages = [
      "The method debug_traceCall is not supported",
      "method eth_traceBlock is disabled",
      "eth_traceBlock is not supported",
      "This method requires an archive node",
      "No archive access on the keyless tier",
      "missing trie node 0x6f2f (path )",
      "State for block 0x11 is not available",
      "state is not available",
      "Historical state unavailable",
      "the state has been pruned",
    ];
    for (const message of messages) {
      expect(classifyRpcError(-32000, message)).toBe("unsupported");
    }
    for (const pattern of UNSUPPORTED_MESSAGE_PATTERNS) {
      expect(messages.some((message) => pattern.test(message))).toBe(true);
    }
    expect(classifyRpcError(-32601, "")).toBe("unsupported");
  });

  it("gives the last of those answers back as it is when every endpoint gives one", async () => {
    node.on("/a", rpcError(-32601, "Method not found"));
    node.on("/b", rpcError(-32601, "the method does not exist"));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    const answer = await callThrough(pool, "debug_traceBlockByNumber");
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "the method does not exist" },
    });
    expect(node.seen("/a")).toHaveLength(1);
    expect(node.seen("/b")).toHaveLength(1);
    expect(pool.lastEndpoint()).toBe("b");
    expect(pool.statistics()[1].served).toBe(0);
    node.off("/a");
    node.off("/b");
  });

  it("is not taken at its word while an endpoint set aside was not asked: the call fails naming both", async () => {
    // The first call sets a aside by a limit. The second finds only b, which
    // cannot answer the method: a was not asked, so the answer of b is not
    // the answer of the network, and a will not be free in the time of the call.
    node.on("/a", limited());
    node.on("/b", (seen) =>
      seen.request.method === "debug_traceBlockByNumber"
        ? rpcError(-32601, "Method not found")(seen)
        : {},
    );
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      callTimeoutMs: 2_000,
    });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    const refusal = await refusalOf(() =>
      callThrough(pool, "debug_traceBlockByNumber"),
    );
    expect(refusal.message).toContain("does not fit in");
    expect(
      refusal.failures.map((failure) => [failure.provider, failure.kind]),
    ).toEqual([
      ["a", "limit"],
      ["b", "unsupported"],
    ]);
    expect(node.seen("/a")).toHaveLength(1);
    expect(node.seen("/b")).toHaveLength(2);
    node.off("/a");
    node.off("/b");
  });
});

describe("the error of a method", () => {
  it.each([
    ["a revert", -32000, "execution reverted: quota exceeded", 200],
    [
      "a revert whose reason says a limit",
      3,
      "execution reverted: RateLimitExceeded()",
      200,
    ],
    [
      "an invalid input",
      -32602,
      "invalid argument 0: json: cannot unmarshal hex string",
      200,
    ],
    ["a fault of execution", -32000, "out of gas", 200],
    ["an internal error", -32603, "Internal error", 200],
    ["a request that cannot be parsed", -32700, "parse error", 200],
    ["a busy node", -32000, "node busy", 200],
    ["a block that is not there", -32000, "header not found", 200],
    [
      "an error with the status of a bad request",
      -32602,
      "invalid argument 0",
      400,
    ],
  ])(
    "goes back to the caller as it is, and never to the next endpoint: %s",
    async (_name: string, code: number, message: string, status: number) => {
      node.on("/a", rpcError(code, message, status));
      const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
      const answer = await callThrough(pool, "eth_call");
      expect(answer.status).toBe(status);
      expect(JSON.parse(answer.text)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code, message },
      });
      expect(node.seen("/a")).toHaveLength(1);
      expect(node.seen("/b")).toHaveLength(0);
      const statistics = pool.statistics()[0];
      expect(statistics.served).toBe(1);
      expect(statistics.failures).toEqual({
        limit: 0,
        unavailable: 0,
        unsupported: 0,
      });
      expect(statistics.setAsideForMs).toBe(0);
      expect(pool.lastEndpoint()).toBe("a");
      node.off("/a");
    },
  );

  it("does not change endpoint twice for one answer: the next call goes to the same endpoint", async () => {
    node.on("/a", rpcError(3, "execution reverted: capacity reached"));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    await callThrough(pool, "eth_call");
    await callThrough(pool, "eth_call");
    expect(node.seen("/a")).toHaveLength(2);
    expect(node.seen("/b")).toHaveLength(0);
    node.off("/a");
  });

  it("gives back an answer that is JSON but no JSON-RPC envelope as it is", async () => {
    node.on("/a", () => ({
      status: 200,
      body: JSON.stringify({ message: "ok" }),
    }));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    const answer = await callThrough(pool);
    expect(answer.text).toBe(JSON.stringify({ message: "ok" }));
    expect(node.seen("/b")).toHaveLength(0);
    node.off("/a");
  });
});

describe("the cooldown of an endpoint that refused or failed", () => {
  const setAside = (pool: RpcPool, index: number): number =>
    pool.statistics()[index].setAsideForMs;

  it("sets an endpoint aside after a limit, so that the next call does not go to it", async () => {
    node.on("/a", limited());
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    await callThrough(pool);
    await callThrough(pool);
    expect(node.seen("/a")).toHaveLength(1);
    expect(node.seen("/b")).toHaveLength(2);
    expect(setAside(pool, 0)).toBeGreaterThan(
      DEFAULT_LIMIT_COOLDOWN_MS - 5_000,
    );
    expect(setAside(pool, 0)).toBeLessThanOrEqual(DEFAULT_LIMIT_COOLDOWN_MS);
    expect(setAside(pool, 1)).toBe(0);
    node.off("/a");
  });

  it("lasts sixty seconds after a limit, ten after an unavailability, thirty after a method not answered", async () => {
    node.on("/a", limited());
    node.on("/b", html(503, "unavailable"));
    node.on("/c", rpcError(-32601, "Method not found"));
    const pool = new RpcPool(publicChain(node, ["/a", "/b", "/c"]), {
      callTimeoutMs: 1_000,
    });
    const refusal = await refusalOf(() =>
      callThrough(pool, "debug_traceBlockByNumber"),
    );
    expect(
      refusal.failures.map((failure) => [failure.provider, failure.kind]),
    ).toEqual([
      ["a", "limit"],
      ["b", "unavailable"],
      ["c", "unsupported"],
    ]);
    expect(setAside(pool, 0)).toBeGreaterThan(
      DEFAULT_LIMIT_COOLDOWN_MS - 5_000,
    );
    expect(setAside(pool, 0)).toBeLessThanOrEqual(DEFAULT_LIMIT_COOLDOWN_MS);
    expect(setAside(pool, 1)).toBeGreaterThan(
      DEFAULT_UNAVAILABLE_COOLDOWN_MS - 5_000,
    );
    expect(setAside(pool, 1)).toBeLessThanOrEqual(
      DEFAULT_UNAVAILABLE_COOLDOWN_MS,
    );
    expect(setAside(pool, 2)).toBeGreaterThan(
      DEFAULT_UNSUPPORTED_COOLDOWN_MS - 5_000,
    );
    expect(setAside(pool, 2)).toBeLessThanOrEqual(
      DEFAULT_UNSUPPORTED_COOLDOWN_MS,
    );
    expect(DEFAULT_LIMIT_COOLDOWN_MS).toBe(60_000);
    expect(DEFAULT_UNAVAILABLE_COOLDOWN_MS).toBe(10_000);
    expect(DEFAULT_UNSUPPORTED_COOLDOWN_MS).toBe(30_000);
    node.off("/a");
    node.off("/b");
    node.off("/c");
  });

  it("takes the Retry-After header of the answer over the default", async () => {
    node.on("/a", limited(429, { "Retry-After": "120" }));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    await callThrough(pool);
    expect(setAside(pool, 0)).toBeGreaterThan(110_000);
    expect(setAside(pool, 0)).toBeLessThanOrEqual(120_000);
    node.off("/a");
  });

  it("takes a Retry-After shorter than the default, and never one of less than a second", async () => {
    node.on("/a", limited(429, { "Retry-After": "2" }));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    await callThrough(pool);
    expect(setAside(pool, 0)).toBeGreaterThan(1_000);
    expect(setAside(pool, 0)).toBeLessThanOrEqual(2_000);

    node.off("/a");
    node.on("/a", limited(429, { "Retry-After": "0" }));
    const second = new RpcPool(publicChain(node, ["/a", "/b"]));
    await callThrough(second);
    expect(setAside(second, 0)).toBeGreaterThan(900);
    expect(setAside(second, 0)).toBeLessThanOrEqual(MIN_RETRY_AFTER_MS);
    node.off("/a");
  });

  it("takes a Retry-After that is a date, and one on an unavailability", async () => {
    const soon = new Date(Date.now() + 180_000).toUTCString();
    node.on("/a", limited(429, { "Retry-After": soon }));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]));
    await callThrough(pool);
    expect(setAside(pool, 0)).toBeGreaterThan(170_000);
    expect(setAside(pool, 0)).toBeLessThanOrEqual(180_000);

    node.off("/a");
    node.on("/a", () => ({
      status: 503,
      headers: { "Retry-After": "3" },
      body: "come back",
    }));
    const second = new RpcPool(publicChain(node, ["/a", "/b"]));
    await callThrough(second);
    expect(setAside(second, 0)).toBeGreaterThan(2_000);
    expect(setAside(second, 0)).toBeLessThanOrEqual(3_000);
    node.off("/a");
  });

  it("uses the endpoint again once its cooldown is over", async () => {
    node.on("/a", limited());
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      limitCooldownMs: 400,
    });
    await callThrough(pool);
    expect(node.seen("/a")).toHaveLength(1);
    expect(node.seen("/b")).toHaveLength(1);
    await sleep(700);
    node.off("/a");
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(node.seen("/a")).toHaveLength(2);
    expect(node.seen("/b")).toHaveLength(1);
    expect(setAside(pool, 0)).toBe(0);
  });
});

describe("a call that finds every endpoint set aside", () => {
  it("waits for the earliest cooldown to end, and tries again", async () => {
    // One endpoint, which refuses the first request it is sent.
    node.on("/a", (seen) =>
      node.seen("/a").length <= 1 ? limited()(seen) : {},
    );
    const pool = new RpcPool(publicChain(node, ["/a"]), {
      limitCooldownMs: 300,
    });
    const startedAt = Date.now();
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
    expect(node.seen("/a")).toHaveLength(2);
    expect(pool.statistics()[0].attempts).toBe(2);
    expect(pool.statistics()[0].served).toBe(1);
    node.off("/a");
  });

  it("fails naming every endpoint when the wait does not fit in the time of the call", async () => {
    node.on("/a", limited());
    node.on("/b", html(503, "unavailable"));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      callTimeoutMs: 1_000,
    });
    const refusal = await refusalOf(() => callThrough(pool));
    expect(refusal.aborted).toBe(false);
    expect(refusal.message).toContain("every endpoint is set aside");
    expect(refusal.message).toContain("does not fit in");
    expect(refusal.message).toContain('chain "local"');
    expect(refusal.message).toContain("method eth_blockNumber");
    const host = `127.0.0.1:${node.port}`;
    expect(refusal.failures).toEqual([
      {
        provider: "a",
        tier: "public",
        host,
        kind: "limit",
        detail:
          "HTTP 429: JSON-RPC -32005 You have reached the maximum API usage limit",
        at: expect.any(Number),
      },
      {
        provider: "b",
        tier: "public",
        host,
        kind: "unavailable",
        detail: "HTTP 503: an HTML page",
        at: expect.any(Number),
      },
    ]);
    // One attempt each: the refusal came without a retry.
    expect(node.seen("/a")).toHaveLength(1);
    expect(node.seen("/b")).toHaveLength(1);
    node.off("/a");
    node.off("/b");
  });

  it("names every endpoint with its last failure when a later call finds them all set aside", async () => {
    node.on("/a", limited());
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      callTimeoutMs: 1_000,
    });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    node.on("/b", html(502, "bad gateway"));
    const refusal = await refusalOf(() => callThrough(pool));
    expect(
      refusal.failures.map((failure) => [
        failure.provider,
        failure.kind,
        failure.detail,
      ]),
    ).toEqual([
      [
        "a",
        "limit",
        "HTTP 429: JSON-RPC -32005 You have reached the maximum API usage limit",
      ],
      ["b", "unavailable", "HTTP 502: an HTML page"],
    ]);
    expect(node.seen("/a")).toHaveLength(1);
    expect(node.seen("/b")).toHaveLength(2);
    node.off("/a");
    node.off("/b");
  });

  it("stops at once when the signal of the call is aborted during the wait", async () => {
    node.on("/a", limited());
    // The wait fits in the time of the call, and the signal ends it first.
    const pool = new RpcPool(publicChain(node, ["/a"]), {
      limitCooldownMs: 5_000,
    });
    const startedAt = Date.now();
    const refusal = await refusalOf(() =>
      callThrough(pool, "eth_blockNumber", AbortSignal.timeout(300)),
    );
    expect(refusal.aborted).toBe(true);
    expect(refusal.message).toContain(
      "aborted while every endpoint was set aside",
    );
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(node.seen("/a")).toHaveLength(1);
    node.off("/a");
  });
});

describe("the time of an attempt and of a call", () => {
  it("gives an attempt at most its timeout, and then goes to the next endpoint", async () => {
    node.on("/a", slow(30_000));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      attemptTimeoutMs: 1_000,
      callTimeoutMs: 20_000,
    });
    const startedAt = Date.now();
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(15_000);
    expect(pool.statistics()[0].lastFailure?.detail).toBe(
      "the attempt timed out after 1000 ms",
    );
    expect(pool.statistics()[0].failures.unavailable).toBe(1);
    node.off("/a");
  });

  it("never gives an attempt more than what remains of the call", async () => {
    node.on("/a", slow(30_000));
    const pool = new RpcPool(publicChain(node, ["/a"]), {
      attemptTimeoutMs: 20_000,
      callTimeoutMs: 1_000,
    });
    const startedAt = Date.now();
    const refusal = await refusalOf(() => callThrough(pool));
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(refusal.aborted).toBe(false);
    expect(refusal.message).toContain("the time of the call (1000 ms) ran out");
    expect(refusal.failures[0].detail).toMatch(
      /^the attempt timed out after \d+ ms$/,
    );
    node.off("/a");
  });

  it("stops at once when the signal of the call is aborted during an attempt", async () => {
    node.on("/a", slow(30_000));
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      attemptTimeoutMs: 20_000,
      callTimeoutMs: 20_000,
    });
    const startedAt = Date.now();
    const refusal = await refusalOf(() =>
      callThrough(pool, "eth_blockNumber", AbortSignal.timeout(300)),
    );
    expect(refusal.aborted).toBe(true);
    expect(refusal.message).toContain(
      "the call was aborted before an endpoint served it",
    );
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    // An endpoint whose attempt was cut by the caller is not set aside.
    expect(pool.statistics()[0].failures).toEqual({
      limit: 0,
      unavailable: 0,
      unsupported: 0,
    });
    expect(node.seen("/b")).toHaveLength(0);
    node.off("/a");
  });

  it("sends nothing when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const pool = new RpcPool(publicChain(node, ["/a"]));
    const refusal = await refusalOf(() =>
      callThrough(pool, "eth_blockNumber", controller.signal),
    );
    expect(refusal.aborted).toBe(true);
    expect(node.seen("/a")).toHaveLength(0);
    expect(pool.statistics()[0].attempts).toBe(0);
  });

  it("gives an attempt fifteen seconds and a call thirty by default", () => {
    expect(DEFAULT_ATTEMPT_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_CALL_TIMEOUT_MS).toBe(30_000);
  });
});

describe("a credential", () => {
  /** A pool of the endpoints with an account only, reading the variables given. */
  const accountPool = (
    variables: Readonly<Record<string, string | undefined>>,
    options: RpcPoolOptions = {},
  ): RpcPool =>
    new RpcPool(chainWithAccounts(), {
      only: "account",
      callTimeoutMs: 2_000,
      ...options,
      credentialReader: readerOf(variables),
    });

  /** The chain of the one endpoint with an account, whichever is named. */
  const accountOnly = (provider: string): ChainDefinition => ({
    ...chainWithAccounts(),
    endpoints: chainWithAccounts().endpoints.filter(
      (endpoint) => endpoint.provider === provider,
    ),
  });

  it("goes where the URL of the endpoint says, and the node receives it", async () => {
    node.on(`/k/${HELD}`, () => ({}));
    const pool = accountPool({ TEST_KEY: HELD });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(node.seen(`/k/${HELD}`)).toHaveLength(1);
  });

  it("is written percent-encoded where it goes in a URL, and without the blanks around it", async () => {
    const pool = accountPool({ TEST_KEY: "  a b/c+d  " });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(node.seen("/k/a%20b%2Fc%2Bd")).toHaveLength(1);
  });

  it("goes in the header the endpoint names, with the scheme of its value", async () => {
    const pool = new RpcPool(accountOnly("ByHeader"), {
      credentialReader: readerOf({ TEST_HEADER_KEY: HEADER_HELD }),
    });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(node.seen("/h")[0].headers.authorization).toBe(
      `Bearer ${HEADER_HELD}`,
    );
  });

  it("is never placed before the host of a URL: the runtime sends no request there, and still no string prints it", async () => {
    // The runtime refuses to build a request for an address that carries a
    // user or a password, whoever is written there. The validation refuses
    // such an endpoint; a pool built by hand over one finds it unreachable.
    const base = node.url("/p");
    expect(
      () => new Request(base.replace("://", "://user-name:{credential}@")),
    ).toThrow("includes credentials");

    const byPassword: ChainDefinition = {
      ...chainWithAccounts(),
      endpoints: [
        {
          provider: "ByPassword",
          tier: "account",
          url: base.replace("://", "://user-name:{credential}@"),
          credentialEnv: "TEST_PASSWORD",
          limit: "A plan.",
        },
      ],
    };
    const pool = new RpcPool(byPassword, {
      callTimeoutMs: 2_000,
      credentialReader: readerOf({ TEST_PASSWORD: HELD }),
    });
    const refusal = await refusalOf(() => callThrough(pool));
    const produced = [
      refusal.message,
      String(refusal),
      JSON.stringify(refusal.failures),
      pool.describe(),
      JSON.stringify(pool.statistics()),
    ];
    // The runtime gave back the address it was asked for, user and all.
    expect(produced.join("\n")).toContain("{credential}");
    for (const text of produced) {
      expect(text).not.toContain(HELD);
    }
    expect(refusal.failures).toHaveLength(1);
    expect(refusal.failures[0].kind).toBe("unavailable");
    expect(refusal.failures[0].host).toBe(new URL(base).host);
    expect(node.seen("/p")).toHaveLength(0);
  });

  it("is sent to no public endpoint, in no header", async () => {
    const pool = new RpcPool(chainWithAccounts(), {
      credentialReader: readerOf({
        TEST_KEY: HELD,
        TEST_HEADER_KEY: HEADER_HELD,
      }),
    });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    const headers = node.seen("/a")[0].headers;
    expect(headers.authorization).toBeUndefined();
    expect(JSON.stringify(headers)).not.toContain(HELD);
    expect(JSON.stringify(headers)).not.toContain(HEADER_HELD);
  });

  it("is in no string the pool produces, whatever the endpoint answers or the transport raises", async () => {
    const produced: string[] = [];
    const note = (pool: RpcPool, error: RpcPoolError): void => {
      produced.push(
        pool.describe(),
        JSON.stringify(pool.statistics()),
        error.message,
        String(error),
        JSON.stringify(error.failures),
      );
    };
    const events: RpcFailoverEvent[] = [];
    const listening = {
      onFailover: (event: RpcFailoverEvent) => events.push(event),
    };
    const keyed = readerOf({ TEST_KEY: HELD, TEST_HEADER_KEY: HEADER_HELD });
    // An answer that echoes the path it was asked for, so the credential.
    const echoing =
      (status: number): Behavior =>
      (seen) => ({ status, body: `the key ${seen.path} is no good` });

    // Over the real fetch: a limit, an unavailability, an answer that is
    // not JSON, a redirect by an address that holds the credential, and a
    // JSON-RPC error that quotes it. A call that fits no wait ends at once.
    for (const behavior of [
      echoing(429),
      echoing(503),
      echoing(200),
      redirect(301, node.url(`/k/${HELD}/elsewhere`)),
      rpcError(-32005, `the limit of ${HELD} is reached`),
    ]) {
      node.on(`/k/${HELD}`, behavior);
      const pool = new RpcPool(accountOnly("Keyed"), {
        ...listening,
        callTimeoutMs: 2_000,
        credentialReader: keyed,
      });
      note(pool, await refusalOf(() => callThrough(pool)));
    }
    expect(node.seen(`/k/${HELD}`)).toHaveLength(5);
    expect(node.seen(`/k/${HELD}/elsewhere`)).toHaveLength(0);

    // In a header.
    node.on("/h", (seen) => ({
      status: 401,
      body: `no good: ${String(seen.headers.authorization)}`,
    }));
    const byHeader = new RpcPool(accountOnly("ByHeader"), {
      ...listening,
      callTimeoutMs: 2_000,
      credentialReader: keyed,
    });
    note(byHeader, await refusalOf(() => callThrough(byHeader)));
    expect(String(node.seen("/h")[0].headers.authorization)).toContain(
      HEADER_HELD,
    );

    // Over a fetch that raises, or answers with the address it was asked for.
    const throwing: PoolFetch[] = [
      async (url) => {
        throw new Error(`cannot reach ${url}`);
      },
      async (url) => ({ status: 500, text: async () => `<html>${url}</html>` }),
      async (url) => ({
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32005, message: `limit ${url}` },
          }),
      }),
      async (url) => {
        throw new TypeError("fetch failed", {
          cause: new Error(`unexpected redirect to ${url}`),
        });
      },
      async (url) => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error(url), { code: "ECONNREFUSED" }),
        });
      },
    ];
    for (const fetchImpl of throwing) {
      const pool = new RpcPool(accountOnly("Keyed"), {
        ...listening,
        callTimeoutMs: 2_000,
        credentialReader: keyed,
        fetchImpl,
      });
      note(pool, await refusalOf(() => callThrough(pool)));
    }

    produced.push(...events.map((event) => JSON.stringify(event)));
    // Each of the eleven calls changed endpoint: the pool did print the placeholder.
    expect(events).toHaveLength(11);
    expect(produced.join("\n")).toContain("{credential}");
    for (const text of produced) {
      expect(text).not.toContain(HELD);
      expect(text).not.toContain(HEADER_HELD);
    }
  });

  it("is replaced as it is written in a URL too", async () => {
    const encoded = encodeURIComponent("ab/cd");
    const fetchImpl: PoolFetch = async (url) => ({
      status: 503,
      text: async () => `cannot serve ${url}`,
    });
    const pool = new RpcPool(accountOnly("Keyed"), {
      callTimeoutMs: 2_000,
      credentialReader: readerOf({ TEST_KEY: "ab/cd" }),
      fetchImpl,
    });
    const refusal = await refusalOf(() => callThrough(pool));
    expect(refusal.failures[0].detail).toBe(
      `HTTP 503: cannot serve ${node.url("/k/{credential}")}`,
    );
    expect(refusal.message).not.toContain("ab/cd");
    expect(refusal.message).not.toContain(encoded);
  });

  it("goes where the host of the URL says, as a label of it, and every text still prints the placeholder", async () => {
    // A provider that tells its customers apart by a label of the host. The
    // shape is one the validation accepts; no node answers under such a
    // name here, so the fetch says what it was asked for instead of sending.
    const byHost: ChainDefinition = {
      ...chainWithAccounts(),
      endpoints: [
        {
          provider: "ByHost",
          tier: "account",
          url: "https://{credential}.rpc.example.com/k",
          credentialEnv: "TEST_KEY",
          limit: "A plan.",
        },
      ],
    };
    expect(() => validateChainDefinition(byHost)).not.toThrow();
    const asked: string[] = [];
    const saying: PoolFetch = async (url) => {
      asked.push(url);
      throw new Error(`cannot reach ${url}`);
    };
    const pool = new RpcPool(byHost, {
      callTimeoutMs: 2_000,
      credentialReader: readerOf({ TEST_KEY: HELD }),
      fetchImpl: saying,
    });
    const refusal = await refusalOf(() => callThrough(pool));
    expect(asked).toEqual([`https://${HELD}.rpc.example.com/k`]);
    expect(refusal.failures[0].host).toBe("{credential}.rpc.example.com");
    for (const text of [
      refusal.message,
      String(refusal),
      JSON.stringify(refusal.failures),
      pool.describe(),
      JSON.stringify(pool.statistics()),
    ]) {
      expect(text).not.toContain(HELD);
    }
  });

  it("describes the endpoints with the placeholder where the value goes", () => {
    const pool = new RpcPool(chainWithAccounts(), {
      credentialReader: readerOf({
        TEST_KEY: HELD,
        TEST_HEADER_KEY: HEADER_HELD,
      }),
    });
    expect(pool.describe().split("\n")).toEqual([
      `a [public] ${node.url("/a")}: None.`,
      `b [public] ${node.url("/b")}: None.`,
      `Keyed [account] ${node.url("/k/{credential}")} (via TEST_KEY): A free plan.`,
      `ByHeader [account] ${node.url("/h")} (by the header Authorization: Bearer {credential} via TEST_HEADER_KEY): A free plan.`,
    ]);
  });

  it("describes an endpoint that carries a credential in its path without declaring one with an ellipsis in its place", () => {
    const carried = "0123456789abcdef0123456789abcdef";
    const base = publicChain(node, ["/a"]);
    const pool = new RpcPool({
      ...base,
      endpoints: [
        ...base.endpoints,
        {
          provider: "Undeclared",
          tier: "public",
          url: node.url(`/v3/${carried}`),
          limit: "None.",
        },
      ],
    });
    expect(pool.describe()).toContain(
      `Undeclared [public] ${node.url("/v3")}/…`,
    );
    expect(pool.describe()).not.toContain(carried);
  });

  it("is read from the variable the chain names, which the description says", () => {
    const pool = new RpcPool(
      { ...chainWithAccounts(), credentials: { TEST_KEY: "OTHER_VARIABLE" } },
      { credentialReader: readerOf({ OTHER_VARIABLE: HELD }) },
    );
    expect(pool.describe()).toContain(
      "(via OTHER_VARIABLE, named TEST_KEY by the endpoint)",
    );
    expect(pool.describe()).not.toContain(HELD);
    expect(
      pool.endpointsInOrder().map((endpoint) => endpoint.provider),
    ).toEqual(["a", "b", "Keyed"]);
  });
});

describe("what the pool says of an endpoint", () => {
  it("carries a User-Agent that names the package and its version, and the headers of the call", async () => {
    const pool = new RpcPool(publicChain(node, ["/a"]));
    await callThrough(pool);
    const headers = node.seen("/a")[0].headers;
    // The version is the one the manifest of the package states, read off
    // the root of the package, independently of the pool.
    expect(headers["user-agent"]).toBe(
      `@hyperledger-cacti/cactus-plugin-ares-migration/${manifestVersionOfThisPackage()}`,
    );
    expect(manifestVersionOfThisPackage()).toMatch(/^\d+\.\d+\.\d+/);
    expect(headers["content-type"]).toBe("application/json");
    // Not the agent of the runtime: the pool names the package.
    expect(headers["user-agent"]).not.toMatch(/^node/);
  });

  it("finds the version of the package at the depth of the sources and at the depth of the built package", () => {
    // The sources sit four directories under the root of the package, the
    // built package five: a lookup at a fixed distance misses one of them.
    const root = packageRoot(
      { name: "the-package", version: "9.8.7-hotfix.1" },
      [
        "src/main/typescript/chains",
        "dist/lib/main/typescript/chains",
        "vendor/lib/main/typescript/chains",
      ],
    );
    const version = (directory: string): string =>
      manifestVersionFrom(join(root, directory), "the-package");
    expect(version("src/main/typescript/chains")).toBe("9.8.7-hotfix.1");
    expect(version("dist/lib/main/typescript/chains")).toBe("9.8.7-hotfix.1");
    // The manifest of the package this one is read from.
    expect(
      manifestVersionFrom(
        join(__dirname, "../../../main/typescript/chains"),
        "@hyperledger-cacti/cactus-plugin-ares-migration",
      ),
    ).toBe(manifestVersionOfThisPackage());
  });

  it("passes over a manifest that names another package, and takes no version from one that states none", () => {
    const root = packageRoot({ name: "the-package", version: "9.8.7" }, [
      "vendor/lib/main/typescript/chains",
    ]);
    // Another package is installed on the way up: it is not looked into for a version.
    writeFileSync(
      join(root, "vendor/lib/package.json"),
      JSON.stringify({ name: "in-the-way", version: "1.0.0" }),
    );
    expect(
      manifestVersionFrom(
        join(root, "vendor/lib/main/typescript/chains"),
        "the-package",
      ),
    ).toBe("9.8.7");
    expect(
      manifestVersionFrom(
        join(root, "vendor/lib/main/typescript/chains"),
        "the-package-that-is-not-there",
      ),
    ).toBe("unknown");

    const bare = packageRoot({ name: "the-package" }, [
      "dist/lib/main/typescript/chains",
    ]);
    expect(
      manifestVersionFrom(
        join(bare, "dist/lib/main/typescript/chains"),
        "the-package",
      ),
    ).toBe("unknown");
  });

  it("takes the User-Agent it is given, over the one of the call", async () => {
    const pool = new RpcPool(publicChain(node, ["/a"]), {
      userAgent: "probe/7",
    });
    const response = await pool.fetch(pool.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "caller/1",
        "X-Of-The-Call": "kept",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_blockNumber",
        params: [],
      }),
      signal: new AbortController().signal,
    });
    await response.text();
    const headers = node.seen("/a")[0].headers;
    expect(headers["user-agent"]).toBe("probe/7");
    expect(headers["x-of-the-call"]).toBe("kept");
  });

  it("counts, per endpoint, the attempts, the calls served, and the failures by kind", async () => {
    node.on("/a", limited());
    node.on("/b", rpcError(-32601, "Method not found"));
    const pool = new RpcPool(publicChain(node, ["/a", "/b", "/c"]), {
      callTimeoutMs: 1_000,
    });
    // a: a limit; b: cannot answer the method; c serves.
    expect(resultOf(await callThrough(pool, "debug_traceBlockByNumber"))).toBe(
      "answer of debug_traceBlockByNumber",
    );
    // The next call finds c first: a and b are set aside.
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(
      pool
        .statistics()
        .map((entry) => [
          entry.provider,
          entry.attempts,
          entry.served,
          entry.failures,
        ]),
    ).toEqual([
      ["a", 1, 0, { limit: 1, unavailable: 0, unsupported: 0 }],
      ["b", 1, 0, { limit: 0, unavailable: 0, unsupported: 1 }],
      ["c", 2, 2, { limit: 0, unavailable: 0, unsupported: 0 }],
    ]);
    expect(pool.statistics()[0].lastFailure?.kind).toBe("limit");
    expect(pool.statistics()[2].lastFailure).toBeUndefined();
    expect(pool.statistics().every((entry) => entry.active)).toBe(true);
    expect(pool.lastEndpoint()).toBe("c");
    node.off("/a");
    node.off("/b");
  });

  it("marks an endpoint with an account as active only when its variable is set", () => {
    const pool = new RpcPool(chainWithAccounts(), {
      credentialReader: readerOf({ TEST_KEY: HELD }),
    });
    expect(
      pool.statistics().map((entry) => [entry.provider, entry.active]),
    ).toEqual([
      ["a", true],
      ["b", true],
      ["Keyed", true],
      ["ByHeader", false],
    ]);
  });

  it("tells a listener of each call that changes endpoint, and where the call goes next", async () => {
    node.on("/a", limited());
    const events: RpcFailoverEvent[] = [];
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      onFailover: (event) => events.push(event),
    });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(events).toEqual([
      {
        chain: "local",
        method: "eth_blockNumber",
        provider: "a",
        tier: "public",
        host: `127.0.0.1:${node.port}`,
        kind: "limit",
        detail:
          "HTTP 429: JSON-RPC -32005 You have reached the maximum API usage limit",
        next: "b",
        at: expect.any(Number),
      },
    ]);
    // A call that is served does not change endpoint.
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    expect(events).toHaveLength(1);
    node.off("/a");
  });

  it("tells the listener that no endpoint is left when the next is set aside too", async () => {
    node.on("/a", limited());
    node.on("/b", html(503, "x"));
    const events: RpcFailoverEvent[] = [];
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      callTimeoutMs: 1_000,
      onFailover: (event) => events.push(event),
    });
    await refusalOf(() => callThrough(pool));
    expect(
      events.map((event) => [event.provider, event.kind, event.next]),
    ).toEqual([
      ["a", "limit", "b"],
      ["b", "unavailable", undefined],
    ]);
    node.off("/a");
    node.off("/b");
  });

  it("is not broken by a listener that throws", async () => {
    node.on("/a", limited());
    const pool = new RpcPool(publicChain(node, ["/a", "/b"]), {
      onFailover: () => {
        throw new Error("a listener that fails");
      },
    });
    expect(resultOf(await callThrough(pool))).toBe("0x10");
    node.off("/a");
  });
});

describe("how an answer is classified", () => {
  const retry = {
    get: (name: string): string | null => (name === "retry-after" ? "7" : null),
  };
  const at = 1_700_000_000_000;

  it("takes a status that says a limit for a limit, and reads the Retry-After", () => {
    for (const status of [429, 401, 403, 402, 408]) {
      expect(classifyAnswer(status, "anything", retry, at)).toEqual({
        kind: "limit",
        detail: "HTTP " + status + ": anything",
        retryAfterMs: 7_000,
      });
    }
  });

  it("takes a status that says the endpoint cannot serve for an unavailability", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifyAnswer(status, "", retry, at)).toEqual({
        kind: "unavailable",
        detail: `HTTP ${status}: `,
        retryAfterMs: 7_000,
      });
    }
    expect(classifyAnswer(302, "", undefined, at)).toEqual({
      kind: "unavailable",
      detail: "a redirect (HTTP 302) was refused",
    });
  });

  it("takes an answer that is not JSON for an unavailability, and names a page of markup instead of quoting it", () => {
    expect(
      classifyAnswer(200, "<html>maintenance</html>", undefined, at),
    ).toEqual({
      kind: "unavailable",
      detail: "a body that is not JSON (HTTP 200): an HTML page",
    });
    expect(classifyAnswer(404, "no such endpoint", undefined, at)).toEqual({
      kind: "unavailable",
      detail: "a body that is not JSON (HTTP 404): no such endpoint",
    });
    // The page 1RPC answered with, after it had rate-limited.
    expect(
      classifyAnswer(
        502,
        '<!DOCTYPE html> <!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->',
        undefined,
        at,
      ),
    ).toEqual({ kind: "unavailable", detail: "HTTP 502: an HTML page" });
  });

  it("gives every other answer back as it is, and quotes a long one in short", () => {
    expect(
      classifyAnswer(
        400,
        '{"error":{"code":-32602,"message":"invalid argument 0"}}',
        undefined,
        at,
      ),
    ).toEqual({
      kind: undefined,
      detail: "",
    });
    expect(classifyAnswer(200, "[1, 2]", undefined, at)).toEqual({
      kind: undefined,
      detail: "",
    });
    expect(classifyAnswer(200, '"a string"', undefined, at)).toEqual({
      kind: undefined,
      detail: "",
    });
    expect(classifyAnswer(200, '{"result": "0x10"}', undefined, at)).toEqual({
      kind: undefined,
      detail: "",
    });
    const long = "x".repeat(400);
    expect(classifyAnswer(429, long, undefined, at).detail.length).toBeLessThan(
      200,
    );
    expect(
      classifyAnswer(429, "line one\nline two\ttabbed", undefined, at).detail,
    ).toBe("HTTP 429: line one line two tabbed");
  });

  it("names the error of a JSON-RPC answer in the detail of a failure", () => {
    expect(
      classifyAnswer(
        200,
        '{"jsonrpc":"2.0","id":1,"error":{"code":-32005,"message":"limit exceeded"}}',
        undefined,
        at,
      ),
    ).toEqual({
      kind: "limit",
      detail: "JSON-RPC -32005 limit exceeded",
    });
    expect(
      classifyAnswer(
        400,
        '{"error":{"code":"-32601","message":"Method not found"}}',
        undefined,
        at,
      ),
    ).toEqual({
      kind: "unsupported",
      detail: "JSON-RPC -32601 Method not found",
    });
  });

  it("has the value of a credential replaced in what it quotes", () => {
    const scrub = (text: string): string => redactCredential(text, HELD);
    expect(
      classifyAnswer(429, `limit for ${HELD}`, undefined, at, scrub).detail,
    ).toBe("HTTP 429: limit for {credential}");
    expect(
      classifyAnswer(
        200,
        `{"error":{"code":-32005,"message":"limit for ${HELD}"}}`,
        undefined,
        at,
        scrub,
      ).detail,
    ).toBe("JSON-RPC -32005 limit for {credential}");
  });
});

describe("what a Retry-After header asks for", () => {
  const at = Date.parse("2026-12-06T12:00:00.000Z");

  it("is a number of seconds, or the time to a date", () => {
    expect(retryAfterMs("120", at)).toBe(120_000);
    expect(retryAfterMs(" 5 ", at)).toBe(5_000);
    expect(retryAfterMs("0", at)).toBe(0);
    expect(retryAfterMs("Sun, 06 Dec 2026 12:02:00 GMT", at)).toBe(120_000);
  });

  it("is nothing when the header is absent or says nothing usable", () => {
    expect(retryAfterMs(null, at)).toBeUndefined();
    expect(retryAfterMs(undefined, at)).toBeUndefined();
    expect(retryAfterMs("", at)).toBeUndefined();
    expect(retryAfterMs("soon", at)).toBeUndefined();
    expect(retryAfterMs("-5", at)).toBeUndefined();
  });
});

describe("what the transport raised", () => {
  it("is told apart as a redirect refused, a connection that failed, or an error quoted", () => {
    expect(
      describeTransportError(
        new TypeError("fetch failed", {
          cause: new Error("unexpected redirect"),
        }),
      ),
    ).toBe("a redirect was refused");
    expect(
      describeTransportError(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
        }),
      ),
    ).toBe("a network error (ECONNREFUSED)");
    expect(
      describeTransportError(
        Object.assign(new Error("down"), { code: "ECONNRESET" }),
      ),
    ).toBe("a network error (ECONNRESET)");
    expect(describeTransportError(new Error("boom"))).toBe(
      "a network error (Error: boom)",
    );
    expect(describeTransportError("a string")).toBe(
      "a network error (Error: a string)",
    );
    expect(describeTransportError(null)).toBe("a network error (Error: null)");
  });

  it("is quoted with the value of a credential replaced", () => {
    const error = new Error(`cannot reach https://rpc.example.com/eth/${HELD}`);
    expect(
      describeTransportError(error, (text) => redactCredential(text, HELD)),
    ).toBe(
      "a network error (Error: cannot reach https://rpc.example.com/eth/{credential})",
    );
    expect(redactCredential(`x ${HELD} y`, HELD)).toBe("x {credential} y");
    expect(redactCredential(`x ${HELD} y`, undefined)).toBe(`x ${HELD} y`);
  });
});

/** The directories the files of chains were written to, removed when the suite is over. */
const scratch: string[] = [];

/** Writes a file of chains and returns its path. */
function chainsFile(content: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), "ares-chains-pool-"));
  scratch.push(directory);
  const file = join(directory, "chains.json");
  writeFileSync(file, JSON.stringify(content));
  return file;
}

/** The version the manifest of this package states, read off the root of the package. */
function manifestVersionOfThisPackage(): string {
  const manifest = JSON.parse(
    readFileSync(join(__dirname, "../../../../package.json"), "utf8"),
  ) as { version?: unknown };
  if (typeof manifest.version !== "string") {
    throw new Error("the manifest of the package states no version");
  }
  return manifest.version;
}

/** The root of a package in a temporary directory: its manifest, and the directories given, made under it. */
function packageRoot(
  manifest: unknown,
  directories: readonly string[],
): string {
  const root = mkdtempSync(join(tmpdir(), "ares-chains-manifest-"));
  scratch.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  for (const directory of directories) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  return root;
}

/** A chain of the local node in a file of chains: public endpoints on the paths given, and one with an account. */
function probeChain(paths: readonly string[] = ["/a", "/b"]): unknown {
  return {
    ...publicChain(node, paths),
    name: "probe",
    endpoints: [
      ...publicChain(node, paths).endpoints,
      {
        provider: "Keyed",
        tier: "account",
        url: node.url("/k/{credential}"),
        credentialEnv: "TEST_KEY",
        limit: "A free plan.",
      },
    ],
  };
}

/** Posts a body as a node does, and reads the answer. */
async function post(
  url: string,
  body: string,
): Promise<{ status: number; text: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { status: response.status, text: await response.text() };
}

const REQUEST = (method: string, id = 7): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params: [] });

/** The methods of the requests the node saw at a path, in order. */
const methodsAt = (path: string): string[] =>
  node.seen(path).map((record) => String(record.request.method));

describe("a JsonRpcClient over the pool", () => {
  beforeEach(() => {
    loadChains(chainsFile({ chains: [probeChain()] }));
  });

  it("answers its calls through the pool of the chain, end to end", async () => {
    const client = clientForChain("probe", {
      credentialReader: none,
      timeoutMs: 5_000,
    });
    expect(await client.call<string>("eth_blockNumber")).toBe("0x10");
    expect(await client.call<string>("eth_chainId")).toBe("0x1");
    await client.call("eth_getStorageAt", ["0xabc", "0x0", "latest"]);
    const seen = node.seen("/a");
    expect(seen.map((record) => record.request.method)).toEqual([
      "eth_blockNumber",
      "eth_chainId",
      "eth_getStorageAt",
    ]);
    expect(seen[2].request.params).toEqual(["0xabc", "0x0", "latest"]);
    expect(seen[0].headers["content-type"]).toBe("application/json");
  });

  it("changes endpoint under the client, which needs no change", async () => {
    node.on("/a", limited());
    const client = clientForChain("probe", {
      credentialReader: none,
      timeoutMs: 5_000,
    });
    expect(await client.call("eth_blockNumber")).toBe("0x10");
    expect(node.seen("/a")).toHaveLength(1);
    expect(node.seen("/b")).toHaveLength(1);
    node.off("/a");
  });

  it("gives the error of a method back as the error of the node, and does not change endpoint", async () => {
    node.on("/a", rpcError(3, "execution reverted: quota exceeded"));
    const client = clientForChain("probe", {
      credentialReader: none,
      timeoutMs: 5_000,
    });
    await expect(client.call("eth_call")).rejects.toMatchObject({
      name: "JsonRpcError",
      code: 3,
      message: "json-rpc: eth_call failed: execution reverted: quota exceeded",
    });
    expect(node.seen("/b")).toHaveLength(0);
    node.off("/a");
  });

  it("gives a method no endpoint can answer back as the error of the node", async () => {
    node.on("/a", rpcError(-32601, "Method not found"));
    node.on("/b", rpcError(-32601, "Method not found"));
    const client = clientForChain("probe", {
      credentialReader: none,
      timeoutMs: 5_000,
    });
    await expect(client.call("debug_traceBlock")).rejects.toMatchObject({
      code: -32601,
    });
    node.off("/a");
    node.off("/b");
  });

  it("fails with the error that names every endpoint when no endpoint serves", async () => {
    node.on("/a", limited());
    node.on("/b", html(503, "down"));
    const client = clientForChain("probe", {
      credentialReader: none,
      callTimeoutMs: 1_000,
      timeoutMs: 1_000,
    });
    await expect(client.call("eth_blockNumber")).rejects.toThrow(
      /a \[public\] [^\n]*limit[\s\S]*b \[public\] [^\n]*unavailable/,
    );
    node.off("/a");
    node.off("/b");
  });

  it("takes the order, the tier and the reader of the pool, and gives a call its timeout", async () => {
    const client = clientForChain("probe", {
      order: "account-first",
      credentialReader: readerOf({ TEST_KEY: HELD }),
      timeoutMs: 5_000,
    });
    expect(await client.call("eth_blockNumber")).toBe("0x10");
    expect(node.seen(`/k/${HELD}`)).toHaveLength(1);
    expect(node.seen("/a")).toHaveLength(0);
  });

  it("is built over a pool by hand as well", async () => {
    const pool = new RpcPool(publicChain(node, ["/a"]));
    const client = new JsonRpcClient({ url: pool.url, fetchImpl: pool.fetch });
    expect(await client.call("eth_blockNumber")).toBe("0x10");
    expect(pool.lastEndpoint()).toBe("a");
  });

  it("refuses a chain the registry does not hold", () => {
    expect(() => clientForChain("no-such-chain")).toThrow(ChainDefinitionError);
  });
});

describe("the check of the endpoints", () => {
  const CHECK_READ_METHODS = [
    "eth_chainId",
    "eth_blockNumber",
    "eth_getCode",
    "eth_getStorageAt",
    "eth_call",
  ];
  const none_ = { credentialReader: none };

  beforeEach(() => {
    loadChains(chainsFile({ chains: [probeChain()] }));
  });

  it("reads each active endpoint five times, one at a time, then once through the pool", async () => {
    // The second endpoint refuses its second read, as 1RPC answered.
    node.on("/b", (seen) =>
      node.seen("/b").length === 2 ? limited()(seen) : {},
    );
    const check = await checkChainEndpoints({
      network: "probe",
      poolOptions: none_,
    });
    expect(check.reads).toBe(5);
    expect(check.network).toBe("probe");
    expect(
      check.endpoints.map((endpoint) => [endpoint.provider, endpoint.answered]),
    ).toEqual([
      ["a", 5],
      ["b", 1],
    ]);
    expect(check.endpoints[1].failure).toEqual({
      read: 2,
      method: "eth_blockNumber",
      kind: "limit",
      detail:
        "HTTP 429: JSON-RPC -32005 You have reached the maximum API usage limit",
    });
    expect(check.endpoints[0].timesMs).toHaveLength(5);
    expect(check.endpoints[0].chainId).toBe(1n);
    expect(check.endpoints[0].blockNumber).toBe(16n);
    expect(check.notSet.map((endpoint) => endpoint.provider)).toEqual([
      "Keyed",
    ]);
    expect(methodsAt("/a")).toEqual([...CHECK_READ_METHODS, "eth_blockNumber"]);
    expect(methodsAt("/b")).toEqual(["eth_chainId", "eth_blockNumber"]);
    const reads = node
      .seen("/a")
      .slice(2, 5)
      .map((record) => record.request.params);
    expect(reads).toEqual([
      [DEPOSIT_CONTRACT, "latest"],
      [DEPOSIT_CONTRACT, "0x0", "latest"],
      [{ to: DEPOSIT_CONTRACT, data: "0xc5f2892f" }, "latest"],
    ]);
    expect(check.pooled).toEqual({
      method: "eth_blockNumber",
      ms: expect.any(Number),
      provider: "a",
      blockNumber: 16n,
    });
    expect(check.agreement.agree).toBe(true);
    // One endpoint did not answer every read.
    expect(chainCheckExitCode(check)).toBe(1);
    node.off("/b");
  });

  it("prints a markdown table: provider, tier, verdict, the times, the chain id and the block", async () => {
    node.on("/b", (seen) =>
      node.seen("/b").length === 2 ? limited()(seen) : {},
    );
    const check = await checkChainEndpoints({
      network: "probe",
      poolOptions: none_,
    });
    const table = formatChainCheck(check, new Date("2026-12-06T12:29:00.000Z"));
    const lines = table.split("\n");
    expect(lines[0]).toBe(
      "### Endpoints of `probe` (5 reads each, 2026-12-06T12:29:00.000Z)",
    );
    expect(lines[2]).toBe(
      "| Provider | Tier | Verdict | Median (ms) | Min (ms) | Max (ms) | Chain id | Block |",
    );
    expect(lines[4]).toMatch(
      /^\| a \| public \| answered 5 of 5 \| \d+ \| \d+ \| \d+ \| 1 \| 16 \|$/,
    );
    expect(lines[5]).toMatch(
      /^\| b \| public \| limit on read 2 \(eth_blockNumber\): HTTP 429: JSON-RPC -32005 You have reached the maximum API usage limit \| \d+ \| \d+ \| \d+ \| 1 \| — \|$/,
    );
    // A row that says it, and nothing more.
    expect(lines[6]).toBe(
      "| Keyed | account | not set, skipped | — | — | — | — | — |",
    );
    expect(lines[8]).toBe(
      "1 of 2 endpoints answered every one of the 5 reads, and they agree: chain id 1; their block numbers are at most 0 blocks apart (16 to 16).",
    );
    expect(lines[10]).toMatch(
      /^Through the pool: `eth_blockNumber` was answered by a at block 16 in \d+ ms\.$/,
    );
    node.off("/b");
  });

  it("finds an endpoint by its provider and its tier, so that a provider in both tiers has a row of its own in each", async () => {
    // The provider a is in both tiers: its public endpoint answers, and
    // its endpoint with an account has no variable set. The row of the
    // second must not show what the first answered.
    const base = publicChain(node, ["/a", "/b"]);
    const both = {
      ...base,
      name: "probe",
      endpoints: [
        ...base.endpoints,
        {
          provider: "a",
          tier: "account",
          url: node.url("/k/{credential}"),
          credentialEnv: "TEST_KEY",
          limit: "A free plan.",
        },
      ],
    };
    loadChains(chainsFile({ chains: [both] }));
    const check = await checkChainEndpoints({
      network: "probe",
      poolOptions: none_,
    });
    expect(
      check.endpoints.map((endpoint) => [endpoint.provider, endpoint.tier]),
    ).toEqual([
      ["a", "public"],
      ["b", "public"],
    ]);
    const lines = formatChainCheck(check).split("\n");
    expect(lines[4]).toMatch(/^\| a \| public \| answered 5 of 5 \|/);
    expect(lines[6]).toBe(
      "| a | account | not set, skipped | — | — | — | — | — |",
    );
  });

  it("says the endpoints are not in step when one is of another chain, or lags behind", async () => {
    const lagging =
      (chainId: string, block: string): Behavior =>
      (seen) => {
        const result =
          seen.request.method === "eth_chainId"
            ? chainId
            : seen.request.method === "eth_blockNumber"
              ? block
              : undefined;
        return result === undefined
          ? {}
          : {
              status: 200,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: seen.request.id,
                result,
              }),
            };
      };
    node.on("/b", lagging("0x2", "0x10"));
    const otherChain = await checkChainEndpoints({
      network: "probe",
      poolOptions: none_,
    });
    expect(otherChain.agreement).toEqual({
      agree: false,
      text: "2 of 2 endpoints answered every one of the 5 reads, and they are not in step: the chain ids seen differ: 1, 2.",
    });

    node.on("/b", lagging("0x1", "0x1000"));
    const lagged = await checkChainEndpoints({
      network: "probe",
      poolOptions: none_,
    });
    expect(lagged.agreement.agree).toBe(false);
    expect(lagged.agreement.text).toContain(
      "their block numbers are 4080 blocks apart (16 to 4096), more than 32",
    );
    expect(chainCheckExitCode(lagged)).toBe(1);
    node.off("/b");
  });

  it("exits with 0 when every endpoint answered and they agree", async () => {
    const check = await checkChainEndpoints({
      network: "probe",
      only: "public",
      poolOptions: none_,
    });
    expect(check.endpoints).toHaveLength(2);
    expect(check.notSet).toEqual([]);
    expect(check.agreement.agree).toBe(true);
    expect(chainCheckExitCode(check)).toBe(0);
  });

  it("keeps the endpoints whose provider contains the text of only, or whose tier is it, for the reads and for the pool", async () => {
    loadChains(chainsFile({ chains: [probeChain(["/alpha", "/beta"])] }));
    const onlyAlpha = await checkChainEndpoints({
      network: "probe",
      only: "alpha",
      poolOptions: none_,
    });
    expect(onlyAlpha.endpoints.map((endpoint) => endpoint.provider)).toEqual([
      "alpha",
    ]);
    expect(onlyAlpha.notSet).toEqual([]);
    expect(methodsAt("/beta")).toEqual([]);
    expect(onlyAlpha.pooled.provider).toBe("alpha");

    // The text is the name of a tier: "account" keeps the endpoints with an
    // account, and "PUBLIC", in any case, the public ones. A tier is named
    // whole: a letter of it keeps nothing.
    node.forget();
    const accounts = await checkChainEndpoints({
      network: "probe",
      only: "account",
      poolOptions: none_,
    });
    expect(accounts.endpoints).toEqual([]);
    expect(accounts.notSet.map((endpoint) => endpoint.provider)).toEqual([
      "Keyed",
    ]);
    expect(methodsAt("/alpha")).toEqual([]);
    expect(accounts.pooled.error).toContain("no endpoint of the chain");
    expect(accounts.agreement.text).toBe(
      "0 of 0 endpoints answered every one of the 5 reads: there is nothing to compare.",
    );

    node.forget();
    const publicOnly = await checkChainEndpoints({
      network: "probe",
      only: "PUBLIC",
      poolOptions: none_,
    });
    expect(publicOnly.endpoints.map((endpoint) => endpoint.provider)).toEqual([
      "alpha",
      "beta",
    ]);
    expect(publicOnly.notSet).toEqual([]);

    node.forget();
    const letter = await checkChainEndpoints({
      network: "probe",
      only: "b",
      poolOptions: none_,
    });
    expect(letter.endpoints.map((endpoint) => endpoint.provider)).toEqual([
      "beta",
    ]);
    expect(letter.notSet).toEqual([]);
    expect(methodsAt("/alpha")).toEqual([]);
  });

  it("checks an endpoint with an account when its variable is set, and prints no credential", async () => {
    node.on(`/k/${HELD}`, rpcError(-32005, `the limit of ${HELD} is reached`));
    const check = await checkChainEndpoints({
      network: "probe",
      only: "Keyed",
      poolOptions: { credentialReader: readerOf({ TEST_KEY: HELD }) },
    });
    // Its first read, which it refused, and the read through the pool.
    expect(node.seen(`/k/${HELD}`)).toHaveLength(2);
    expect(check.endpoints[0].failure?.detail).toBe(
      "JSON-RPC -32005 the limit of {credential} is reached",
    );
    const table = formatChainCheck(check);
    expect(table).toContain(
      "limit on read 1 (eth_chainId): JSON-RPC -32005 the limit of {credential} is reached",
    );
    expect(table).not.toContain(HELD);
    expect(JSON.stringify(check)).not.toContain(HELD);
    node.off(`/k/${HELD}`);
  });

  it("makes as many reads as asked, round again through them", async () => {
    const seven = await checkChainEndpoints({
      network: "probe",
      only: "a",
      reads: 7,
      poolOptions: none_,
    });
    expect(seven.endpoints[0].answered).toBe(7);
    expect(methodsAt("/a")).toEqual([
      ...CHECK_READ_METHODS,
      "eth_chainId",
      "eth_blockNumber",
      "eth_blockNumber",
    ]);
    node.forget();
    const one = await checkChainEndpoints({
      network: "probe",
      only: "a",
      reads: 1,
      poolOptions: none_,
    });
    expect(methodsAt("/a")).toEqual(["eth_chainId", "eth_blockNumber"]);
    expect(one.agreement.text).toBe(
      "1 of 1 endpoint answered every one of the 1 reads, and they agree: chain id 1.",
    );
  });

  it("dates the table from the moment its reads began, and writes no markup in a cell", async () => {
    node.on("/a", rpcError(-32000, "invalid <input>"));
    const before = Date.now();
    const check = await checkChainEndpoints({
      network: "probe",
      only: "a",
      poolOptions: none_,
    });
    expect(check.at.getTime()).toBeGreaterThanOrEqual(before);
    expect(check.at.getTime()).toBeLessThanOrEqual(Date.now());
    const table = formatChainCheck(check);
    expect(table).toContain(`(5 reads each, ${check.at.toISOString()})`);
    expect(table).toContain(
      "error on read 1 (eth_chainId): the node answered with an error: invalid &lt;input&gt;",
    );
    expect(table).not.toContain("<input>");
    node.off("/a");
  });

  it("reads the arguments of the command", () => {
    expect(parseCheckArguments([])).toEqual({
      network: "ethereum",
      reads: 5,
      only: undefined,
    });
    expect(
      parseCheckArguments([
        "--network",
        "sepolia",
        "--reads=3",
        "--only",
        "account",
      ]),
    ).toEqual({ network: "sepolia", reads: 3, only: "account" });
    for (const argv of [
      ["--reads", "0"],
      ["--reads", "x"],
      ["--reads", "101"],
      ["--only"],
      ["--network"],
      ["--other", "x"],
      ["extra"],
    ]) {
      expect(() => parseCheckArguments(argv)).toThrow();
    }
  });
});

describe("the relay for a node that forks", () => {
  let relay: RpcRelay | undefined;

  beforeEach(() => {
    loadChains(chainsFile({ chains: [probeChain()] }));
  });

  afterEach(async () => {
    await relay?.close();
    relay = undefined;
  });

  /** Starts the relay on any free port; a call of the pool is given a short time, so that a refusal is at once. */
  const start = async (poolOptions: RpcPoolOptions = {}): Promise<RpcRelay> => {
    relay = await startRpcRelay({
      port: 0,
      network: "probe",
      poolOptions: {
        credentialReader: none,
        callTimeoutMs: 1_000,
        ...poolOptions,
      },
    });
    return relay;
  };

  it("listens on the loopback interface only, and forwards a request to the pool as it came", async () => {
    const running = await start();
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(running.port).toBeGreaterThan(0);
    expect(running.chain).toBe("probe");
    expect(await post(running.url, REQUEST("eth_blockNumber"))).toEqual({
      status: 200,
      text: JSON.stringify({ jsonrpc: "2.0", id: 7, result: "0x10" }),
    });
    expect(node.seen("/a")[0].body).toBe(REQUEST("eth_blockNumber"));
    expect(running.statistics()[0].served).toBe(1);
  });

  it("changes endpoint under the node, tells of it in a line, and counts it in the statistics", async () => {
    node.on("/a", limited());
    const lines: string[] = [];
    const running = await start({
      onFailover: (event) => lines.push(formatFailover(event)),
    });
    const answer = await post(running.url, REQUEST("eth_blockNumber"));
    expect(JSON.parse(answer.text).result).toBe("0x10");
    expect(lines).toEqual([
      `failover on probe: a [public] 127.0.0.1:${node.port} limit (HTTP 429: JSON-RPC -32005 You have reached the maximum API usage limit) -> b (eth_blockNumber)`,
    ]);
    const statistics = formatStatistics(running.statistics());
    expect(statistics.split("\n")[0]).toBe(
      "| Provider | Tier | Host | Attempts | Served | Limit | Unavailable | Unsupported | Set aside (ms) |",
    );
    expect(statistics.split("\n")[2]).toMatch(
      new RegExp(
        `^\\| a \\| public \\| 127\\.0\\.0\\.1:${node.port} \\| 1 \\| 0 \\| 1 \\| 0 \\| 0 \\| \\d+ \\|$`,
      ),
    );
    expect(statistics.split("\n")[3]).toMatch(
      new RegExp(
        `^\\| b \\| public \\| 127\\.0\\.0\\.1:${node.port} \\| 1 \\| 1 \\| 0 \\| 0 \\| 0 \\| 0 \\|$`,
      ),
    );
    node.off("/a");
  });

  it("forwards a batch one request at a time, and answers the array of the answers", async () => {
    const running = await start();
    const answer = await post(
      running.url,
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] },
        { jsonrpc: "2.0", id: 2, method: "eth_chainId", params: [] },
      ]),
    );
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual([
      { jsonrpc: "2.0", id: 1, result: "0x10" },
      { jsonrpc: "2.0", id: 2, result: "0x1" },
    ]);
    expect(methodsAt("/a")).toEqual(["eth_blockNumber", "eth_chainId"]);
  });

  it("answers a request no endpoint served with an error that names every endpoint, and never a credential", async () => {
    node.on("/a", limited());
    node.on("/b", html(503, "down"));
    const running = await start();
    const answer = await post(running.url, REQUEST("eth_blockNumber", 9));
    expect(answer.status).toBe(502);
    expect(JSON.parse(answer.text)).toEqual({
      jsonrpc: "2.0",
      id: 9,
      error: {
        code: -32000,
        message: expect.stringMatching(
          /^every endpoint is set aside[\s\S]*a \[public\] [^\n]*limit[\s\S]*b \[public\] [^\n]*unavailable/,
        ),
      },
    });
    node.off("/a");
    node.off("/b");

    // Through an endpoint with an account whose answer echoes the credential.
    node.on(`/k/${HELD}`, (seen) => ({
      status: 429,
      body: `no good: ${seen.path}`,
    }));
    const lines: string[] = [];
    const keyed = await start({
      only: "account",
      credentialReader: readerOf({ TEST_KEY: HELD }),
      onFailover: (event) => lines.push(formatFailover(event)),
    });
    const refused = await post(keyed.url, REQUEST("eth_blockNumber"));
    expect(refused.status).toBe(502);
    expect(refused.text).not.toContain(HELD);
    expect(refused.text).toContain("{credential}");
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(HELD);
    expect(formatStatistics(keyed.statistics())).not.toContain(HELD);
    node.off(`/k/${HELD}`);
  });

  it("answers a body that is not JSON, or a request that is not a POST, with an error of the relay", async () => {
    const running = await start();
    const notJson = await post(running.url, "not a request");
    expect(notJson.status).toBe(400);
    expect(JSON.parse(notJson.text).error.code).toBe(-32700);
    const get = await fetch(running.url);
    expect(get.status).toBe(405);
    expect(JSON.parse(await get.text()).error.code).toBe(-32000);
    expect(methodsAt("/a")).toEqual([]);
  });

  it("stops listening when it is closed", async () => {
    const running = await start();
    const url = running.url;
    expect(await post(url, REQUEST("eth_blockNumber"))).toEqual({
      status: 200,
      text: JSON.stringify({ jsonrpc: "2.0", id: 7, result: "0x10" }),
    });
    await running.close();
    relay = undefined;
    await expect(post(url, REQUEST("eth_blockNumber"))).rejects.toThrow();
  });

  it("refuses a port that is taken, and reads the arguments of the command", async () => {
    const running = await start();
    await expect(
      startRpcRelay({ port: running.port, network: "probe" }),
    ).rejects.toThrow(/already in use/);
    expect(parseRelayArguments([])).toEqual({
      port: 8546,
      network: "ethereum",
      order: "public-first",
    });
    expect(
      parseRelayArguments([
        "--port",
        "0",
        "--network=probe",
        "--order",
        "account-first",
      ]),
    ).toEqual({ port: 0, network: "probe", order: "account-first" });
    for (const argv of [
      ["--port", "70000"],
      ["--port", "-1"],
      ["--port"],
      ["--order", "first"],
      ["--other", "x"],
    ]) {
      expect(() => parseRelayArguments(argv)).toThrow();
    }
    await expect(
      startRpcRelay({ port: 0, network: "no-such-chain" }),
    ).rejects.toThrow(ChainDefinitionError);
  });
});

afterAll(async () => {
  loadChains();
  await node.close();
  for (const directory of scratch) {
    rmSync(directory, { recursive: true, force: true });
  }
});
