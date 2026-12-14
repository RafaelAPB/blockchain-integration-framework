/*
 * A key-value store contract on an EVM node, through JSON-RPC: the
 * direct-write target of the single-operator baseline on a real ledger.
 *
 * The store is the plain store of the evaluation (AresPlainStore): one
 * transaction per key, the cost of each write read from its receipt. It
 * holds values by key and counts its keys and its puts, and does nothing
 * else: no owner, no list of keys, no Merkle root (AresKVStore, which the
 * simulated Fabric facade and the Besu connectors use, rebuilds one on
 * every write), no signature, no proof, no escrow. That is the point of the
 * baseline.
 *
 * Every transaction waits for its receipt before the next is sent, and the
 * store waits as its caller tells it (receiptWaiting): a baseline timed
 * beside a run has to wait as the run does, or its time measures the
 * waiting more than the writing. How a waiting becomes what the client of
 * the node takes is written down here once (receiptAttemptsOf,
 * receiptWaitingOf): the source contracts of a migration take a waiting the
 * same way (json-rpc-capable.ts), so that a scenario of the evaluation
 * waits alike for every transaction it sends.
 */

import { DirectWriteTarget } from "../../migration/baseline";
import { decodeOutput, encodeCall } from "./abi";
import {
  EvmReceipt,
  EvmSigner,
  JsonRpcEscrow,
  JsonRpcEscrowOptions,
} from "./json-rpc-escrow";
import type { FetchLike, JsonRpcTransport } from "./json-rpc-client";
import { contractAddress } from "./legacy-transaction";

/**
 * How a client of a node waits for the receipt of a transaction it sends:
 * the pause between two readings of the receipt, and how long the readings
 * go on before the transaction is reported lost. Every adapter that signs
 * for a node takes it, the store here and the source contracts of a
 * migration (json-rpc-capable.ts), and the facade of a node carries what a
 * scenario used (adapter-registry.ts).
 */
export interface ReceiptWaiting {
  /** The pause between two readings of a receipt, in milliseconds. */
  readonly receiptPauseMs: number;
  /** How long the readings of a receipt go on, in milliseconds. */
  readonly receiptWaitMs: number;
}

export interface JsonRpcKvStoreOptions {
  readonly ledgerId: string;
  /** The URL of the node. */
  readonly url: string;
  /** The identifier of the chain the transactions are signed for. */
  readonly chainId: number;
  /** The address of the deployed store. */
  readonly storeAddress: string;
  /** The account that writes: the trusted operator. */
  readonly writer: EvmSigner;
  /**
   * How the store waits for the receipt of its deployment and of each of
   * its writes. Without one the client of the node waits as it does by
   * default: it reads the receipt every 50 ms, for 200 readings.
   */
  readonly receiptWaiting?: ReceiptWaiting;
  /**
   * How the requests reach the node when no fetch is given: the global
   * fetch when omitted, or the connections the http module of Node keeps
   * open ("http"); the deployment of the store reaches it like its writes.
   */
  readonly transport?: JsonRpcTransport;
  /**
   * How many keys one request to the node carries when their values are
   * read together (getMany), at most; one when omitted, a request per key.
   */
  readonly readBatchSize?: number;
  /** The fetch the requests go through, in place of the transport. */
  readonly fetchImpl?: FetchLike;
}

const PUT = "put(string,string)";
const GET = "get(string)";

function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

/**
 * How many readings of a receipt a wait holds at a pause: the wait over the
 * pause, rounded up, and one reading at least. Every adapter that is told a
 * waiting lets its client take as many, and so does the builder of a
 * scenario on a node for the escrow (eval-node-scenario.ts).
 */
export function receiptAttemptsOf(
  waiting: Pick<ReceiptWaiting, "receiptPauseMs" | "receiptWaitMs">,
): number {
  return Math.max(1, Math.ceil(waiting.receiptWaitMs / waiting.receiptPauseMs));
}

/**
 * How the client of an adapter waits for a receipt once the adapter was
 * told a waiting, in the terms of the client: the pause, and as many
 * readings as the wait holds of it. Nothing when no waiting was given, so
 * that the client keeps its own defaults: a reading every 50 ms, for 200
 * readings. A pause or a wait that is not a positive number of milliseconds
 * is refused.
 */
export function receiptWaitingOf(options: {
  readonly receiptWaiting?: ReceiptWaiting;
}): Pick<JsonRpcEscrowOptions, "receiptPauseMs" | "receiptAttempts"> {
  const waiting = options.receiptWaiting;
  if (waiting === undefined) {
    return {};
  }
  const { receiptPauseMs, receiptWaitMs } = waiting;
  if (
    !Number.isFinite(receiptPauseMs) ||
    receiptPauseMs <= 0 ||
    !Number.isFinite(receiptWaitMs) ||
    receiptWaitMs <= 0
  ) {
    throw new Error(
      "evm: the waiting for a receipt is a positive pause and a positive number of milliseconds to read for",
    );
  }
  return {
    receiptPauseMs,
    receiptAttempts: receiptAttemptsOf(waiting),
  };
}

/** A key-value store on a node, written directly. */
export class JsonRpcKvStore implements DirectWriteTarget {
  readonly ledgerId: string;
  private readonly address: string;
  private readonly writer: EvmSigner;
  private readonly node: JsonRpcEscrow;
  private readonly receipts: EvmReceipt[] = [];

  constructor(options: JsonRpcKvStoreOptions) {
    this.ledgerId = options.ledgerId;
    this.address = options.storeAddress;
    this.writer = options.writer;
    this.node = new JsonRpcEscrow({
      url: options.url,
      chainId: options.chainId,
      transport: options.transport,
      ...receiptWaitingOf(options),
      readBatchSize: options.readBatchSize,
      fetchImpl: options.fetchImpl,
    });
  }

  /**
   * Deploys the store (a contract without constructor arguments) and
   * returns the store over it.
   */
  static async deploy(
    options: Omit<JsonRpcKvStoreOptions, "storeAddress">,
    creationCode: Uint8Array,
  ): Promise<{ readonly store: JsonRpcKvStore; readonly receipt: EvmReceipt }> {
    const node = new JsonRpcEscrow({
      url: options.url,
      chainId: options.chainId,
      transport: options.transport,
      ...receiptWaitingOf(options),
      fetchImpl: options.fetchImpl,
    });
    const nonce = await node.nonceOf(options.writer.address);
    const receipt = await node.send(options.writer, null, creationCode);
    const address = contractAddress(options.writer.address, nonce);
    if (receipt.contractAddress !== address) {
      throw new Error(
        `evm: the store was created at ${String(receipt.contractAddress)}, not at ${address}`,
      );
    }
    return {
      store: new JsonRpcKvStore({ ...options, storeAddress: address }),
      receipt,
    };
  }

  /** The address of the store. */
  storeAddress(): string {
    return this.address;
  }

  /** Writes one key, and waits for the receipt of the write. */
  async put(key: string, value: string): Promise<void> {
    const receipt = await this.node.send(
      this.writer,
      this.address,
      encodeCall(PUT, [utf8(key), utf8(value)]),
    );
    this.receipts.push(receipt);
  }

  /** The value of a key, as the store holds it ("" when absent). */
  async get(key: string): Promise<string> {
    const data = await this.node.call(
      this.address,
      encodeCall(GET, [utf8(key)]),
    );
    // A string is encoded like bytes: its length, then its UTF-8 bytes.
    const [value] = decodeOutput("bytes", data);
    if (!(value instanceof Uint8Array)) {
      throw new Error("evm: the store returned no string");
    }
    return Buffer.from(value).toString("utf8");
  }

  /**
   * The values of keys, as the store holds them, in the order of the keys
   * ("" when a key is absent): what get() answers for each of them, the
   * keys read several to a request.
   */
  async getMany(keys: readonly string[]): Promise<readonly string[]> {
    const calls = keys.map((key) => encodeCall(GET, [utf8(key)]));
    return (await this.node.views(this.address, calls)).map((data) => {
      // A string is encoded like bytes: its length, then its UTF-8 bytes.
      const [value] = decodeOutput("bytes", data);
      if (!(value instanceof Uint8Array)) {
        throw new Error("evm: the store returned no string");
      }
      return Buffer.from(value).toString("utf8");
    });
  }

  /** The receipts of the writes, in order. */
  writeReceipts(): readonly EvmReceipt[] {
    return this.receipts;
  }
}
