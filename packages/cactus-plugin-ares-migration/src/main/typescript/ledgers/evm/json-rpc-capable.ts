/*
 * A contract that implements IMigrationCapable on an EVM node, through
 * JSON-RPC: the example token (AresMigrationToken) and the KV store
 * (AresKVStore) as the source of a migration.
 *
 * JsonRpcCapability is the MigrationCapableContract of capability.ts over a
 * deployed contract: it reads the state and the snapshot of the contract, at
 * the latest block or at a height, and sends its two calls. The reader and
 * the anchor that stand on that surface are the ones of capability.ts.
 *
 * A reader never signs state it cannot recommit: the tree of the protocol
 * core, over the entries the contract holds, must give the root the contract
 * published and the root of its snapshot. The two constructions are the same
 * (merkle.ts and AresKvTree.sol); the node suites check that they stay so.
 *
 * Every transaction an adapter sends here waits for its receipt as the
 * adapter was told (receiptWaiting): told nothing, its client waits as a
 * client of the node does by default, a reading every 50 ms for 200
 * readings. A scenario of the evaluation hands its adapters the waiting of
 * its escrow (eval-node-scenario.ts), so that what a run sends to its
 * source, the decommission and the probe write, waits as it sends to the
 * escrow.
 */

import {
  CapabilityReceipt,
  CapabilitySnapshot,
  CapabilityState,
  MigrationCapableContract,
} from "../capability";
import {
  AbiValue,
  decodeOutput,
  encodeArguments,
  encodeCall,
  functionSelector,
} from "./abi";
import { bytesToHex, normalizeAddress } from "./hex";
import { contractAddress } from "./legacy-transaction";
import {
  EvmReceipt,
  EvmRevert,
  EvmSigner,
  JsonRpcEscrow,
} from "./json-rpc-escrow";
import { ReceiptWaiting, receiptWaitingOf } from "./json-rpc-kv-store";

/** The calls every IMigratable (IMigrationCapable) contract answers, in the form of AresKVStore and AresMigrationToken. */
const CAPABILITY_SIGNATURES = {
  freeze: "freeze()",
  unfreeze: "unfreeze()",
  isFrozen: "isFrozen()",
  snapshot: "snapshot()",
  snapshotState: "snapshotState()",
  decommission: "decommission()",
  isDecommissioned: "isDecommissioned()",
  getAll: "getAll()",
} as const;

/** The revert error thrown by IMigratable contracts when a write is attempted while frozen. */
const FROZEN_REFUSAL = "WriteWhileFrozen()";

/**
 * The write that must be refused once the contract is decommissioned: the
 * proof of the closure. The contract refuses it with the error named, whose
 * four bytes are compared with the data of the revert.
 */
export interface CapabilityProbe {
  readonly signature: string;
  readonly args: readonly AbiValue[];
  /** The error of the refusal, as "Error()". */
  readonly refusal: string;
}

/** The probe of the example token: a transfer, refused with WriteAfterDecommission. */
export function tokenProbe(recipient: string): CapabilityProbe {
  return {
    signature: "transfer(address,uint256)",
    args: [recipient, 1n],
    refusal: "WriteAfterDecommission()",
  };
}

/** The probe of the KV store: a put, refused with NamespaceMigrated. */
export function kvStoreProbe(): CapabilityProbe {
  return {
    signature: "put(string,string)",
    args: [
      new Uint8Array(Buffer.from("post-decommission-probe", "utf8")),
      new Uint8Array(Buffer.from("must-be-refused", "utf8")),
    ],
    refusal: "NamespaceMigrated()",
  };
}

export interface JsonRpcCapabilityOptions {
  readonly ledgerId: string;
  /** The URL of the node. */
  readonly url: string;
  /** The identifier of the chain the transactions are signed for. */
  readonly chainId: number;
  /** The address of the contract that implements IMigrationCapable. */
  readonly contractAddress: string;
  /** The account that signs the snapshot and the decommission, and the probe write. */
  readonly operator: EvmSigner;
  readonly probe: CapabilityProbe;
  /**
   * How the contract waits for the receipt of the transactions it sends:
   * its snapshot, its decommission, the probe write. Without one its client
   * waits as a client of the node does by default: it reads the receipt
   * every 50 ms, for 200 readings.
   */
  readonly receiptWaiting?: ReceiptWaiting;
}

/** Reads a text out of the bytes the ABI returned. */
function text(bytes: AbiValue | undefined, what: string): string {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error(`evm: the contract returned no ${what}`);
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Reads a list of texts out of the bytes the ABI returned. */
function texts(list: AbiValue | undefined, what: string): string[] {
  if (!Array.isArray(list)) {
    throw new Error(`evm: the contract returned no list of ${what}`);
  }
  return list.map((item) => text(item, what));
}

/** The root of the snapshot as the contract holds it, 64 hexadecimal characters without a 0x prefix; null for the zero word. */
function snapshotRootOf(bytes: AbiValue | undefined): string | null {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
    throw new Error("evm: the contract returned no root for its snapshot");
  }
  const hex = Buffer.from(bytes).toString("hex");
  return hex === "00".repeat(32) ? null : hex;
}

/** Whether a revert data starts with the four bytes of an error's selector. */
function namesError(data: Uint8Array, error: string): boolean {
  return (
    data.length >= 4 &&
    bytesToHex(data.subarray(0, 4)) === bytesToHex(functionSelector(error))
  );
}

/**
 * A contract that implements IMigrationCapable on a node: its state, its
 * snapshot, its decommission, read and sent over JSON-RPC. Its client waits
 * for the receipt of what it sends as its options tell it
 * (receiptWaiting).
 */
export class JsonRpcCapability implements MigrationCapableContract {
  readonly ledgerId: string;
  readonly contractAddress: string;
  private readonly operator: EvmSigner;
  private readonly probe: CapabilityProbe;
  protected readonly node: JsonRpcEscrow;

  constructor(options: JsonRpcCapabilityOptions) {
    this.ledgerId = options.ledgerId;
    this.contractAddress = normalizeAddress(options.contractAddress);
    this.operator = options.operator;
    this.probe = options.probe;
    this.node = new JsonRpcEscrow({
      url: options.url,
      chainId: options.chainId,
      ...receiptWaitingOf(options),
    });
  }

  /** The contract as its ledger names it: its address. */
  get contractId(): string {
    return this.contractAddress;
  }

  /** The number of the latest block. */
  blockNumber(): Promise<bigint> {
    return this.node.blockNumber();
  }

  /** The state the contract holds at a height; at the latest block when no height is given. */
  async state(height?: number): Promise<CapabilityState> {
    const [keys, values, root] = decodeOutput(
      "bytes[],bytes[],bytes",
      await this.read(CAPABILITY_SIGNATURES.getAll, height),
    );
    const keyList = texts(keys, "keys");
    const valueList = texts(values, "values");
    if (keyList.length !== valueList.length) {
      throw new Error(
        `evm: the contract holds ${keyList.length} keys and ${valueList.length} values`,
      );
    }
    return {
      keys: keyList,
      values: valueList,
      root: text(root, "root"),
      entries: new Map(
        keyList.map((key, index) => [key, valueList[index] as string]),
      ),
    };
  }

  /** The snapshot the contract committed at a height; at the latest block when no height is given. */
  async snapshotState(height?: number): Promise<CapabilitySnapshot> {
    const data = await this.read(CAPABILITY_SIGNATURES.snapshotState, height);
    // A height before the contract existed answers with nothing.
    if (data.length === 0) {
      return { taken: false, root: null, entryCount: 0, height: 0 };
    }
    const [root, entryCount, snapshotHeight] = decodeOutput(
      "bytes32,uint256,uint64",
      data,
    );
    const committed = snapshotRootOf(root);
    return {
      taken: committed !== null,
      root: committed === null ? null : `0x${committed}`,
      entryCount: Number(entryCount),
      height: Number(snapshotHeight),
    };
  }

  /** Whether the contract is frozen, at a height or at the latest block. */
  async isFrozen(height?: number): Promise<boolean> {
    const data = await this.read(CAPABILITY_SIGNATURES.isFrozen, height);
    if (data.length === 0) {
      return false;
    }
    const [frozen] = decodeOutput("bool", data);
    return frozen === true;
  }

  /** Whether the contract is decommissioned, at a height or at the latest block. */
  async isDecommissioned(height?: number): Promise<boolean> {
    const data = await this.read(
      CAPABILITY_SIGNATURES.isDecommissioned,
      height,
    );
    if (data.length === 0) {
      return false;
    }
    const [decommissioned] = decodeOutput("bool", data);
    return decommissioned === true;
  }

  /** Freezes the contract, in the operator's name. */
  freeze(): Promise<EvmReceipt> {
    return this.send(CAPABILITY_SIGNATURES.freeze, []);
  }

  /** Unfreezes the contract, in the operator's name. */
  unfreeze(): Promise<EvmReceipt> {
    return this.send(CAPABILITY_SIGNATURES.unfreeze, []);
  }

  /** Takes the snapshot, in the operator's name; returns the receipt and what the contract then holds. */
  async snapshot(): Promise<
    CapabilityReceipt & {
      readonly receipt: EvmReceipt;
      readonly state: CapabilitySnapshot;
    }
  > {
    const receipt = await this.send(CAPABILITY_SIGNATURES.snapshot, []);
    return {
      transactionHash: receipt.transactionHash,
      receipt,
      state: await this.snapshotState(),
    };
  }

  /** Decommissions the contract, in the operator's name. */
  decommission(): Promise<EvmReceipt> {
    return this.send(CAPABILITY_SIGNATURES.decommission, []);
  }

  /** Sends the probe write, in the operator's name: the contract refuses it once it is frozen or decommissioned. */
  probeWrite(): Promise<EvmReceipt> {
    return this.send(this.probe.signature, this.probe.args);
  }

  /** Whether an error is the refusal the probe expects after decommission: the error of the closure, and nothing else. */
  isRefusal(error: unknown): boolean {
    return (
      error instanceof EvmRevert && namesError(error.data, this.probe.refusal)
    );
  }

  /** Whether an error is the refusal of a write while frozen (WriteWhileFrozen), and nothing else. */
  isFrozenRefusal(error: unknown): boolean {
    return error instanceof EvmRevert && namesError(error.data, FROZEN_REFUSAL);
  }

  /** Sends a transaction to the contract, in the operator's name. */
  send(signature: string, args: readonly AbiValue[]): Promise<EvmReceipt> {
    return this.node.send(
      this.operator,
      this.contractAddress,
      encodeCall(signature, args),
    );
  }

  /** Reads a view of the contract at a height, or at the latest block. */
  protected read(
    signature: string,
    height?: number,
    args: readonly AbiValue[] = [],
  ): Promise<Uint8Array> {
    return this.node.callAt(
      this.contractAddress,
      encodeCall(signature, args),
      height,
    );
  }
}

export interface JsonRpcTokenOptions {
  readonly ledgerId: string;
  readonly url: string;
  readonly chainId: number;
  /** The address of the deployed token. */
  readonly tokenAddress: string;
  /** The issuer of the token: the account that mints, and that signs its snapshot and its decommission. */
  readonly issuer: EvmSigner;
  /** The account that receives the probe write. */
  readonly probeRecipient: string;
  /**
   * How the token waits for the receipt of the transactions it sends, and,
   * at its deployment, for that of the deployment. Without one its client
   * waits as a client of the node does by default.
   */
  readonly receiptWaiting?: ReceiptWaiting;
}

/** The signatures of the ERC-20 calls the tests and the demos send. */
const TOKEN_SIGNATURES = {
  constructor: "constructor(address)",
  mint: "mint(address,uint256)",
  transfer: "transfer(address,uint256)",
  balanceOf: "balanceOf(address)",
  totalSupply: "totalSupply()",
  holderCount: "holderCount()",
  name: "name()",
} as const;

/**
 * The example token (AresMigrationToken) on a node: the capability over the
 * deployed contract, with the calls that write its state.
 */
export class JsonRpcMigrationToken extends JsonRpcCapability {
  constructor(options: JsonRpcTokenOptions) {
    super({
      ledgerId: options.ledgerId,
      url: options.url,
      chainId: options.chainId,
      contractAddress: options.tokenAddress,
      operator: options.issuer,
      probe: tokenProbe(options.probeRecipient),
      ...(options.receiptWaiting === undefined
        ? {}
        : { receiptWaiting: options.receiptWaiting }),
    });
  }

  /**
   * Deploys the token with an issuer, in the name of the account that sends
   * the deployment, and returns the token over it with the receipt. The
   * deployment and the token wait for their receipts as the options tell
   * them (receiptWaiting); told nothing, as a client of the node does.
   */
  static async deploy(
    options: Omit<JsonRpcTokenOptions, "tokenAddress"> & {
      readonly deployer: EvmSigner;
    },
    creationCode: Uint8Array,
  ): Promise<{
    readonly token: JsonRpcMigrationToken;
    readonly receipt: EvmReceipt;
  }> {
    const { address, receipt } = await deployContract(
      options,
      options.deployer,
      withArguments(creationCode, TOKEN_SIGNATURES.constructor, [
        options.issuer.address,
      ]),
    );
    return {
      token: new JsonRpcMigrationToken({ ...options, tokenAddress: address }),
      receipt,
    };
  }

  /** Mints an amount to a holder, in the issuer's name. */
  mint(to: string, amount: bigint): Promise<EvmReceipt> {
    return this.send(TOKEN_SIGNATURES.mint, [to, amount]);
  }

  /** Transfers an amount, in the name of the account that signs. */
  transfer(holder: EvmSigner, to: string, amount: bigint): Promise<EvmReceipt> {
    return this.node.send(
      holder,
      this.contractAddress,
      encodeCall(TOKEN_SIGNATURES.transfer, [to, amount]),
    );
  }

  /** The balance of a holder, at a height or at the latest block. */
  async balanceOf(holder: string, height?: number): Promise<bigint> {
    const [balance] = decodeOutput(
      "uint256",
      await this.read(TOKEN_SIGNATURES.balanceOf, height, [holder]),
    );
    if (typeof balance !== "bigint") {
      throw new Error("evm: the token returned no balance");
    }
    return balance;
  }

  /** The number of holders, at a height or at the latest block. */
  async holderCount(height?: number): Promise<number> {
    const [count] = decodeOutput(
      "uint256",
      await this.read(TOKEN_SIGNATURES.holderCount, height),
    );
    return Number(count);
  }

  /** The name of the token, as the contract declares it. */
  async name(): Promise<string> {
    return text(
      (await decodeOutput("bytes", await this.read(TOKEN_SIGNATURES.name)))[0],
      "name",
    );
  }
}

/**
 * Deploys a contract on a node, in the deployer's name, and returns its
 * address with the receipt: the address follows from the deployer's nonce.
 * The deployment waits for its receipt as the node tells it
 * (receiptWaiting); told nothing, as a client of the node does by default.
 */
async function deployContract(
  node: {
    readonly url: string;
    readonly chainId: number;
    readonly receiptWaiting?: ReceiptWaiting;
  },
  deployer: EvmSigner,
  creationCode: Uint8Array,
): Promise<{ readonly address: string; readonly receipt: EvmReceipt }> {
  const client = new JsonRpcEscrow({
    url: node.url,
    chainId: node.chainId,
    ...receiptWaitingOf(node),
  });
  const nonce = await client.nonceOf(deployer.address);
  const receipt = await client.send(deployer, null, creationCode);
  const address = contractAddress(deployer.address, nonce);
  if (receipt.contractAddress !== address) {
    throw new Error(
      `evm: the contract was created at ${String(receipt.contractAddress)}, not at ${address}`,
    );
  }
  return { address, receipt };
}

/**
 * The creation code of a contract followed by the arguments of its
 * constructor, without a selector.
 */
function withArguments(
  creationCode: Uint8Array,
  signature: string,
  args: readonly AbiValue[],
): Uint8Array {
  const data = encodeArguments(signature, args);
  const out = new Uint8Array(creationCode.length + data.length);
  out.set(creationCode);
  out.set(data, creationCode.length);
  return out;
}

export interface JsonRpcKvNamespaceDeployOptions
  extends Omit<JsonRpcKvNamespaceOptions, "storeAddress"> {
  /** The account that sends the deployment. */
  readonly deployer: EvmSigner;
}

export interface JsonRpcKvNamespaceOptions {
  readonly ledgerId: string;
  readonly url: string;
  readonly chainId: number;
  /** The address of the deployed store. */
  readonly storeAddress: string;
  /** The account that writes the namespace and signs its snapshot and its decommission. */
  readonly operator: EvmSigner;
  /**
   * How the namespace waits for the receipt of the transactions it sends,
   * and, at its deployment, for that of the deployment. Without one its
   * client waits as a client of the node does by default.
   */
  readonly receiptWaiting?: ReceiptWaiting;
}

/** The signatures of the calls of the KV store. */
const KV_STORE_SIGNATURES = {
  put: "put(string,string)",
  get: "get(string)",
  root: "root()",
  status: "status()",
} as const;

/**
 * The KV store (AresKVStore) on a node: the capability over the deployed
 * contract, with the calls that write the namespace.
 */
export class JsonRpcKvNamespace extends JsonRpcCapability {
  constructor(options: JsonRpcKvNamespaceOptions) {
    super({
      ledgerId: options.ledgerId,
      url: options.url,
      chainId: options.chainId,
      contractAddress: options.storeAddress,
      operator: options.operator,
      probe: kvStoreProbe(),
      ...(options.receiptWaiting === undefined
        ? {}
        : { receiptWaiting: options.receiptWaiting }),
    });
  }

  /**
   * Deploys the store (a contract without constructor arguments) and returns
   * the namespace over it with the receipt. The deployment and the store
   * wait for their receipts as the options tell them (receiptWaiting); told
   * nothing, as a client of the node does.
   */
  static async deploy(
    options: JsonRpcKvNamespaceDeployOptions,
    creationCode: Uint8Array,
  ): Promise<{
    readonly store: JsonRpcKvNamespace;
    readonly receipt: EvmReceipt;
  }> {
    const { address, receipt } = await deployContract(
      options,
      options.deployer,
      creationCode,
    );
    return {
      store: new JsonRpcKvNamespace({ ...options, storeAddress: address }),
      receipt,
    };
  }

  /** Writes one key, in the operator's name: the store refreshes its root. */
  put(key: string, value: string): Promise<EvmReceipt> {
    return this.send(KV_STORE_SIGNATURES.put, [
      new Uint8Array(Buffer.from(key, "utf8")),
      new Uint8Array(Buffer.from(value, "utf8")),
    ]);
  }

  /** The value of a key, at a height or at the latest block; "" when the key is absent. */
  async get(key: string, height?: number): Promise<string> {
    const [value] = decodeOutput(
      "bytes",
      await this.read(KV_STORE_SIGNATURES.get, height, [
        new Uint8Array(Buffer.from(key, "utf8")),
      ]),
    );
    return text(value, "value");
  }

  /** The root the store maintains, at a height or at the latest block. */
  async root(height?: number): Promise<string> {
    const [root] = decodeOutput(
      "bytes",
      await this.read(KV_STORE_SIGNATURES.root, height),
    );
    return text(root, "root");
  }

  /** "OPEN", "FROZEN", or "MIGRATED". */
  async status(): Promise<string> {
    const [status] = decodeOutput(
      "bytes",
      await this.read(KV_STORE_SIGNATURES.status),
    );
    return text(status, "status");
  }
}

export { JsonRpcCapability as JsonRpcMigratable };
export type { JsonRpcCapabilityOptions as JsonRpcMigratableOptions };
