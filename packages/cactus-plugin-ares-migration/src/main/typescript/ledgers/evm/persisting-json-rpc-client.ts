/*
 * A JSON-RPC client that persists what it reads, so that a run that dies
 * does not repeat its reads: the evaluation reads real chain state through
 * a remote node, once.
 *
 * Only reads that the chain answers the same way at the same block are
 * persisted: the methods listed in PERSISTED_METHODS, called with a block
 * number or a block hash. A call with "latest", "pending" or "finalized",
 * and every method that changes state or reports the present (gas price,
 * nonce, estimates, sends), always reaches the node.
 *
 * Every answer is one JSON file under the cache directory, named by the
 * digest of the chain, the method and the parameters, and written atomically
 * (a temporary file that is renamed). A file that cannot be read back is
 * ignored and the read is made again.
 */

import { createHash } from "crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { join, resolve } from "path";

import { JsonRpcClient, JsonRpcError, quantityOf } from "./json-rpc-client";

/**
 * The methods whose answers are persisted, and where each takes the block
 * it reads: the last parameter, the first one, the second one, inside the
 * object of a filter, or none (a read keyed by a hash never changes).
 */
export const PERSISTED_METHODS: ReadonlyMap<
  string,
  "last" | "first" | "second" | "filter" | "none"
> = new Map([
  ["eth_getBalance", "last"],
  ["eth_getCode", "last"],
  ["eth_getStorageAt", "last"],
  ["eth_getTransactionCount", "last"],
  ["eth_call", "last"],
  ["eth_getProof", "last"],
  ["eth_getBlockByNumber", "first"],
  ["eth_getBlockByHash", "first"],
  ["debug_storageRangeAt", "first"],
  ["debug_traceBlockByNumber", "first"],
  ["debug_traceCall", "second"],
  ["eth_getLogs", "filter"],
  ["eth_getTransactionByHash", "none"],
  ["eth_getTransactionReceipt", "none"],
  ["debug_traceTransaction", "none"],
]);

/** The block tags that name the present: a read under one is never persisted. */
const PRESENT_TAGS: ReadonlySet<string> = new Set([
  "latest",
  "pending",
  "finalized",
  "safe",
  "earliest",
]);

/** Whether a value is a block tag that names the present. */
function isPresentTag(value: unknown): boolean {
  return typeof value === "string" && PRESENT_TAGS.has(value);
}

/** Whether a value names a block: a number or a hash in hex. */
function isBlockReference(value: unknown): boolean {
  return typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value);
}

/** Whether some value inside `value` satisfies `test`. */
function someDeep(value: unknown, test: (leaf: unknown) => boolean): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => someDeep(item, test));
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value as Record<string, unknown>).some((item) =>
      someDeep(item, test),
    );
  }
  return test(value);
}

/**
 * Whether a call is a read that the chain answers the same way at the same
 * block: one of the persisted methods, called with a block number or a
 * block hash where it takes its block, and without any tag that names the
 * present.
 */
export function isPersistable(
  method: string,
  params: readonly unknown[],
): boolean {
  const block = PERSISTED_METHODS.get(method);
  if (block === undefined) {
    return false;
  }
  if (someDeep(params, isPresentTag)) {
    return false;
  }
  if (block === "none") {
    return true;
  }
  if (block === "filter") {
    const filter = params[0];
    if (typeof filter !== "object" || filter === null) {
      return false;
    }
    const { fromBlock, toBlock } = filter as Record<string, unknown>;
    return isBlockReference(fromBlock) && isBlockReference(toBlock);
  }
  if (block === "last" && params.length < 2) {
    // The block would be the only parameter: the call is incomplete.
    return false;
  }
  const index =
    block === "first" ? 0 : block === "second" ? 1 : params.length - 1;
  return isBlockReference(params[index]);
}

export interface PersistingJsonRpcClientOptions {
  /** The client that reaches the node. */
  readonly inner: JsonRpcClient;
  /** The directory of the cache; created when missing. */
  readonly cacheDirectory: string;
  /** The identifier of the chain, for the names of the files; read from the node when omitted. */
  readonly chainId?: bigint;
}

interface CacheEntry {
  readonly version: 1;
  readonly chainId: string;
  readonly method: string;
  readonly params: readonly unknown[];
  readonly result: unknown;
  readonly fetchedAt: string;
}

/** What one client did, for the report of a run. */
export interface PersistenceStats {
  /** The calls answered from the cache. */
  readonly hits: number;
  /** The calls that reached the node and were persisted. */
  readonly misses: number;
  /** The calls that reached the node and were not persisted. */
  readonly bypassed: number;
}

export class PersistingJsonRpcClient {
  private readonly inner: JsonRpcClient;
  private readonly directory: string;
  private chainId: bigint | undefined;
  private hits = 0;
  private misses = 0;
  private bypassed = 0;

  constructor(options: PersistingJsonRpcClientOptions) {
    this.inner = options.inner;
    this.directory = resolve(options.cacheDirectory);
    this.chainId = options.chainId;
  }

  /** The calls answered from the cache, made and persisted, or not persisted. */
  stats(): PersistenceStats {
    return {
      hits: this.hits,
      misses: this.misses,
      bypassed: this.bypassed,
    };
  }

  /** The files of the cache directory (for a report). */
  countPersisted(): number {
    if (!existsSync(this.directory)) {
      return 0;
    }
    let count = 0;
    for (const shard of readdirSync(this.directory)) {
      const shardPath = join(this.directory, shard);
      if (statSync(shardPath).isDirectory()) {
        count += readdirSync(shardPath).filter((name) =>
          name.endsWith(".json"),
        ).length;
      }
    }
    return count;
  }

  async call<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    if (!isPersistable(method, params)) {
      this.bypassed += 1;
      return this.inner.call<T>(method, params);
    }
    const chainId = await this.readChainId();
    const path = this.pathOf(chainId, method, params);
    const cached = readEntry(path);
    if (cached !== null) {
      this.hits += 1;
      return cached.result as T;
    }
    const result = await this.inner.call<T>(method, params);
    this.misses += 1;
    writeEntry(path, {
      version: 1,
      chainId: chainId.toString(),
      method,
      params,
      result,
      fetchedAt: new Date().toISOString(),
    });
    return result;
  }

  private async readChainId(): Promise<bigint> {
    if (this.chainId === undefined) {
      this.chainId = quantityOf(
        await this.inner.call("eth_chainId"),
        "the chain identifier",
      );
    }
    return this.chainId;
  }

  private pathOf(
    chainId: bigint,
    method: string,
    params: readonly unknown[],
  ): string {
    const key = JSON.stringify([chainId.toString(), method, params]);
    const digest = createHash("sha256").update(key, "utf8").digest("hex");
    // One directory per the first two digits, so that a large cache stays listable.
    return join(this.directory, digest.slice(0, 2), `${digest}.json`);
  }
}

function readEntry(path: string): CacheEntry | null {
  if (!existsSync(path)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as CacheEntry).version === 1 &&
      "result" in parsed
    ) {
      return parsed as CacheEntry;
    }
  } catch (error) {
    void error;
  }
  return null;
}

function writeEntry(path: string, entry: CacheEntry): void {
  const shard = resolve(path, "..");
  mkdirSync(shard, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(entry)}\n`, "utf8");
  renameSync(temporary, path);
}

/** Removes a cache directory; for tests and for a run that starts over. */
export function clearCache(cacheDirectory: string): void {
  rmSync(resolve(cacheDirectory), { recursive: true, force: true });
}

export { JsonRpcError };
