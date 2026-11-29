/*
 * A key-value store contract on an EVM node, through JSON-RPC: the
 * direct-write target of the single-operator baseline on a real ledger.
 *
 * The store is the plain store of the evaluation (AresPlainStore): one
 * transaction per key, the cost of each write read from its receipt. It
 * holds values by key and counts its keys and its puts, and does nothing
 * else: no owner, no list of keys, no Merkle root (AresKVStore, which the
 * simulated Fabric facade and the Besu connectors use, rebuilds one on
 * every write), no signature, no proof, no escrow. That is the point of
 * the baseline.
 */

import { DirectWriteTarget } from "../../baseline";
import { decodeOutput, encodeCall } from "./abi";
import { EvmReceipt, EvmSigner, JsonRpcEscrow } from "./json-rpc-escrow";
import { contractAddress } from "./legacy-transaction";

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
}

const PUT = "put(string,string)";
const GET = "get(string)";

function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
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

  /** The receipts of the writes, in order. */
  writeReceipts(): readonly EvmReceipt[] {
    return this.receipts;
  }
}
