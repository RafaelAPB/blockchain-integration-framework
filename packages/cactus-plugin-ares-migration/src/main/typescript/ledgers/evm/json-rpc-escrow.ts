/*
 * The migration escrow on an EVM node, through its JSON-RPC interface and
 * without an account library: deploy the Solidity escrow, call its entry
 * points with legacy transactions, read its views with eth_call, and take
 * every cost from the receipt of the transaction.
 *
 * The callers hold the keys: a member prepares and approves with its own key, a
 * writer stages with a writer's key. This class signs and sends what a
 * caller asks for; it keeps no key.
 *
 * A transaction is sent with the next free nonce of its signer, kept by a
 * local counter, so that many transactions of one signer can be in flight
 * together: submit() returns once the transaction is sent, and the receipt
 * is awaited where the caller needs it. The node's pending nonce is read
 * for the first transaction of a signer.
 *
 * A receipt is taken as final once its block has the confirmations asked
 * for; a receipt that moved to another block in the meantime is a
 * reorganisation, and a failure of the transport. Views read at the block
 * hash of the last receipt taken as final, so that they never run ahead of
 * the transactions the caller sent.
 *
 * A transaction that reverts is reported with what its revert data says,
 * read by replaying the call: the receipt carries the outcome, the replay
 * carries the reason. A revert that names a violation of the escrow
 * discipline is EvmTransactionReverted. Anything else - a require(string)
 * of the contract, a Panic, data that decodes to nothing - is EvmRevert, a
 * failure of the transport or of the deployment, never of the discipline.
 *
 * The client keeps what it sent: the bytes of calldata of every
 * transaction, by the hash the node took it under (calldataBytesOf), so
 * that a report counts them without asking the node.
 *
 * Views read one by one are a request each. A caller that reads many that
 * depend on nothing, every one at a block, sends them in batches (views):
 * `readBatchSize` in one request at most. The node answers the requests of
 * one batch together, so none of them may depend on the answer of another.
 */

import {
  ESCROW_VIOLATIONS,
  EscrowViolationName,
  StagedPlanBatch,
} from "../../migration/escrow-rules";
import { encodeCall } from "./abi";
import {
  readEvmControllerActions,
  readEvmControllerCommit,
} from "./controller-actions";
import { keccak256Hashing } from "../../cryptography/hashing";
import {
  PreparedTupleOnChain,
  CommitRecordOnChain,
  ESCROW_SIGNATURES,
  EscrowPhaseOnChain,
  StagedEntryOnChain,
  decodeAddressList,
  decodeBool,
  decodeBytes,
  decodeCommitRecord,
  decodeGranularity,
  decodePhase,
  decodePreparedTuple,
  decodeStagedEntry,
  decodeUint,
  encodeApprove,
  encodeClaim,
  encodePrepare,
  encodePreparers,
  encodeCommit,
  encodeDeployment,
  encodeFinalHas,
  encodeFinalVerify,
  encodeStoreBatch,
  encodeStagedGet,
  encodeView,
} from "./escrow-calls";
import { bytesToHex, hexToBytes, normalizeAddress, toQuantity } from "./hex";
import {
  JsonRpcClient,
  JsonRpcClientOptions,
  JsonRpcError,
  bytesOf,
  quantityOf,
} from "./json-rpc-client";
import {
  LegacyTransaction,
  SignedTransaction,
  addressFromPrivateKey,
  contractAddress,
  signLegacyTransaction,
} from "./legacy-transaction";
import {
  MigratorInspectionRefusal,
  StagedCall,
} from "../../migration/target-ledger";
import { runtimeCodeDigest } from "../../protocol/code-digests";

/** A key holder: its address and the key it signs with. */
export interface EvmSigner {
  readonly address: string;
  readonly privateKey: Uint8Array;
}

/** Signing boundary for a member transaction: the relayer receives no private key. */
export interface IEvmTransactionSigner {
  readonly address: string;
  sign(transaction: LegacyTransaction, chainId: number): SignedTransaction;
}

export type EvmSigningAccount = EvmSigner | IEvmTransactionSigner;

function signedBy(
  account: EvmSigningAccount,
  transaction: LegacyTransaction,
  chainId: number,
): SignedTransaction {
  const signed =
    "sign" in account
      ? account.sign(transaction, chainId)
      : signLegacyTransaction(transaction, chainId, account.privateKey);
  if (signed.from !== normalizeAddress(account.address))
    throw new JsonRpcError("Unexpected EVM transaction signer");
  return signed;
}

/** A signer made from a key alone; the address follows from it. */
export function signerFromKey(privateKey: Uint8Array): EvmSigner {
  return { address: addressFromPrivateKey(privateKey), privateKey };
}

/** What the receipt of a transaction states, and what it cost. */
export interface EvmReceipt {
  readonly transactionHash: string;
  /** The RPC receipt itself named the hash of the locally signed transaction. */
  readonly transactionHashVerified?: boolean;
  readonly status: "success" | "reverted";
  readonly blockNumber: bigint;
  /** The hash of the block that holds the transaction. */
  readonly blockHash: string;
  readonly gasUsed: bigint;
  /** The price of a unit of gas that the transaction paid, in wei. */
  readonly gasPrice: bigint;
  /** gasUsed * gasPrice, in wei. */
  readonly fee: bigint;
  /** The address of the contract a deployment created. */
  readonly contractAddress: string | null;
  /** Number of logs emitted by the transaction, when returned by the node. */
  readonly logCount?: number;
}

/**
 * A transaction that reverted on the node, naming a violation of the escrow
 * discipline.
 */
export class EvmTransactionReverted extends JsonRpcError {
  constructor(
    message: string,
    readonly receipt: EvmReceipt,
    /** The violation of the escrow discipline that the contract named. */
    readonly violation: EscrowViolationName,
  ) {
    super(message);
    this.name = "EvmTransactionReverted";
  }
}

/**
 * A revert whose data is not one of the escrow's custom errors: a
 * require(string) of the contract, a Panic, or data that decodes to nothing.
 * A failure of the transport or of the deployment, never a violation of the
 * discipline; the raw data travels with it.
 */
export class EvmRevert extends JsonRpcError {
  constructor(
    message: string,
    readonly data: Uint8Array,
    readonly receipt: EvmReceipt | null = null,
  ) {
    super(message);
    this.name = "EvmRevert";
  }
}

/** A transaction whose receipt moved to another block under the confirmations waited for. */
export class EvmReorged extends JsonRpcError {
  constructor(
    readonly transactionHash: string,
    readonly wasInBlock: string,
    readonly nowInBlock: string | null,
    readonly confirmations: number,
  ) {
    super(
      `evm: the receipt of ${transactionHash} moved from block ${wasInBlock} to ${
        nowInBlock ?? "no block"
      } while ${confirmations} confirmations were waited for`,
    );
    this.name = "EvmReorged";
  }
}

export interface JsonRpcEscrowOptions extends JsonRpcClientOptions {
  /** The identifier of the chain the transactions are signed for (EIP-155). */
  readonly chainId: number;
  /** The gas price of the transactions, in wei; the price of the node when omitted. */
  readonly gasPrice?: bigint;
  /**
   * The gas limit of a transaction whose call reverts, which the node cannot
   * estimate: the transaction is then sent anyway, so that it reverts on chain
   * and its receipt is evidence. One million when omitted.
   */
  readonly fallbackGasLimit?: bigint;
  /**
   * The blocks a transaction must be under before its receipt is taken as
   * final; one when omitted (the receipt itself).
   */
  readonly confirmations?: number;
  /** How to wait for a receipt: attempts and the pause between them. */
  readonly receiptAttempts?: number;
  readonly receiptPauseMs?: number;
  /** The pause between attempts, as a function (setTimeout by default). */
  readonly pause?: (ms: number) => Promise<void>;
  /**
   * How many views one request to the node carries when many are read
   * together (views), at most; one when omitted, a request per view. A
   * node that answers a batch as it pleases makes every view of the batch
   * a read of its own: the caller sees to it that none depends on another.
   */
  readonly readBatchSize?: number;
}

const DEFAULT_RECEIPT_ATTEMPTS = 200;
const DEFAULT_RECEIPT_PAUSE_MS = 50;

/** The selector of each violation of the escrow discipline, as the contract reverts with it. */
const VIOLATION_SELECTORS = new Map<string, EscrowViolationName>(
  ESCROW_VIOLATIONS.map((violation) => {
    const name = violation
      .split("-")
      .map((part) => part[0].toUpperCase() + part.slice(1))
      .join("");
    const selector = keccak256Hashing.keccak256([
      new Uint8Array(Buffer.from(`${name}()`, "utf8")),
    ]);
    return [bytesToHex(selector.slice(0, 4)), violation];
  }),
);

const ERROR_STRING_SELECTOR = "0x08c379a0";
const PANIC_SELECTOR = "0x4e487b71";

/** What the Panic codes of the Solidity runtime mean. */
const PANIC_MESSAGES: ReadonlyMap<string, string> = new Map([
  ["0x1", "an assertion failed"],
  ["0x11", "an arithmetic overflow"],
  ["0x12", "a division by zero"],
  ["0x21", "an enum value out of bounds"],
  ["0x22", "an incorrectly encoded storage byte array"],
  ["0x31", "a pop on an empty array"],
  ["0x32", "an array out of bounds"],
  ["0x41", "too much memory allocated"],
  ["0x51", "a zero-initialized variable of internal type"],
]);

/** What a contract answered to a call that reverted. */
export type RevertReason =
  /** The contract reverted with one of its custom errors: a violation of the discipline. */
  | {
      readonly kind: "violation";
      readonly violation: EscrowViolationName;
      readonly reason: string;
    }
  /** The contract reverted with Error(string). */
  | { readonly kind: "message"; readonly reason: string }
  /** The contract panicked (Panic(uint256)). */
  | { readonly kind: "panic"; readonly code: bigint; readonly reason: string }
  /** Anything else; the reason carries the raw data. */
  | { readonly kind: "unknown"; readonly reason: string };

/** A word of 32 bytes, big-endian, as an integer. */
function readWord(data: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = offset; i < offset + 32 && i < data.length; i += 1) {
    value = (value << 8n) | BigInt(data[i] ?? 0);
  }
  return value;
}

/**
 * The string argument of an Error(string) revert: the offset the ABI
 * states, counted from the first argument, then the length, then the bytes.
 */
function stringArgument(argumentsData: Uint8Array): string | null {
  if (argumentsData.length < 64) {
    return null;
  }
  const offset = Number(readWord(argumentsData, 0));
  if (offset + 32 > argumentsData.length) {
    return null;
  }
  const length = Number(readWord(argumentsData, offset));
  const start = offset + 32;
  if (start + length > argumentsData.length) {
    return null;
  }
  return Buffer.from(argumentsData.subarray(start, start + length)).toString(
    "utf8",
  );
}

/** Reads the data a contract reverted with. */
export function describeRevert(data: Uint8Array): RevertReason {
  const selector = bytesToHex(data.subarray(0, 4));
  const violation = VIOLATION_SELECTORS.get(selector);
  if (violation !== undefined) {
    return { kind: "violation", violation, reason: violation };
  }
  // The arguments of a revert start after the four bytes of the selector.
  const argumentsData = data.subarray(4);
  if (selector === ERROR_STRING_SELECTOR) {
    const message = stringArgument(argumentsData);
    if (message !== null) {
      return { kind: "message", reason: message };
    }
  }
  if (selector === PANIC_SELECTOR && argumentsData.length === 32) {
    const code = readWord(argumentsData, 0);
    const shown = `0x${code.toString(16)}`;
    return {
      kind: "panic",
      code,
      reason: `panic ${shown}: ${PANIC_MESSAGES.get(shown) ?? "an undocumented panic"}`,
    };
  }
  return { kind: "unknown", reason: `revert data ${bytesToHex(data)}` };
}

interface RpcReceipt {
  readonly transactionHash?: unknown;
  readonly status?: unknown;
  readonly blockNumber?: unknown;
  readonly blockHash?: unknown;
  readonly gasUsed?: unknown;
  readonly effectiveGasPrice?: unknown;
  readonly contractAddress?: unknown | null;
  readonly logs?: unknown;
}

/** A transaction sent, and the receipt that is still to come. */
export interface EvmSubmission {
  readonly hash: string;
  /** Settles with the receipt once it is final; rejects with the failure of the transaction. */
  readonly receipt: Promise<EvmReceipt>;
}

export class JsonRpcEscrow {
  private readonly rpc: JsonRpcClient;
  private readonly chainId: number;
  private readonly gasPrice: bigint | undefined;
  private readonly fallbackGasLimit: bigint;
  private readonly confirmations: number;
  private readonly receiptAttempts: number;
  private readonly receiptPauseMs: number;
  private readonly pause: (ms: number) => Promise<void>;
  /** The next free nonce of each signer that sent through this client. */
  private readonly nextNonce = new Map<string, bigint>();
  /**
   * The highest block a receipt taken as final reached, and its hash; views
   * read at it. The transactions sent together are awaited together and
   * settle in any order, so the highest one is kept, not the last to settle.
   */
  private confirmedBlock: string | null = null;
  private confirmedBlockNumber: bigint | null = null;
  private chainChecked = false;
  private cachedGasPrice: bigint | undefined;
  private readonly readBatchSize: number;
  /** The bytes of calldata of the transactions sent through this client, by the hash the node took them under. */
  private readonly calldataBytes = new Map<string, number>();

  constructor(options: JsonRpcEscrowOptions) {
    this.rpc = new JsonRpcClient(options);
    this.chainId = options.chainId;
    this.gasPrice = options.gasPrice;
    this.fallbackGasLimit = options.fallbackGasLimit ?? 1_000_000n;
    this.confirmations = Math.max(1, options.confirmations ?? 1);
    this.receiptAttempts = options.receiptAttempts ?? DEFAULT_RECEIPT_ATTEMPTS;
    this.receiptPauseMs = options.receiptPauseMs ?? DEFAULT_RECEIPT_PAUSE_MS;
    this.pause =
      options.pause ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const readBatchSize = options.readBatchSize ?? 1;
    if (!Number.isInteger(readBatchSize) || readBatchSize < 1) {
      throw new Error(
        "evm: the size of a batch of views is an integer of at least one",
      );
    }
    this.readBatchSize = readBatchSize;
  }

  /**
   * The bytes of calldata of a transaction sent through this client, by the
   * hash the node took it under: what crossed the wire to the contract,
   * the four bytes of its selector included. Null for a transaction some
   * other client sent.
   */
  calldataBytesOf(hash: string): number | null {
    return this.calldataBytes.get(hash) ?? null;
  }

  /**
   * The identifier of the chain the node serves; it must be the one the
   * transactions are signed for. Checked before the first transaction, and
   * whenever a caller asks.
   */
  async assertChain(): Promise<void> {
    if (this.chainChecked) {
      return;
    }
    const id = quantityOf(
      await this.rpc.call("eth_chainId"),
      "the chain identifier",
    );
    if (id !== BigInt(this.chainId)) {
      throw new JsonRpcError(
        `evm: the node serves chain ${id}, the transactions are signed for ${this.chainId}`,
      );
    }
    this.chainChecked = true;
  }

  /** The block a view reads: that of the highest receipt taken as final, else the latest. */
  private viewBlock(): string {
    return this.confirmedBlock ?? "latest";
  }

  /** Reads a view of a contract, at the block of the highest receipt taken as final. */
  async call(to: string, data: Uint8Array): Promise<Uint8Array> {
    return this.callAt(to, data, this.viewBlock());
  }

  /**
   * Reads a view of a contract at a block: the state the node holds for
   * that block, named by its number or by its hash. A block reads the state
   * as it stood when the block was the latest; without one, the latest is
   * read.
   */
  async callAt(
    to: string,
    data: Uint8Array,
    block?: number | string,
  ): Promise<Uint8Array> {
    const tag =
      block === undefined
        ? "latest"
        : typeof block === "number"
          ? toQuantity(BigInt(block))
          : block;
    return bytesOf(
      await this.rpc.call("eth_call", [
        { to: normalizeAddress(to), data: bytesToHex(data) },
        tag,
      ]),
      "the result of the call",
    );
  }

  /**
   * Reads views of the contract in the order given, every one at the block
   * of the highest receipt taken as final, as call() reads one. A request a
   * view while the batch is one (the default): each is asked for and
   * answered before the next, as call() does. Else in requests of `size`
   * views at most, the readBatchSize of the client unless given. The node
   * answers the views of one request together, so each is read on its own:
   * none may be a view the answer of another is needed to ask for.
   */
  async views(
    to: string,
    calls: readonly Uint8Array[],
    size: number = this.readBatchSize,
  ): Promise<Uint8Array[]> {
    const recipient = normalizeAddress(to);
    const tag = this.viewBlock();
    const reads = calls.map((data) => ({
      method: "eth_call",
      params: [{ to: recipient, data: bytesToHex(data) }, tag],
    }));
    const results: unknown[] = [];
    if (size <= 1) {
      for (const read of reads) {
        results.push(await this.rpc.call<unknown>(read.method, read.params));
      }
    } else {
      results.push(...(await this.rpc.callBatch<unknown>(reads, size)));
    }
    return results.map((result) => bytesOf(result, "the result of the call"));
  }

  /** The code deployed at an address. */
  async codeOf(address: string, block = "latest"): Promise<Uint8Array> {
    return bytesOf(
      await this.rpc.call("eth_getCode", [normalizeAddress(address), block]),
      "the code of the contract",
    );
  }

  /** One block for the whole inspection, including sub-quorum prepares: the
   * contract emits a log on its first vote even though its phase stays Open. */
  async inspectControllers(address: string, expectedCode?: string) {
    await this.assertChain();
    const block = toQuantity(await this.blockNumber());
    const view = (signature: string) =>
      this.callAt(address, encodeView(signature), block);
    const code = await this.codeOf(address, block);
    if (!code.length) throw new MigratorInspectionRefusal("missing-migrator");
    const digest = runtimeCodeDigest(code);
    if (expectedCode !== undefined && expectedCode.toLowerCase() !== digest) {
      throw new MigratorInspectionRefusal("unexpected-runtime-digest");
    }
    const [members, threshold, phase, globalTimeout] = await Promise.all([
      view(ESCROW_SIGNATURES.committee),
      view(ESCROW_SIGNATURES.approvalQuorum),
      view(ESCROW_SIGNATURES.phase),
      view(ESCROW_SIGNATURES.globalTimeout),
    ]);
    let fresh = false;
    if (decodePhase(phase) === "OPEN") {
      const logs = await this.rpc.call<unknown>("eth_getLogs", [
        { address, fromBlock: "0x0", toBlock: block },
      ]);
      if (!Array.isArray(logs))
        throw new JsonRpcError("Malformed escrow event readback");
      fresh = logs.length === 0;
    }
    return {
      runtimeCodeDigest: digest,
      approverKeys: decodeAddressList(members).map(normalizeAddress),
      threshold: Number(decodeUint(threshold)),
      globalTimeoutHeight: Number(decodeUint(globalTimeout)),
      fresh,
    };
  }

  async readControllerActions(ledgerId: string, address: string) {
    await this.assertChain();
    return readEvmControllerActions(
      this.rpc,
      ledgerId,
      normalizeAddress(address),
    );
  }

  async readControllerCommit(ledgerId: string, address: string) {
    await this.assertChain();
    return readEvmControllerCommit(
      this.rpc,
      ledgerId,
      normalizeAddress(address),
    );
  }

  /** The number of the latest block. */
  async blockNumber(): Promise<bigint> {
    return quantityOf(
      await this.rpc.call("eth_blockNumber"),
      "the block number",
    );
  }

  /** The gas limit of the latest block, when reported by the node. */
  async blockGasLimit(): Promise<bigint | null> {
    const block = await this.rpc.call<Record<string, unknown> | null>(
      "eth_getBlockByNumber",
      ["latest", false],
    );
    if (
      block === null ||
      typeof block !== "object" ||
      typeof block.gasLimit !== "string"
    ) {
      return null;
    }
    return quantityOf(block.gasLimit, "the block gas limit");
  }

  /** The nonce the node holds for the next transaction of `address`, pending ones included. */
  async nonceOf(address: string): Promise<bigint> {
    return quantityOf(
      await this.rpc.call("eth_getTransactionCount", [
        normalizeAddress(address),
        "pending",
      ]),
      "the nonce",
    );
  }

  /**
   * The nonce of the next transaction of a signer: the node's for its
   * first transaction through this client, then one more than the last sent.
   */
  private async takeNonce(address: string): Promise<bigint> {
    const local = this.nextNonce.get(address);
    if (local === undefined) {
      const pending = await this.nonceOf(address);
      this.nextNonce.set(address, pending + 1n);
      return pending;
    }
    this.nextNonce.set(address, local + 1n);
    return local;
  }

  /** Forgets the local count of a signer: its next nonce is the node's again. */
  private forgetNonce(address: string): void {
    this.nextNonce.delete(address);
  }

  /** The price of gas the transactions pay: the one given, else the node's, read once. */
  private async priceOfGas(): Promise<bigint> {
    if (this.gasPrice !== undefined) {
      return this.gasPrice;
    }
    if (this.cachedGasPrice === undefined) {
      this.cachedGasPrice = quantityOf(
        await this.rpc.call("eth_gasPrice"),
        "the gas price",
      );
    }
    return this.cachedGasPrice;
  }

  /**
   * Signs a transaction with the signer's next nonce and sends it. Returns
   * once the transaction is sent: `receipt` settles with the receipt once it
   * is final, or rejects with the failure of the transaction.
   */
  async submit(
    signer: EvmSigner,
    to: string | null,
    data: Uint8Array,
    gasLimit?: bigint,
  ): Promise<EvmSubmission> {
    const sent = await this.signAndSend(signer, to, data, gasLimit);
    return { hash: sent.hash, receipt: sent.receipt };
  }

  /**
   * Signs and sends one legacy transaction and waits for its receipt. A
   * transaction that reverts raises EvmTransactionReverted or EvmRevert.
   */
  async send(
    signer: EvmSigningAccount,
    to: string | null,
    data: Uint8Array,
    gasLimit?: bigint,
  ): Promise<EvmReceipt> {
    return (await this.signAndSend(signer, to, data, gasLimit)).receipt;
  }

  private async signAndSend(
    signer: EvmSigningAccount,
    to: string | null,
    data: Uint8Array,
    gasLimit?: bigint | undefined,
  ): Promise<{
    readonly hash: string;
    readonly nonce: bigint;
    readonly receipt: Promise<EvmReceipt>;
  }> {
    await this.assertChain();
    const nonce = await this.takeNonce(signer.address);
    const limit =
      gasLimit ?? (await this.estimateGas(signer.address, to, data));
    const transaction: LegacyTransaction = {
      nonce,
      gasPrice: await this.priceOfGas(),
      gasLimit: limit,
      to: to === null ? null : normalizeAddress(to),
      value: 0n,
      data,
    };
    const signed = signedBy(signer, transaction, this.chainId);
    try {
      await this.broadcast(signed.raw, signed.hash);
    } catch (error) {
      // The node holds another count for the signer than this client does:
      // a transaction of the signer went through another client. The
      // node's count is the truth; the transaction is signed once more
      // under it, and the local count follows.
      if (error instanceof JsonRpcError && /nonce/i.test(error.message)) {
        this.forgetNonce(signer.address);
        const nonce = await this.nonceOf(signer.address);
        this.nextNonce.set(signer.address, nonce + 1n);
        const resigned = signedBy(
          signer,
          { ...transaction, nonce },
          this.chainId,
        );
        await this.broadcast(resigned.raw, resigned.hash);
        this.calldataBytes.set(resigned.hash, data.length);
        return {
          hash: resigned.hash,
          nonce,
          receipt: this.waitForReceipt(resigned.hash, to, data, signer),
        };
      }
      throw error;
    }
    this.calldataBytes.set(signed.hash, data.length);
    return {
      hash: signed.hash,
      nonce,
      receipt: this.waitForReceipt(signed.hash, to, data, signer),
    };
  }

  /** Sends a signed transaction, and checks that the node took it under its own hash. */
  private async broadcast(raw: string, hash: string): Promise<void> {
    const returnedHash: unknown = await this.rpc.call(
      "eth_sendRawTransaction",
      [raw],
    );
    if (returnedHash !== hash) {
      throw new JsonRpcError(
        `evm: the node accepted the transaction under ${String(returnedHash)}, its hash is ${hash}`,
      );
    }
  }

  /**
   * The gas limit of a transaction: a fifth more than the estimate of the
   * node. A call that reverts cannot be estimated; the transaction then
   * takes the fallback limit, so that it reverts on chain.
   */
  private async estimateGas(
    from: string,
    to: string | null,
    data: Uint8Array,
  ): Promise<bigint> {
    let estimate: bigint;
    try {
      estimate = quantityOf(
        await this.rpc.call("eth_estimateGas", [
          {
            from: normalizeAddress(from),
            to: to === null ? undefined : normalizeAddress(to),
            data: bytesToHex(data),
          },
        ]),
        "the estimate of gas",
      );
    } catch (error) {
      if (error instanceof JsonRpcError && revertDataOf(error) !== null) {
        return this.fallbackGasLimit;
      }
      throw error;
    }
    return (estimate * 12n) / 10n + 21_000n;
  }

  /** The receipt of a transaction as the node reports it now; null while the node has none. */
  private async readReceipt(hash: string): Promise<EvmReceipt | null> {
    const result: unknown = await this.rpc.call("eth_getTransactionReceipt", [
      hash,
    ]);
    if (result === null || typeof result !== "object") {
      return null;
    }
    const receipt = result as RpcReceipt;
    const blockHash = receipt.blockHash;
    if (typeof blockHash !== "string") {
      return null;
    }
    const gasPrice =
      typeof receipt.effectiveGasPrice === "string"
        ? quantityOf(receipt.effectiveGasPrice, "the effective gas price")
        : this.gasPrice ?? 0n;
    const gasUsed = quantityOf(receipt.gasUsed, "the gas used");
    return {
      transactionHash: hash,
      transactionHashVerified: receipt.transactionHash === hash,
      status: receipt.status === "0x1" ? "success" : "reverted",
      blockNumber: quantityOf(receipt.blockNumber, "the block number"),
      blockHash,
      gasUsed,
      gasPrice,
      fee: gasUsed * gasPrice,
      contractAddress:
        typeof receipt.contractAddress === "string" &&
        receipt.contractAddress.length > 0
          ? normalizeAddress(receipt.contractAddress)
          : null,
      ...(Array.isArray(receipt.logs) ? { logCount: receipt.logs.length } : {}),
    };
  }

  /**
   * Waits for the receipt of a transaction until it is final. A reverted
   * transaction raises EvmTransactionReverted when its revert names a
   * violation of the discipline, and EvmRevert otherwise; a receipt that
   * moved to another block under the confirmations raises EvmReorged.
   */
  async waitForReceipt(
    hash: string,
    to: string | null,
    data: Uint8Array,
    signer: EvmSigningAccount,
  ): Promise<EvmReceipt> {
    let receipt: EvmReceipt | null = null;
    for (let attempt = 0; attempt < this.receiptAttempts; attempt += 1) {
      receipt = await this.readReceipt(hash);
      if (receipt !== null) {
        break;
      }
      await this.pause(this.receiptPauseMs);
    }
    if (receipt === null) {
      throw new JsonRpcError(
        `evm: no receipt for ${hash} after ${this.receiptAttempts} attempts`,
      );
    }
    if (receipt.status === "reverted") {
      throw await this.revertOf(hash, to, data, signer, receipt);
    }
    await this.confirm(receipt, hash);
    // Views read from here on at the highest block reached: a receipt that
    // settles after a later one does not take the reads back.
    if (
      this.confirmedBlockNumber === null ||
      receipt.blockNumber > this.confirmedBlockNumber
    ) {
      this.confirmedBlockNumber = receipt.blockNumber;
      this.confirmedBlock = receipt.blockHash;
    }
    return receipt;
  }

  /**
   * Waits until the block of the receipt has the confirmations asked for,
   * and checks that the receipt stayed in it.
   */
  private async confirm(receipt: EvmReceipt, hash: string): Promise<void> {
    if (this.confirmations <= 1) {
      return;
    }
    const needed = receipt.blockNumber + BigInt(this.confirmations - 1);
    let reached = false;
    for (
      let attempt = 0;
      attempt < this.receiptAttempts && !reached;
      attempt += 1
    ) {
      reached = (await this.blockNumber()) >= needed;
      if (!reached) {
        await this.pause(this.receiptPauseMs);
      }
    }
    if (!reached) {
      // A chain that produced no block in the budget: the receipt is not
      // confirmed, and the transaction is reported as what it is, pending.
      throw new JsonRpcError(
        `evm: block ${needed} was not reached for the receipt of ${hash} within ${this.receiptAttempts} attempts: the transaction is not confirmed`,
      );
    }
    const again = await this.readReceipt(hash);
    if (again === null || again.blockHash !== receipt.blockHash) {
      throw new EvmReorged(
        hash,
        receipt.blockHash,
        again?.blockHash ?? null,
        this.confirmations,
      );
    }
  }

  /**
   * Replays a reverted call and reads its reason off the data it reverts
   * with. A creation is replayed without a recipient: the call creates, and
   * reverts as the transaction did.
   */
  private async revertOf(
    hash: string,
    to: string | null,
    data: Uint8Array,
    signer: EvmSigningAccount,
    receipt: EvmReceipt,
  ): Promise<EvmTransactionReverted | EvmRevert> {
    const unknown = new EvmRevert(
      `evm: transaction ${hash} reverted, and its call cannot be replayed`,
      new Uint8Array(),
      receipt,
    );
    let raw: Uint8Array | null = null;
    try {
      const request: Record<string, string> = {
        from: normalizeAddress(signer.address),
        data: bytesToHex(data),
      };
      if (to !== null) {
        request.to = normalizeAddress(to);
      }
      const replay: unknown = await this.rpc.call("eth_call", [
        request,
        "latest",
      ]);
      if (typeof replay === "string") {
        raw = hexToBytes(replay);
      }
    } catch (error) {
      // The node reports a reverting call as an error that carries the data.
      raw = revertDataOf(error);
    }
    if (raw === null) {
      return unknown;
    }
    const described = describeRevert(raw);
    const reason = `the transaction reverted: ${described.reason}`;
    if (described.kind === "violation") {
      return new EvmTransactionReverted(
        `evm: transaction ${hash} ${reason}`,
        receipt,
        described.violation,
      );
    }
    return new EvmRevert(`evm: transaction ${hash} ${reason}`, raw, receipt);
  }

  /** Deploys a contract without constructor arguments; returns its address and the receipt. */
  async deployCode(
    deployer: EvmSigner,
    creationCode: Uint8Array,
  ): Promise<{ readonly address: string; readonly receipt: EvmReceipt }> {
    const sent = await this.signAndSend(deployer, null, creationCode);
    const receipt = await sent.receipt;
    const expected = contractAddress(deployer.address, sent.nonce);
    if (receipt.contractAddress !== expected) {
      throw new JsonRpcError(
        `evm: the contract was created at ${String(receipt.contractAddress)}, not at ${expected}`,
      );
    }
    return { address: expected, receipt };
  }

  /**
   * Deploys the escrow with a committee, a quorum, the code of the
   * granularity it stores, and the global timeout height; returns its
   * address and the receipt.
   */
  async deploy(
    deployer: EvmSigner,
    creationCode: Uint8Array,
    members: readonly string[],
    quorum: number,
    granularityCode: number,
    globalTimeoutHeight?: number | bigint,
  ): Promise<{ readonly address: string; readonly receipt: EvmReceipt }> {
    const sent = await this.signAndSend(
      deployer,
      null,
      encodeDeployment(
        creationCode,
        members,
        quorum,
        granularityCode,
        globalTimeoutHeight,
      ),
    );
    const receipt = await sent.receipt;
    const expected = contractAddress(deployer.address, sent.nonce);
    if (receipt.contractAddress !== expected) {
      throw new JsonRpcError(
        `evm: the contract was created at ${String(receipt.contractAddress)}, not at ${expected}`,
      );
    }
    return { address: expected, receipt };
  }

  // ---- the entry points ------------------------------------------------------

  /** prepare(c*, d*, leafCount, depth), by a member. */
  prepare(
    member: EvmSigningAccount,
    escrow: string,
    cStar: Uint8Array,
    dStar: Uint8Array,
    leafCount: number,
    depth: number,
  ): Promise<EvmReceipt> {
    return this.send(
      member,
      escrow,
      encodePrepare(cStar, dStar, leafCount, depth),
    );
  }

  /**
   * storeBatch(c*, d*, firstIndex, blockSize, blockRoot, entries, proof),
   * by anyone: an aligned batch of entries (from 1 upwards) with one proof.
   * Submitted asynchronously: the receipt is awaited where it is needed.
   */
  storeBatch(
    writer: EvmSigner,
    escrow: string,
    cStar: Uint8Array,
    dStar: Uint8Array,
    batch: StagedPlanBatch,
    gasLimit?: bigint,
  ): Promise<EvmSubmission> {
    return this.submit(
      writer,
      escrow,
      encodeStoreBatch(cStar, dStar, batch),
      gasLimit,
    );
  }

  /** claim(c*, d*, index, layer, key, value, proof), by the user of the entry, after the commit. */
  claim(
    writer: EvmSigner,
    escrow: string,
    cStar: Uint8Array,
    dStar: Uint8Array,
    transaction: StagedCall,
    key: Uint8Array,
    value: Uint8Array,
  ): Promise<EvmReceipt> {
    return this.send(
      writer,
      escrow,
      encodeClaim(
        cStar,
        dStar,
        transaction.index,
        transaction.layer,
        key,
        value,
        transaction.proof.map(hexToBytes),
      ),
    );
  }

  /** approve(c*, d*), by a member with its own key. */
  approve(
    member: EvmSigningAccount,
    escrow: string,
    cStar: Uint8Array,
    dStar: Uint8Array,
  ): Promise<EvmReceipt> {
    return this.send(member, escrow, encodeApprove(cStar, dStar));
  }

  /** commit(), by anyone: the activation takes no argument. */
  commit(writer: EvmSigner, escrow: string): Promise<EvmReceipt> {
    return this.send(writer, escrow, encodeCommit());
  }

  // ---- the views -------------------------------------------------------------

  /** `phase()`: 0 open, 1 prepared, 2 committed. */
  phase(escrow: string): Promise<EscrowPhaseOnChain> {
    return this.view(escrow, ESCROW_SIGNATURES.phase, decodePhase);
  }

  /** `granularity()`: the value of the contract's enum Granularity. */
  granularity(escrow: string): Promise<number> {
    return this.view(escrow, ESCROW_SIGNATURES.granularity, decodeGranularity);
  }

  /** `globalTimeout()`: the last target block height at which commit() executes. */
  globalTimeout(escrow: string): Promise<bigint> {
    return this.view(escrow, ESCROW_SIGNATURES.globalTimeout, decodeUint);
  }

  /** Batched `isStaged(i)` reads for `[firstIndex, firstIndex + count)`. */
  async areStaged(
    escrow: string,
    firstIndex: number,
    count: number,
    batchSize?: number,
  ): Promise<boolean[]> {
    if (count <= 0) {
      return [];
    }
    const calls = Array.from({ length: count }, (_, offset) =>
      encodeCall(ESCROW_SIGNATURES.isStaged, [BigInt(firstIndex + offset)]),
    );
    const outputs = await this.views(escrow, calls, batchSize);
    return outputs.map(decodeBool);
  }

  /** `claimedCount()` */
  claimedCount(escrow: string): Promise<bigint> {
    return this.view(escrow, ESCROW_SIGNATURES.claimedCount, decodeUint);
  }

  /** `isClaimed(i)` */
  isClaimed(escrow: string, leafIndex: number): Promise<boolean> {
    return this.view(
      escrow,
      encodeCall(ESCROW_SIGNATURES.isClaimed, [BigInt(leafIndex)]),
      decodeBool,
    );
  }

  /** `preparedTuple()`: the tuple the escrow was prepared with; zeros before that. */
  preparedTuple(escrow: string): Promise<PreparedTupleOnChain> {
    return this.view(
      escrow,
      ESCROW_SIGNATURES.preparedTuple,
      decodePreparedTuple,
    );
  }

  /** `preparers(c*, d*, leafCount, depth)`: the members that prepared the tuple, in order. */
  preparers(
    escrow: string,
    cStar: Uint8Array,
    dStar: Uint8Array,
    leafCount: number,
    depth: number,
  ): Promise<string[]> {
    return this.view(
      escrow,
      encodePreparers(cStar, dStar, leafCount, depth),
      decodeAddressList,
    );
  }

  /** `committee()` */
  committee(escrow: string): Promise<string[]> {
    return this.view(escrow, ESCROW_SIGNATURES.committee, decodeAddressList);
  }

  /** `approvalQuorum()`: the distinct prepares that prepare the escrow, and approvals a commit needs. */
  approvalQuorum(escrow: string): Promise<bigint> {
    return this.view(escrow, ESCROW_SIGNATURES.approvalQuorum, decodeUint);
  }

  /** `isPrepared()` */
  isPrepared(escrow: string): Promise<boolean> {
    return this.view(escrow, ESCROW_SIGNATURES.isPrepared, decodeBool);
  }

  /** `isCommitted()` */
  isCommitted(escrow: string): Promise<boolean> {
    return this.view(escrow, ESCROW_SIGNATURES.isCommitted, decodeBool);
  }

  /** `isStaged(i)` */
  isStaged(escrow: string, leafIndex: number): Promise<boolean> {
    return this.view(
      escrow,
      encodeCall(ESCROW_SIGNATURES.isStaged, [BigInt(leafIndex)]),
      decodeBool,
    );
  }

  /** `stagedCount()` */
  stagedCount(escrow: string): Promise<bigint> {
    return this.view(escrow, ESCROW_SIGNATURES.stagedCount, decodeUint);
  }

  /** `fullyStaged()` */
  fullyStaged(escrow: string): Promise<boolean> {
    return this.view(escrow, ESCROW_SIGNATURES.fullyStaged, decodeBool);
  }

  /** `isApproved(member)` */
  isApproved(escrow: string, member: string): Promise<boolean> {
    return this.view(
      escrow,
      encodeCall(ESCROW_SIGNATURES.isApproved, [normalizeAddress(member)]),
      decodeBool,
    );
  }

  /** `approvalCount()` */
  approvalCount(escrow: string): Promise<bigint> {
    return this.view(escrow, ESCROW_SIGNATURES.approvalCount, decodeUint);
  }

  /** `approvers()` */
  approvers(escrow: string): Promise<string[]> {
    return this.view(escrow, ESCROW_SIGNATURES.approvers, decodeAddressList);
  }

  /** `stagedEntry(i)`: the layer, the key and the value of a staged transaction. */
  stagedEntry(escrow: string, leafIndex: number): Promise<StagedEntryOnChain> {
    return this.view(
      escrow,
      encodeCall(ESCROW_SIGNATURES.stagedEntry, [BigInt(leafIndex)]),
      decodeStagedEntry,
    );
  }

  /** `stagedGet(key)`: the value staged for a key, empty when none. */
  stagedGet(escrow: string, key: Uint8Array): Promise<Uint8Array> {
    return this.view(escrow, encodeStagedGet(key), decodeBytes);
  }

  /** `finalHas(key)` */
  finalHas(escrow: string, key: Uint8Array): Promise<boolean> {
    return this.view(escrow, encodeFinalHas(key), decodeBool);
  }

  /** `finalVerify(key, layer, value)` */
  finalVerify(
    escrow: string,
    key: Uint8Array,
    layer: number,
    value: Uint8Array,
  ): Promise<boolean> {
    return this.view(escrow, encodeFinalVerify(key, layer, value), decodeBool);
  }

  /** `finalGet(key)`: the final value of a key, empty when absent and until the commit. */
  finalGet(escrow: string, key: Uint8Array): Promise<Uint8Array> {
    return this.view(
      escrow,
      encodeCall(ESCROW_SIGNATURES.finalGet, [key]),
      decodeBytes,
    );
  }

  /** `finalCount()`: the number of final entries, 0 until the commit. */
  finalCount(escrow: string): Promise<bigint> {
    return this.view(escrow, ESCROW_SIGNATURES.finalCount, decodeUint);
  }

  /** `finalKeyAt(i)`: the key of the final entry at a leaf index. */
  finalKeyAt(escrow: string, leafIndex: number): Promise<Uint8Array> {
    return this.view(
      escrow,
      encodeCall(ESCROW_SIGNATURES.finalKeyAt, [BigInt(leafIndex)]),
      decodeBytes,
    );
  }

  /** `commitRecord()`: what the escrow recorded when it committed. */
  commitRecord(escrow: string): Promise<CommitRecordOnChain> {
    return this.view(
      escrow,
      ESCROW_SIGNATURES.commitRecord,
      decodeCommitRecord,
    );
  }

  /** `activationCount()` */
  activationCount(escrow: string): Promise<bigint> {
    return this.view(escrow, ESCROW_SIGNATURES.activationCount, decodeUint);
  }

  private async view<T>(
    escrow: string,
    calldata: string | Uint8Array,
    decode: (data: Uint8Array) => T,
  ): Promise<T> {
    const data = typeof calldata === "string" ? encodeView(calldata) : calldata;
    return decode(await this.call(escrow, data));
  }
}

/** The data of the revert that an error of a call carries, when it carries it. */
export function revertDataOf(error: unknown): Uint8Array | null {
  if (
    error instanceof JsonRpcError &&
    typeof error.data === "string" &&
    /^0x[0-9a-fA-F]+$/.test(error.data) &&
    error.data.length >= 10
  ) {
    return hexToBytes(error.data);
  }
  return null;
}
