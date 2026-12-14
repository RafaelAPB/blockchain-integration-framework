/*
 * What a client of an EVM node sends and keeps, without a node: the views
 * it reads, one by one as a run reads them and several to a request as a
 * reader outside a run does (views, getMany), and the bytes of the calldata
 * of what it sent (calldataBytesOf), which a report counts without asking
 * the node.
 *
 * The node of the tests is a fetch: it answers what a client asks and
 * keeps what it was asked, in the order it was asked. What the local node
 * answers to a batch, and that a reading in batches is the reading it
 * replaces, is checked by the suites on the node.
 */

import {
  encodeArguments,
  encodeCall,
} from "../../../main/typescript/ledgers/evm/abi";
import {
  JsonRpcEscrow,
  signerFromKey,
} from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import {
  FetchLike,
  MAX_BATCH_SIZE,
} from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { JsonRpcKvStore } from "../../../main/typescript/ledgers/evm/json-rpc-kv-store";
import { JsonRpcTargetLedger } from "../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import {
  bytesToHex,
  hexToBytes,
} from "../../../main/typescript/ledgers/evm/hex";
import { keccak256 } from "../../../main/typescript/ledgers/evm/legacy-transaction";

/** The URL of the node the tests name: no test of the unit tier reaches a node. */
const URL = "http://node.test";
const CHAIN_ID = 1;

/** An address of a contract on the node of the tests. */
const CONTRACT = `0x${"cd".repeat(20)}`;

/** The account that writes on the node of the tests. */
const WRITER = signerFromKey(
  new Uint8Array(Buffer.from(`${"7a".repeat(32)}`, "hex")),
);

/** A request as the node of the tests took it. */
interface Asked {
  readonly id: number;
  readonly method: string;
  readonly params: readonly unknown[];
}

/** What the node of the tests answers a request: a result, or the message of an error. */
type Answer = { readonly result: unknown } | { readonly failure: string };

/**
 * The node of the tests: it answers each request of a body through
 * `answer`, by identifier, and keeps the bodies it took and the requests
 * they carried. A request alone is answered alone.
 */
function nodeOf(answer: (asked: Asked) => Answer | Promise<Answer>) {
  const bodies: string[] = [];
  const asked: Asked[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    bodies.push(init.body);
    const parsed = JSON.parse(init.body) as Asked | Asked[];
    const batched = Array.isArray(parsed);
    const requests = batched ? parsed : [parsed];
    const envelopes: unknown[] = [];
    for (const request of requests) {
      asked.push(request);
      const given = await answer(request);
      envelopes.push(
        "result" in given
          ? { jsonrpc: "2.0", id: request.id, result: given.result }
          : {
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32000, message: given.failure },
            },
      );
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(batched ? envelopes : envelopes[0]),
    };
  };
  return { fetchImpl, bodies, asked };
}

/** How many requests each body carried, in order. */
const sizesOf = (bodies: readonly string[]): number[] =>
  bodies.map((body) => {
    const parsed = JSON.parse(body) as unknown;
    return Array.isArray(parsed) ? parsed.length : 1;
  });

/** Views that read apart: the calldata of each is its index, four bytes long. */
const callsOf = (count: number): Uint8Array[] =>
  Array.from(
    { length: count },
    (_, index) => new Uint8Array([(index + 1) % 256, index >> 8, 0, 0]),
  );

/** The node answering a view with its own calldata: a reading comes back in the order it asked. */
const echo = (asked: Asked): Answer => ({
  result: (asked.params[0] as { readonly data: string }).data,
});

/** The parameters of the reading of a view, as a client sends them. */
const viewParams = (data: Uint8Array): unknown[] => [
  { to: CONTRACT, data: bytesToHex(data) },
  "latest",
];

describe("the views a client of a node reads", () => {
  test("are a request each, asked for one once the one before is answered, unless the client is told to batch them", async () => {
    let release: () => void = () => undefined;
    const firstAnswered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const node = nodeOf(async (asked) => {
      if (asked.id === 1) {
        await firstAnswered;
      }
      return echo(asked);
    });
    const client = new JsonRpcEscrow({
      url: URL,
      chainId: CHAIN_ID,
      fetchImpl: node.fetchImpl,
    });
    const calls = callsOf(3);
    const reading = client.views(CONTRACT, calls);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The second view is not asked for while the first has no answer.
    expect(node.asked).toHaveLength(1);
    release();
    expect(await reading).toEqual(calls);
    expect(node.bodies.map((body) => JSON.parse(body))).toEqual(
      calls.map((data, index) => ({
        jsonrpc: "2.0",
        id: index + 1,
        method: "eth_call",
        params: viewParams(data),
      })),
    );
    expect(sizesOf(node.bodies)).toEqual([1, 1, 1]);
  });

  test("go several to a request, as many as the client was told, with the results in the order of the views", async () => {
    const node = nodeOf(echo);
    const client = new JsonRpcEscrow({
      url: URL,
      chainId: CHAIN_ID,
      fetchImpl: node.fetchImpl,
      readBatchSize: 2,
    });
    const calls = callsOf(5);
    expect(await client.views(CONTRACT, calls)).toEqual(calls);
    expect(sizesOf(node.bodies)).toEqual([2, 2, 1]);
    expect(
      node.bodies.map((body) =>
        (JSON.parse(body) as Asked[]).map((request) => request.id),
      ),
    ).toEqual([[1, 2], [3, 4], [5]]);
    // The views of one request are the views of one block.
    expect(
      (JSON.parse(node.bodies[0] ?? "") as Asked[]).map(
        (request) => request.params,
      ),
    ).toEqual([
      viewParams(calls[0] as Uint8Array),
      viewParams(calls[1] as Uint8Array),
    ]);
  });

  test("take the size a reading names over the one the client was told, and no view is no request", async () => {
    const node = nodeOf(echo);
    const client = new JsonRpcEscrow({
      url: URL,
      chainId: CHAIN_ID,
      fetchImpl: node.fetchImpl,
      readBatchSize: 3,
    });
    const calls = callsOf(7);
    expect(await client.views(CONTRACT, calls, MAX_BATCH_SIZE)).toEqual(calls);
    expect(sizesOf(node.bodies)).toEqual([7]);
    // The size the client was told: a reading that names none.
    const more = callsOf(4);
    expect(await client.views(CONTRACT, more)).toEqual(more);
    expect(sizesOf(node.bodies)).toEqual([7, 3, 1]);
    // One: a request a view.
    const last = callsOf(2);
    expect(await client.views(CONTRACT, last, 1)).toEqual(last);
    expect(sizesOf(node.bodies)).toEqual([7, 3, 1, 1, 1]);
    expect(await client.views(CONTRACT, [], 4)).toEqual([]);
    expect(node.bodies).toHaveLength(5);
  });

  test("a batch size that is not an integer of at least one is refused before the node is reached", () => {
    for (const readBatchSize of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(
        () =>
          new JsonRpcEscrow({
            url: URL,
            chainId: CHAIN_ID,
            readBatchSize,
          }),
      ).toThrow(
        "evm: the size of a batch of views is an integer of at least one",
      );
    }
  });

  test("the error the node answers to one view of a request is the failure of the reading", async () => {
    const node = nodeOf((asked) =>
      asked.id === 2 ? { failure: "execution reverted" } : echo(asked),
    );
    const client = new JsonRpcEscrow({
      url: URL,
      chainId: CHAIN_ID,
      fetchImpl: node.fetchImpl,
      readBatchSize: 4,
    });
    await expect(client.views(CONTRACT, callsOf(3))).rejects.toThrow(
      "json-rpc: eth_call failed: execution reverted",
    );
    // Every view was read together: the failure of one is the failure of all.
    expect(node.bodies).toHaveLength(1);
  });
});

describe("the store of a baseline on a node", () => {
  /** What the store of the tests holds: a value by key, and the empty string for any other key. */
  const held: Readonly<Record<string, string>> = {
    "holder:1": "1",
    "holder:2": "250",
    "holder:4": "",
  };
  const utf8 = (text: string): Uint8Array =>
    new Uint8Array(Buffer.from(text, "utf8"));

  /**
   * The node of the tests: a reading of get(string) is answered with the
   * value the store holds for the key, as the ABI encodes a string.
   */
  const node = () => {
    const answers = new Map<string, string>(
      [...Object.keys(held), "holder:3"].map((key) => [
        bytesToHex(encodeCall("get(string)", [utf8(key)])),
        bytesToHex(encodeArguments("get(string)", [utf8(held[key] ?? "")])),
      ]),
    );
    return nodeOf((asked) => ({
      result:
        answers.get(
          String((asked.params[0] as { readonly data: string }).data),
        ) ?? bytesToHex(encodeArguments("get(string)", [utf8("")])),
    }));
  };

  test("reads the values of many keys in the order of the keys, several to a request as the store was told, and answers what get() answers for each", async () => {
    const serving = node();
    const keys = [...Object.keys(held), "holder:3"];
    const store = new JsonRpcKvStore({
      ledgerId: "store",
      url: URL,
      chainId: CHAIN_ID,
      storeAddress: CONTRACT,
      writer: WRITER,
      fetchImpl: serving.fetchImpl,
      readBatchSize: 2,
    });
    const expected = ["1", "250", "", ""];
    expect(await store.getMany(keys)).toEqual(expected);
    expect(sizesOf(serving.bodies)).toEqual([2, 2]);
    // Each is what get() answers for its key: a key that is absent is the empty string.
    for (const [index, key] of keys.entries()) {
      expect(await store.get(key)).toBe(expected[index]);
    }
    expect(await store.getMany([])).toEqual([]);
    expect(sizesOf(serving.bodies)).toEqual([2, 2, 1, 1, 1, 1]);
  });
});

describe("the ledger of the escrow of a run", () => {
  const ledgerOf = (overrides: Record<string, unknown> = {}) =>
    new JsonRpcTargetLedger({
      ledgerId: "escrow",
      url: URL,
      chainId: CHAIN_ID,
      escrowAddress: CONTRACT,
      committee: ["M1"],
      quorum: 1,
      signers: { M1: WRITER },
      writer: WRITER,
      ...overrides,
    });

  test("refuses a batch size that is not an integer of at least one before it reaches a node", () => {
    expect(() => ledgerOf({ readBatchSize: 0 })).toThrow(
      "evm target: the size of a batch of views is an integer of at least one",
    );
    expect(() => ledgerOf({ readBatchSize: 2.5 })).toThrow(
      "evm target: the size of a batch of views is an integer of at least one",
    );
  });

  test("reads a view a request for the final state of an escrow that holds none, and the reading of a reader outside a run asks for the same single view", async () => {
    const node = nodeOf(() => ({ result: "0x" + "00".repeat(32) }));
    const ledger = ledgerOf({ fetchImpl: node.fetchImpl });
    expect(await ledger.finalState()).toBeNull();
    expect(await ledger.settledFinalState()).toBeNull();
    expect(
      node.bodies.map((body) => (JSON.parse(body) as Asked).method),
    ).toEqual(["eth_call", "eth_call"]);
  });
});

describe("what a client of a node keeps of what it sent", () => {
  /** The node of a send: it takes the transaction under the hash of its bytes and answers its receipt at once. */
  const sendingNode = () => {
    const taken: string[] = [];
    return nodeOf((asked) => {
      switch (asked.method) {
        case "eth_chainId":
          return { result: `0x${CHAIN_ID.toString(16)}` };
        case "eth_getTransactionCount":
          return { result: `0x${taken.length.toString(16)}` };
        case "eth_gasPrice":
          return { result: "0x1" };
        case "eth_sendRawTransaction": {
          const hash = bytesToHex(
            keccak256(hexToBytes(String(asked.params[0]))),
          );
          taken.push(hash);
          return { result: hash };
        }
        case "eth_getTransactionReceipt": {
          const hash = String(asked.params[0]);
          return {
            result: {
              transactionHash: hash,
              status: "0x1",
              blockNumber: `0x${taken.length.toString(16)}`,
              blockHash: `0x${"ab".repeat(32)}`,
              gasUsed: "0x5208",
              effectiveGasPrice: "0x1",
              contractAddress: null,
            },
          };
        }
        default:
          return {
            failure: `the node of the tests answers nothing for ${asked.method}`,
          };
      }
    });
  };

  test("the bytes of the calldata of every transaction it sent, by the hash the node took it under; nothing for a transaction another client sent", async () => {
    const node = sendingNode();
    const client = new JsonRpcEscrow({
      url: URL,
      chainId: CHAIN_ID,
      fetchImpl: node.fetchImpl,
    });
    const foreign = `0x${"00".repeat(32)}`;
    expect(client.calldataBytesOf(foreign)).toBeNull();
    const calldata = new Uint8Array(4 + 32 + 32).fill(0xab);
    const receipt = await client.send(WRITER, CONTRACT, calldata, 100_000n);
    expect(client.calldataBytesOf(receipt.transactionHash)).toBe(
      calldata.length,
    );
    const empty = await client.send(
      WRITER,
      CONTRACT,
      new Uint8Array(),
      100_000n,
    );
    expect(client.calldataBytesOf(empty.transactionHash)).toBe(0);
    expect(receipt.transactionHash).not.toBe(empty.transactionHash);
    expect(client.calldataBytesOf(foreign)).toBeNull();
  });
});
