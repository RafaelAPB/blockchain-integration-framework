/*
 * The JSON-RPC client that persists its reads: a read at a block is made
 * once and then answered from the cache, across clients (a run that died
 * and starts again does not repeat it); anything that names the present, or
 * that changes state, always reaches the node.
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  PERSISTED_METHODS,
  PersistingJsonRpcClient,
  clearCache,
  isPersistable,
} from "../../../main/typescript/ledgers/evm/persisting-json-rpc-client";
import {
  JsonRpcClient,
  JsonRpcError,
  FetchLike,
} from "../../../main/typescript/ledgers/evm/json-rpc-client";

const BLOCK = "0x10";

/** A node that counts its calls, answers by method, and can be told to fail. */
function fakeNode(chainId: bigint, answers: Record<string, unknown> = {}) {
  const calls: string[] = [];
  let failing = false;
  const fetchImpl: FetchLike = async (_url, init) => {
    const body = JSON.parse(init.body) as {
      id: number;
      method: string;
      params: readonly unknown[];
    };
    calls.push(`${body.method} ${JSON.stringify(body.params)}`);
    let result: unknown;
    if (body.method === "eth_chainId") {
      result = `0x${chainId.toString(16)}`;
    } else if (failing) {
      const text = JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32000, message: "node busy" },
      });
      return { ok: true, status: 200, text: async () => text };
    } else {
      result =
        answers[body.method] ??
        `answer of ${body.method} to ${JSON.stringify(body.params)}`;
    }
    const text = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
    return { ok: true, status: 200, text: async () => text };
  };
  const inner = new JsonRpcClient({ url: "http://node.test", fetchImpl });
  return {
    calls,
    inner,
    fail(on: boolean): void {
      failing = on;
    },
  };
}

describe("Persisting JSON-RPC client", () => {
  const directories: string[] = [];
  const directory = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "ares-rpc-cache-"));
    directories.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of directories) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("what is persisted: a read at a block, never a tag that names the present", () => {
    expect(isPersistable("eth_getStorageAt", ["0xa", "0x0", BLOCK])).toBe(true);
    expect(isPersistable("eth_getBalance", ["0xa", "latest"])).toBe(false);
    expect(isPersistable("eth_getBalance", ["0xa", "pending"])).toBe(false);
    expect(isPersistable("eth_getBalance", ["0xa"])).toBe(false);
    expect(isPersistable("eth_getBalance", ["0xa", "0xb"])).toBe(true);
    expect(isPersistable("debug_traceCall", [{ to: "0xa" }, BLOCK])).toBe(true);
    expect(isPersistable("debug_traceCall", [{ to: "0xa" }, "latest"])).toBe(
      false,
    );
    expect(isPersistable("eth_getTransactionReceipt", [BLOCK])).toBe(true);
    expect(isPersistable("eth_getLogs", [{ fromBlock: BLOCK }])).toBe(false);
    expect(isPersistable("eth_getLogs", [{}])).toBe(false);
    expect(
      isPersistable("eth_getLogs", [
        { fromBlock: BLOCK, toBlock: BLOCK, address: "0xa" },
      ]),
    ).toBe(true);
    expect(
      isPersistable("eth_getLogs", [{ fromBlock: BLOCK, toBlock: "latest" }]),
    ).toBe(false);
    expect(
      isPersistable("debug_storageRangeAt", [BLOCK, "0xa", "0x0", 100]),
    ).toBe(true);
    expect(isPersistable("eth_call", [{ to: "0xa", data: "0x" }, BLOCK])).toBe(
      true,
    );
    expect(
      isPersistable("eth_call", [{ to: "0xa", data: "0x" }, "latest"]),
    ).toBe(false);
    for (const method of [
      "eth_gasPrice",
      "eth_sendRawTransaction",
      "eth_estimateGas",
      "eth_chainId",
    ]) {
      expect(isPersistable(method, [BLOCK])).toBe(false);
      expect(PERSISTED_METHODS.has(method)).toBe(false);
    }
  });

  test("a read at a block is made once; a new client answers it from the cache", async () => {
    const node = fakeNode(1n);
    const cache = directory();
    const first = new PersistingJsonRpcClient({
      inner: node.inner,
      cacheDirectory: cache,
    });
    expect(await first.call("eth_getStorageAt", ["0xa", "0x0", BLOCK])).toBe(
      'answer of eth_getStorageAt to ["0xa","0x0","0x10"]',
    );
    expect(await first.call("eth_getStorageAt", ["0xa", "0x0", BLOCK])).toBe(
      'answer of eth_getStorageAt to ["0xa","0x0","0x10"]',
    );
    // The process died: a new client, the same directory.
    const second = new PersistingJsonRpcClient({
      inner: node.inner,
      cacheDirectory: cache,
    });
    expect(await second.call("eth_getStorageAt", ["0xa", "0x0", BLOCK])).toBe(
      'answer of eth_getStorageAt to ["0xa","0x0","0x10"]',
    );
    expect(
      node.calls.filter((call) => call.startsWith("eth_getStorageAt")),
    ).toHaveLength(1);
    expect(first.stats()).toEqual({ hits: 1, misses: 1, bypassed: 0 });
    expect(second.stats()).toEqual({ hits: 1, misses: 0, bypassed: 0 });
    expect(first.countPersisted()).toBe(1);
  });

  test("the file of a read names the chain, the method and the parameters", async () => {
    const node = fakeNode(1n, { eth_getBalance: "0x1234" });
    const cache = directory();
    const client = new PersistingJsonRpcClient({
      inner: node.inner,
      cacheDirectory: cache,
    });
    expect(await client.call("eth_getBalance", ["0xa", BLOCK])).toBe("0x1234");
    const shard = readdirSync(cache)[0];
    const file = readdirSync(join(cache, shard as string))[0];
    const entry = JSON.parse(
      readFileSync(join(cache, shard as string, file as string), "utf8"),
    ) as Record<string, unknown>;
    expect(entry).toMatchObject({
      version: 1,
      chainId: "1",
      method: "eth_getBalance",
      params: ["0xa", BLOCK],
      result: "0x1234",
    });
    expect(typeof entry.fetchedAt).toBe("string");
  });

  test("reads that name the present, and every other method, always reach the node", async () => {
    const node = fakeNode(1n, { eth_gasPrice: "0x1", eth_getBalance: "0x1" });
    const client = new PersistingJsonRpcClient({
      inner: node.inner,
      cacheDirectory: directory(),
      chainId: 1n,
    });
    for (let i = 0; i < 3; i += 1) {
      await client.call("eth_getBalance", ["0xa", "latest"]);
      await client.call("eth_gasPrice");
      await client.call("eth_estimateGas", [{ to: "0xa" }]);
      await client.call("eth_sendRawTransaction", ["0xdead"]);
    }
    expect(
      node.calls.filter((call) => call.startsWith("eth_getBalance")),
    ).toHaveLength(3);
    expect(
      node.calls.filter((call) => call.startsWith("eth_gasPrice")),
    ).toHaveLength(3);
    expect(
      node.calls.filter((call) => call.startsWith("eth_estimateGas")),
    ).toHaveLength(3);
    expect(
      node.calls.filter((call) => call.startsWith("eth_sendRawTransaction")),
    ).toHaveLength(3);
    expect(client.stats()).toEqual({ hits: 0, misses: 0, bypassed: 12 });
    expect(client.countPersisted()).toBe(0);
  });

  test("a read that fails is not persisted", async () => {
    const node = fakeNode(1n);
    const cache = directory();
    const client = new PersistingJsonRpcClient({
      inner: node.inner,
      cacheDirectory: cache,
    });
    node.fail(true);
    await expect(
      client.call("eth_getCode", ["0xa", BLOCK]),
    ).rejects.toBeInstanceOf(JsonRpcError);
    expect(client.countPersisted()).toBe(0);
    node.fail(false);
    expect(await client.call("eth_getCode", ["0xa", BLOCK])).toContain(
      "eth_getCode",
    );
    expect(
      node.calls.filter((call) => call.startsWith("eth_getCode")),
    ).toHaveLength(2);
  });

  test("a file that cannot be read back is ignored and made again", async () => {
    const node = fakeNode(1n, { eth_getCode: "0x6001" });
    const cache = directory();
    const client = new PersistingJsonRpcClient({
      inner: node.inner,
      cacheDirectory: cache,
    });
    await client.call("eth_getCode", ["0xa", BLOCK]);
    const shard = readdirSync(cache)[0] as string;
    const file = join(
      cache,
      shard,
      readdirSync(join(cache, shard))[0] as string,
    );
    writeFileSync(file, "{ not json", "utf8");
    expect(await client.call("eth_getCode", ["0xa", BLOCK])).toBe("0x6001");
    expect(
      node.calls.filter((call) => call.startsWith("eth_getCode")),
    ).toHaveLength(2);
    writeFileSync(file, JSON.stringify({ version: 2 }), "utf8");
    await client.call("eth_getCode", ["0xa", BLOCK]);
    expect(
      node.calls.filter((call) => call.startsWith("eth_getCode")),
    ).toHaveLength(3);
  });

  test("the parameters, the block and the chain tell the files apart", async () => {
    const cache = directory();
    const one = fakeNode(1n);
    const two = fakeNode(2n);
    const onOne = new PersistingJsonRpcClient({
      inner: one.inner,
      cacheDirectory: cache,
    });
    const onTwo = new PersistingJsonRpcClient({
      inner: two.inner,
      cacheDirectory: cache,
    });
    await onOne.call("eth_getBalance", ["0xa", BLOCK]);
    await onOne.call("eth_getBalance", ["0xb", BLOCK]);
    await onOne.call("eth_getBalance", ["0xa", "0x11"]);
    await onTwo.call("eth_getBalance", ["0xa", BLOCK]);
    expect(
      one.calls.filter((call) => call.startsWith("eth_getBalance")),
    ).toHaveLength(3);
    expect(
      two.calls.filter((call) => call.startsWith("eth_getBalance")),
    ).toHaveLength(1);
    expect(onOne.countPersisted()).toBe(4);
    expect(existsSync(join(cache, readdirSync(cache)[0] as string))).toBe(true);
  });

  test("the cache can be cleared", async () => {
    const node = fakeNode(1n);
    const cache = directory();
    const client = new PersistingJsonRpcClient({
      inner: node.inner,
      cacheDirectory: cache,
    });
    await client.call("eth_getBalance", ["0xa", BLOCK]);
    expect(client.countPersisted()).toBe(1);
    clearCache(cache);
    expect(client.countPersisted()).toBe(0);
    await client.call("eth_getBalance", ["0xa", BLOCK]);
    expect(
      node.calls.filter((call) => call.startsWith("eth_getBalance")),
    ).toHaveLength(2);
  });
});
