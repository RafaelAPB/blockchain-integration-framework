/*
 * The target ledger of a migration on an EVM node: the port of the protocol
 * core (ITargetLedger) realized by the Solidity migration escrow through
 * the JSON-RPC interface of the node, without an account library.
 *
 * The core hands over labels (0x-prefixed bytes32 strings), the
 * transactions of the plan with their proofs, and the member that prepares or
 * approves; this class signs with the key of that member and sends the
 * transaction. A transaction that the contract refuses with one of its
 * custom errors is a refusal of the port that carries the violation the
 * contract named. Any other revert, and any failure of the transport, is
 * not a violation of the discipline: it is reported as what it is, and the
 * run ends with it.
 *
 * Before anything is sent, the escrow is read: its committee and its quorum
 * must be the configuration's, so must its granularity when the options name
 * one, and, when a code digest is given, its code must hash to it. An
 * escrow deployed otherwise is refused.
 *
 * Staging pipelines: a stage or stageBatch transaction is sent and not
 * awaited, the transactions of the plan follow one another without waiting
 * for receipts, and their errors surface at the next awaited operation.
 * Every view, every approval, every claim and the commit first await the
 * receipts of what was sent.
 *
 * Every receipt is kept, so that a report can give the cost of the run as
 * the node measured it, and so is the calldata of every transaction sent:
 * the cost is read off the ledger, without asking the node.
 *
 * A view that enumerates the escrow, the final state and the entries it
 * holds, reads it entry by entry: a view an entry, a request a view, as a
 * run reads it. Those views depend on nothing but the count of the entries
 * and the block they read at, so a ledger told to batch them sends several
 * to a request (readBatchSize), and a reader outside a run always does
 * (settledFinalState).
 */

import { MigrationGranularity } from "../../protocol/ares-cfg";
import { contractAddress } from "./legacy-transaction";
import {
  DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
  EscrowEntry,
  EscrowGranularity,
  GRANULARITY_CODES,
  StagedPlanBatch,
  granularityOfCode,
} from "../../migration/escrow-rules";
import {
  PreparedPair,
  EscrowCommitRecord,
  EscrowDisciplineError,
  EscrowEntryPoint,
  EscrowReceipt,
  ITargetBatchLimits,
  ITargetLedger,
  StagedCall,
} from "../../migration/target-ledger";
import { keccak256Hashing } from "../../cryptography/hashing";
import { encodeCall } from "./abi";
import { bytesToHex, hexToBytes, normalizeAddress } from "./hex";
import {
  ESCROW_SIGNATURES,
  decodeBool,
  decodeBytes,
  decodeGranularity,
  decodePreparedTuple,
  decodeStagedEntry,
  decodeUint,
  encodeFinalGet,
  encodeView,
} from "./escrow-calls";
import {
  EvmReceipt,
  EvmSigner,
  EvmSigningAccount,
  EvmTransactionReverted,
  JsonRpcEscrow,
} from "./json-rpc-escrow";
import {
  FetchLike,
  JsonRpcError,
  JsonRpcTransport,
  MAX_BATCH_SIZE,
} from "./json-rpc-client";

/** The escrow at the address is not the one the configuration asks for. */
export class EvmDeploymentMismatch extends JsonRpcError {
  constructor(message: string) {
    super(message);
    this.name = "EvmDeploymentMismatch";
  }
}

export interface JsonRpcTargetLedgerOptions {
  readonly ledgerId: string;
  /** The URL of the node. */
  readonly url: string;
  /** The identifier of the chain the transactions are signed for. */
  readonly chainId: number;
  /** The address of the deployed escrow. */
  readonly escrowAddress: string;
  /** The committee of the configuration, in order; each member prepares and approves with its own key. */
  readonly committee: readonly string[];
  /**
   * The distinct prepares that prepare the escrow, and the approvals a commit
   * needs: the quorum Q_e of the configuration. The escrow must have been
   * deployed with it.
   */
  readonly quorum: number;
  /**
   * What the escrow stores for each entry of the plan: the migration
   * granularity of the configuration. The escrow must have been deployed
   * with it; an escrow that stores the latest value of each key when the
   * option names none.
   */
  readonly migrationGranularity?: MigrationGranularity | EscrowGranularity;
  /** Last target block height at which commit() executes (delta_G). */
  readonly globalTimeoutHeight?: number;
  /** The key of each member, by member id. */
  readonly signers: Readonly<Record<string, EvmSigningAccount>>;
  /** Additional named signers for open `storeBatch` / outsider callers. */
  readonly extraSigners?: Readonly<Record<string, EvmSigner>>;
  /** The account that stages the plan and submits the commit by default. */
  readonly writer: EvmSigner;
  /**
   * The keccak-256 of the runtime code the escrow must run, as a
   * 0x-prefixed 32-byte value. When given, the code at the escrow's address
   * must hash to it before anything is sent to the escrow.
   */
  readonly expectedCodeDigest?: string;
  /** The gas price of the transactions, in wei; the price of the node when omitted. */
  readonly gasPrice?: bigint;
  /** The gas limit of a transaction whose call reverts (one million when omitted). */
  readonly fallbackGasLimit?: bigint;
  /** The blocks a receipt must be under before it is taken as final; one when omitted. */
  readonly confirmations?: number;
  /** How many times a receipt is read before the transaction is reported unconfirmed; 200 when omitted. */
  readonly receiptAttempts?: number;
  /** The pause between two readings of a receipt, in milliseconds; 50 when omitted. */
  readonly receiptPauseMs?: number;
  /**
   * How many views one request to the node carries when the ledger reads
   * many that depend on nothing, the final state and the staged entries
   * for one; one when omitted, a request a view as the run reads them. The
   * node must answer a batch of requests, as the local node does.
   */
  readonly readBatchSize?: number;
  /**
   * The gas limit of a `storeBatch` transaction. Sent without an estimate when
   * given; the node estimates it when omitted, as a batch costs by its size.
   */
  readonly storeBatchGasLimit?: bigint;
  /** Legacy alias for `storeBatchGasLimit` when `blockSize == 1`. */
  readonly stageGasLimit?: bigint;
  /** Legacy alias for `storeBatchGasLimit`. */
  readonly stageBatchGasLimit?: bigint;
  /** Optional target transaction/block limit overrides for testing. */
  readonly targetLimits?: ITargetBatchLimits;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  /**
   * How the requests reach the node when no fetch is given: the global
   * fetch when omitted, or the connections the http module of Node keeps
   * open ("http").
   */
  readonly transport?: JsonRpcTransport;
}

/** What one call of an entry point cost on the node. */
export interface EntryPointCost {
  readonly entryPoint:
    | "prepare"
    | "storeBatch"
    | "claim"
    | "approve"
    | "commit";
  readonly receipt: EvmReceipt;
  readonly caller?: string;
  readonly firstIndex?: number;
  readonly blockSize?: number;
  readonly calldataBytes?: number;
  readonly changed?: boolean;
}

const ZERO_LABEL = `0x${"00".repeat(32)}`;

/** What a failure is reported as: the entry point that was called. */
type Operation = EntryPointCost["entryPoint"];

function labelOf(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

function bytesOfLabel(label: string): Uint8Array {
  return hexToBytes(label);
}

function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

function text(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("utf8");
}

/** The label of an prepared field; "" where the contract holds zeros. */
function preparedLabel(bytes: Uint8Array): string {
  const label = labelOf(bytes);
  return label === ZERO_LABEL ? "" : label;
}

/** Controller authorization is a set, not a list of votes or an ordering. */
function sameControllerSet(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const expected = new Set(right);
  return (
    expected.size === right.length &&
    left.length === right.length &&
    left.every((key) => expected.delete(key))
  );
}

/**
 * The granularity the escrow of these options stores: the one the option
 * names, the latest value of each key when it names none. Refused before
 * anything is deployed for a level no escrow can be deployed with.
 */
/** EIP-7825 per-transaction gas cap (Osaka, 2^24 = 16,777,216). */
export const EIP_7825_TX_GAS_CAP = 16_777_216;
/** Standard Ethereum p2p transaction size limit (128 KiB). */
export const DEFAULT_EVM_MAX_TX_BYTES = 131_072;

function storedGranularityOf(
  options: Pick<JsonRpcTargetLedgerOptions, "migrationGranularity">,
): EscrowGranularity {
  const granularity = options.migrationGranularity ?? "packed";
  if (granularity === "full") {
    throw new Error(
      "evm target: the escrow cannot be deployed for the granularity full: no history is replayed",
    );
  }
  return granularity;
}

interface PendingMeta {
  readonly caller?: string;
  readonly firstIndex?: number;
  readonly blockSize?: number;
}

export class JsonRpcTargetLedger implements ITargetLedger {
  readonly ledgerId: string;
  private readonly node: JsonRpcEscrow;
  private readonly address: string;
  private readonly committee: readonly string[];
  private readonly quorum: number;
  private readonly expectedGranularity: EscrowGranularity | undefined;
  private readonly expectedGlobalTimeout: number | undefined;
  private readonly signers: Readonly<Record<string, EvmSigningAccount>>;
  private readonly extraSigners: Readonly<Record<string, EvmSigner>>;
  private readonly deploymentCode?: Uint8Array;
  private deployment?: Promise<void>;
  private creationReceipt: EvmReceipt | null = null;
  private readonly memberOfAddress: ReadonlyMap<string, string>;
  private readonly writer: EvmSigner;
  private readonly expectedCodeDigest: string | undefined;
  private readonly storeBatchGasLimit: bigint | undefined;
  private readonly singleEntryGasLimit: bigint | undefined;
  private readonly configuredTargetLimits: ITargetBatchLimits | undefined;
  private cachedTargetLimits: ITargetBatchLimits | null = null;
  private readonly costs: EntryPointCost[] = [];
  /** The receipts of the transactions sent and not yet awaited, in the order of the sends. */
  private pending: {
    readonly entryPoint: EntryPointCost["entryPoint"];
    readonly receipt: Promise<EvmReceipt>;
    /** When the transaction was sent: the time of its receipt is measured from it. */
    readonly sentAt: number;
    readonly meta?: PendingMeta;
  }[] = [];
  /**
   * The listeners of the run's operation log: one report for every
   * transaction whose receipt is read.
   */
  private readonly receiptListeners: ((receipt: EscrowReceipt) => void)[] = [];
  private deploymentChecked = false;
  private readonly readBatchSize: number;

  constructor(options: JsonRpcTargetLedgerOptions, creationCode?: Uint8Array) {
    this.deploymentCode = creationCode?.slice();
    if (!this.deploymentCode && options.committee.length === 0) {
      throw new Error("evm target: a committee has at least one member");
    }
    const readBatchSize = options.readBatchSize ?? 1;
    if (!Number.isInteger(readBatchSize) || readBatchSize < 1) {
      throw new Error(
        "evm target: the size of a batch of views is an integer of at least one",
      );
    }
    this.readBatchSize = readBatchSize;
    if (!Number.isInteger(options.quorum) || options.quorum < 1) {
      throw new Error("evm target: the quorum is at least one");
    }
    for (const member of options.committee) {
      if (options.signers[member] === undefined) {
        throw new Error(`evm target: no key for the member ${member}`);
      }
    }
    const granularity = storedGranularityOf(options);
    this.ledgerId = options.ledgerId;
    this.address = normalizeAddress(options.escrowAddress);
    this.committee = options.committee;
    this.quorum = options.quorum;
    this.expectedGranularity =
      options.migrationGranularity === undefined ? undefined : granularity;
    this.expectedGlobalTimeout = options.globalTimeoutHeight;
    this.signers = options.signers;
    this.extraSigners = options.extraSigners ?? {};
    this.writer = options.writer;
    this.expectedCodeDigest = options.expectedCodeDigest;
    this.storeBatchGasLimit =
      options.storeBatchGasLimit ?? options.stageBatchGasLimit;
    this.singleEntryGasLimit = options.stageGasLimit;
    this.configuredTargetLimits = options.targetLimits;
    this.memberOfAddress = new Map(
      options.committee.map((member) => [
        normalizeAddress(options.signers[member].address),
        member,
      ]),
    );
    if (this.memberOfAddress.size !== this.committee.length)
      throw new EvmDeploymentMismatch("Target controllers must be distinct");
    this.node = new JsonRpcEscrow({
      url: options.url,
      chainId: options.chainId,
      gasPrice: options.gasPrice,
      fallbackGasLimit: options.fallbackGasLimit,
      confirmations: options.confirmations,
      receiptAttempts: options.receiptAttempts,
      receiptPauseMs: options.receiptPauseMs,
      transport: options.transport,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
  }

  /** Reserve a predicted address offline. Agreement will submit the CREATE. */
  static reserve(
    options: JsonRpcTargetLedgerOptions,
    code: Uint8Array,
  ): JsonRpcTargetLedger {
    return new JsonRpcTargetLedger(options, code);
  }

  /** Do not redeploy an attached instance, retry a failed CREATE at another
   * nonce, or silently change the reserved address. */
  public async deployMigrator(): Promise<void> {
    const code = this.deploymentCode;
    if (!code) return;
    this.deployment ??= this.deployReserved(code);
    await this.deployment;
  }

  private async deployReserved(code: Uint8Array): Promise<void> {
    if (this.quorum > this.committee.length)
      throw new EvmDeploymentMismatch(
        "Not enough returned controllers to deploy",
      );
    const nonce = await this.node.nonceOf(this.writer.address);
    if (contractAddress(this.writer.address, nonce) !== this.address)
      throw new EvmDeploymentMismatch("Reserved migrator nonce changed");
    const result = await this.node.deploy(
      this.writer,
      code,
      [...this.memberOfAddress.keys()],
      this.quorum,
      GRANULARITY_CODES[this.expectedGranularity ?? "packed"],
      this.expectedGlobalTimeout ?? DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
    );
    if (result.address !== this.address)
      throw new EvmDeploymentMismatch("Unexpected CREATE address");
    // deploy() awaited success/confirmations and matched contractAddress
    // against the CREATE address. Only attribute gas if the receipt itself
    // also identifies the signed transaction. Never use an entry-point cost.
    if (result.receipt.transactionHashVerified === true) {
      this.creationReceipt = result.receipt;
    }
  }

  /** Agreement's confirmed CREATE, separate from all escrow entry points.
   * Attaching to an existing deployment incurs no measurable CREATE here. */
  public get deploymentReceipt(): Readonly<EvmReceipt> | null {
    return this.creationReceipt;
  }

  public async inspectMigrator() {
    const read = await this.node.inspectControllers(
      this.address,
      this.expectedCodeDigest,
    );
    return { ...read, migratorAddress: this.address };
  }

  public async readControllerActions() {
    return this.node.readControllerActions(this.ledgerId, this.address);
  }

  public async readControllerCommit() {
    return this.node.readControllerCommit(this.ledgerId, this.address);
  }

  /**
   * Deploys the escrow on the node, with the committee, the quorum and the
   * migration granularity of the options, and returns the ledger over it.
   */
  static async deploy(
    options: Omit<JsonRpcTargetLedgerOptions, "escrowAddress">,
    creationCode: Uint8Array,
  ): Promise<{
    readonly ledger: JsonRpcTargetLedger;
    readonly receipt: EvmReceipt;
  }> {
    const committee = options.committee;
    const signers = options.signers;
    const addresses = committee.map((member) => signers[member].address);
    const node = new JsonRpcEscrow({
      url: options.url,
      chainId: options.chainId,
      gasPrice: options.gasPrice,
      fallbackGasLimit: options.fallbackGasLimit,
      confirmations: options.confirmations,
      receiptAttempts: options.receiptAttempts,
      receiptPauseMs: options.receiptPauseMs,
      transport: options.transport,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
    const deployed = await node.deploy(
      options.writer,
      creationCode,
      addresses,
      options.quorum,
      GRANULARITY_CODES[storedGranularityOf(options)],
      options.globalTimeoutHeight ?? DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
    );
    return {
      ledger: new JsonRpcTargetLedger({
        ...options,
        escrowAddress: deployed.address,
      }),
      receipt: deployed.receipt,
    };
  }

  /** The address of the escrow. */
  escrowAddress(): string {
    return this.address;
  }

  /**
   * What the calls of the entry points cost so far, in the order of the
   * calls. A transaction that reverted is among them, with the status of
   * its receipt: its gas is spent.
   */
  entryPointCosts(): readonly EntryPointCost[] {
    return this.costs;
  }

  /**
   * The bytes of calldata of a transaction sent to the escrow through this
   * ledger, by the hash the node took it under; null for a transaction
   * another client sent. What the ledger sent is what the node holds: the
   * bytes are read here, and not asked of the node.
   */
  calldataBytesOf(hash: string): number | null {
    return this.node.calldataBytesOf(hash);
  }

  /**
   * Reads what the escrow was deployed with - its committee, its quorum
   * and, when the option names one, its granularity - and, when a code
   * digest is given, the hash of its code, and refuses a mismatch with the
   * configuration. Read once; nothing is sent before it.
   */
  async checkDeployment(): Promise<void> {
    if (this.deploymentChecked) {
      return;
    }
    const deployed = (await this.node.committee(this.address)).map(
      normalizeAddress,
    );
    const configured = this.committee.map((member) =>
      normalizeAddress(this.signers[member].address),
    );
    if (!sameControllerSet(deployed, configured)) {
      throw new EvmDeploymentMismatch(
        `evm target: the escrow at ${this.address} takes the committee [${deployed.join(", ")}], the configuration names [${configured.join(", ")}]`,
      );
    }
    const quorum = await this.node.approvalQuorum(this.address);
    if (quorum !== BigInt(this.quorum)) {
      throw new EvmDeploymentMismatch(
        `evm target: the escrow at ${this.address} is deployed with a quorum of ${quorum}, the configuration says ${this.quorum}`,
      );
    }
    const expectedGranularity = this.expectedGranularity;
    if (expectedGranularity !== undefined) {
      const stored = await this.migrationGranularity();
      if (stored !== expectedGranularity) {
        throw new EvmDeploymentMismatch(
          `evm target: the escrow at ${this.address} stores ${stored}, the configuration says ${expectedGranularity}`,
        );
      }
    }
    if (this.expectedGlobalTimeout !== undefined) {
      const storedTimeout = Number(await this.node.globalTimeout(this.address));
      if (storedTimeout !== this.expectedGlobalTimeout) {
        throw new EvmDeploymentMismatch(
          `evm target: the escrow at ${this.address} has globalTimeout ${storedTimeout}, the configuration says ${this.expectedGlobalTimeout}`,
        );
      }
    }
    if (this.expectedCodeDigest !== undefined) {
      const code = await this.node.codeOf(this.address);
      const digest = `0x${Buffer.from(keccak256Hashing.keccak256([code])).toString("hex")}`;
      if (digest !== this.expectedCodeDigest.toLowerCase()) {
        throw new EvmDeploymentMismatch(
          `evm target: the code at ${this.address} hashes to ${digest}, not to the expected ${this.expectedCodeDigest}`,
        );
      }
    }
    this.deploymentChecked = true;
  }

  // ---- the entry points -------------------------------------------------------

  /** prepare(c*, d*, leafCount, depth), in the name of the member that prepares. */
  async prepare(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    await this.checkDeployment();
    await this.call("prepare", () =>
      this.node.prepare(
        this.signerOf(memberId),
        this.address,
        bytesOfLabel(cStar),
        bytesOfLabel(dStar),
        leafCount,
        depth,
      ),
    );
  }

  /**
   * storeBatch(c*, d*, firstIndex, blockSize, blockRoot, entries, proof),
   * by the writer (or `callerId`): an aligned batch of entries (from 1
   * upwards) with one Merkle proof. Sent and not awaited so batches pipeline;
   * a failure surfaces at the next awaited operation.
   */
  async storeBatch(
    cStar: string,
    dStar: string,
    batch: StagedPlanBatch,
    callerId?: string,
  ): Promise<void> {
    await this.checkDeployment();
    const signer = this.writerSignerOf(callerId);
    const gasLimit =
      this.storeBatchGasLimit ??
      (batch.blockSize === 1 ? this.singleEntryGasLimit : undefined);
    const sent = await this.node.storeBatch(
      signer,
      this.address,
      bytesOfLabel(cStar),
      bytesOfLabel(dStar),
      batch,
      gasLimit,
    );
    const receipt = sent.receipt;
    // Awaited later; a rejection before then is not to go unhandled.
    void receipt.catch(() => undefined);
    this.pending.push({
      entryPoint: "storeBatch",
      receipt,
      sentAt: Date.now(),
      meta: {
        caller: signer.address,
        firstIndex: batch.firstIndex,
        blockSize: batch.blockSize,
      },
    });
  }

  /** Queries the node's block gas limit and enforces EIP-7825 + p2p payload limits. */
  async targetLimits(): Promise<ITargetBatchLimits> {
    if (this.cachedTargetLimits !== null) {
      return this.cachedTargetLimits;
    }
    const rawBlockLimit = await this.node.blockGasLimit().catch(() => null);
    const blockGasLimit =
      this.configuredTargetLimits?.blockGasLimit ??
      (rawBlockLimit !== null ? Number(rawBlockLimit) : 30_000_000);
    const maxTxGas =
      this.configuredTargetLimits?.maxTxGas ??
      Math.min(blockGasLimit, EIP_7825_TX_GAS_CAP);
    const maxTxBytes =
      this.configuredTargetLimits?.maxTxBytes ?? DEFAULT_EVM_MAX_TX_BYTES;
    this.cachedTargetLimits = { maxTxGas, blockGasLimit, maxTxBytes };
    return this.cachedTargetLimits;
  }

  /**
   * claim(c*, d*, index, layer, key, value, proof), in the user's name,
   * after the commit: the receipt is awaited, as the next claim follows it.
   */
  async claim(
    cStar: string,
    dStar: string,
    transaction: StagedCall,
  ): Promise<void> {
    await this.settle();
    await this.call(
      "claim",
      () =>
        this.node.claim(
          this.writer,
          this.address,
          bytesOfLabel(cStar),
          bytesOfLabel(dStar),
          transaction,
          utf8(transaction.key),
          utf8(transaction.value),
        ),
      {
        caller: this.writer.address,
        firstIndex: transaction.index,
        blockSize: 1,
      },
    );
  }

  /** approve(c*, d*), in the name of the member that approves. */
  async approve(memberId: string, cStar: string, dStar: string): Promise<void> {
    await this.settle();
    const signer = this.signerOf(memberId);
    await this.call(
      "approve",
      () =>
        this.node.approve(
          signer,
          this.address,
          bytesOfLabel(cStar),
          bytesOfLabel(dStar),
        ),
      { caller: signer.address },
    );
  }

  /** commit(), by the writer (or `callerId`): the contract takes no argument, the record is the core's. */
  async commit(_record?: unknown, callerId?: string): Promise<void> {
    await this.settle();
    const signer = this.writerSignerOf(callerId);
    await this.call("commit", () => this.node.commit(signer, this.address), {
      caller: signer.address,
    });
  }

  /**
   * Hands over every transaction sent to the escrow when its receipt is
   * read, with the gas it used and the time it took from the send: a
   * transaction that reverted is handed over too, as its gas is spent.
   */
  onReceipt(listener: (receipt: EscrowReceipt) => void): void {
    this.receiptListeners.push(listener);
  }

  // ---- the views ---------------------------------------------------------------

  /** The endorsed pair the escrow was prepared with; empty labels before that. */
  async preparedPair(): Promise<PreparedPair> {
    const tuple = await this.preparedTuple();
    return { cStar: tuple.cStar, dStar: tuple.dStar };
  }

  /**
   * The members that prepared the tuple, in order; none for a tuple that is
   * not a pair of labels, i.e. before the escrow is prepared.
   */
  async preparers(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    await this.settle();
    if (cStar === "" || dStar === "") {
      return [];
    }
    const preparers = await this.node.preparers(
      this.address,
      bytesOfLabel(cStar),
      bytesOfLabel(dStar),
      leafCount,
      depth,
    );
    return preparers.map(
      (address) =>
        this.memberOfAddress.get(normalizeAddress(address)) ?? address,
    );
  }

  /** The number of the plan's transactions; 0 before the escrow is prepared. */
  async leafCount(): Promise<number> {
    return (await this.preparedTuple()).leafCount;
  }

  /** The number of levels of the plan's tree; 0 before the escrow is prepared. */
  async depth(): Promise<number> {
    return (await this.preparedTuple()).depth;
  }

  /** The number of staged transactions. */
  async stagedCount(): Promise<number> {
    await this.settle();
    return Number(await this.node.stagedCount(this.address));
  }

  /** Whether the leaf at `leafIndex` is staged. */
  async isStaged(leafIndex: number): Promise<boolean> {
    await this.settle();
    return this.node.isStaged(this.address, leafIndex);
  }

  /** Batched check for `[firstIndex, firstIndex + count)` in at most ceil(count / MAX_BATCH_SIZE) RPC requests. */
  async isStagedBatch(
    firstIndex: number,
    count: number,
  ): Promise<readonly boolean[]> {
    await this.settle();
    return this.node.areStaged(this.address, firstIndex, count, MAX_BATCH_SIZE);
  }

  /** What the escrow stores for each entry, as its `granularity()` view names it. */
  async migrationGranularity(): Promise<EscrowGranularity> {
    await this.settle();
    return granularityOfCode(await this.node.granularity(this.address));
  }

  /** Global timeout height (delta_G) deployed on the escrow. */
  async globalTimeoutHeight(): Promise<number> {
    await this.settle();
    return Number(await this.node.globalTimeout(this.address));
  }

  /** The number of entries the users claimed at packed digest; 0 under another granularity. */
  async claimedCount(): Promise<number> {
    await this.settle();
    return Number(await this.node.claimedCount(this.address));
  }

  /** Whether the entry at `leafIndex` was claimed. */
  async isClaimed(leafIndex: number): Promise<boolean> {
    await this.settle();
    return this.node.isClaimed(this.address, leafIndex);
  }

  /** True while the escrow is prepared and every leaf of the plan is staged. */
  async fullyStaged(): Promise<boolean> {
    await this.settle();
    return this.node.fullyStaged(this.address);
  }

  /** The members that approved, in the order of their approvals. */
  async approvals(): Promise<readonly string[]> {
    await this.settle();
    const approvers = await this.node.approvers(this.address);
    return approvers.map(
      (address) =>
        this.memberOfAddress.get(normalizeAddress(address)) ?? address,
    );
  }

  /** What the escrow recorded when it committed, as it holds it. */
  async commitRecord(): Promise<EscrowCommitRecord | null> {
    if (!(await this.isCommitted())) {
      return null;
    }
    const record = await this.node.commitRecord(this.address);
    return {
      cStar: labelOf(record.cStar),
      dStar: labelOf(record.dStar),
      approvers: record.approvers.map(
        (address) =>
          this.memberOfAddress.get(normalizeAddress(address)) ?? address,
      ),
      transactionCount: Number(record.transactionCount),
    };
  }

  /**
   * Final state, enumerated as the contract enumerates it; null until the
   * commit. At digest the contract holds the 32 bytes of each entry's
   * digest, given here as the 0x-prefixed hex string the core compares.
   */
  async finalState(): Promise<ReadonlyMap<string, string> | null> {
    return this.readFinalState(this.readBatchSize);
  }

  /**
   * The final state as a reader outside a run reads it: the same views, at
   * the same block, several to a request. Nothing changes the escrow once
   * its run is over, and the state of a thousand entries is then read in
   * twenty requests where the run's ledger reads it in two thousand. The
   * run keeps its own reading (finalState), as the options batch it or not.
   */
  async settledFinalState(): Promise<ReadonlyMap<string, string> | null> {
    return this.readFinalState(MAX_BATCH_SIZE);
  }

  async finalGet(key: string): Promise<string | null> {
    await this.settle();
    if (!(await this.isCommitted()) || key.length === 0) {
      return null;
    }
    const raw = await this.node.call(this.address, encodeFinalGet(utf8(key)));
    const bytes = decodeBytes(raw);
    if (bytes.length === 0) {
      return null;
    }
    const gran = await this.migrationGranularity();
    return gran === "digest"
      ? bytesToHex(bytes)
      : Buffer.from(bytes).toString("utf8");
  }

  async finalHas(key: string): Promise<boolean> {
    await this.settle();
    return this.node.finalHas(this.address, utf8(key));
  }

  async finalVerify(
    key: string,
    layer: number,
    value: string,
  ): Promise<boolean> {
    await this.settle();
    return this.node.finalVerify(this.address, utf8(key), layer, utf8(value));
  }

  /** The final state, in requests of `size` views at most. */
  private async readFinalState(
    size: number,
  ): Promise<ReadonlyMap<string, string> | null> {
    await this.settle();
    const address = this.address;
    if (
      !decodeBool(
        await this.node.call(
          address,
          encodeView(ESCROW_SIGNATURES.isCommitted),
        ),
      )
    ) {
      return null;
    }
    // The granularity names the form of a value and the count the entries
    // to read: neither depends on an entry.
    const [stored, count] = await this.node.views(
      address,
      [
        encodeView(ESCROW_SIGNATURES.granularity),
        encodeView(ESCROW_SIGNATURES.finalCount),
      ],
      size,
    );
    const atDigest = granularityOfCode(decodeGranularity(stored)) === "digest";
    const total = Number(decodeUint(count));
    // The keys first, then the values they name: the requests of either
    // reading stand on the count alone.
    const keys = (
      await this.node.views(
        address,
        Array.from({ length: total }, (_, index) =>
          encodeCall(ESCROW_SIGNATURES.finalKeyAt, [BigInt(index)]),
        ),
        size,
      )
    ).map((data) => text(decodeBytes(data)));
    const values = (
      await this.node.views(
        address,
        keys.map((key) => encodeCall(ESCROW_SIGNATURES.finalGet, [utf8(key)])),
        size,
      )
    ).map(decodeBytes);
    const state = new Map<string, string>();
    keys.forEach((key, index) => {
      const value = values[index] as Uint8Array;
      state.set(key, atDigest ? labelOf(value) : text(value));
    });
    return state;
  }

  /** The entries the escrow holds, by leaf index: the staged ones at packed and digest, the claimed ones at packed digest. */
  async stagedEntries(): Promise<readonly EscrowEntry[]> {
    await this.settle();
    const address = this.address;
    // The tuple names the leaves and the granularity what a leaf holds:
    // neither depends on a leaf.
    const [tuple, stored] = await this.node.views(
      address,
      [
        encodeView(ESCROW_SIGNATURES.preparedTuple),
        encodeView(ESCROW_SIGNATURES.granularity),
      ],
      this.readBatchSize,
    );
    const leafCount = Number(decodePreparedTuple(tuple).leafCount);
    const granularity = granularityOfCode(decodeGranularity(stored));
    // A staged leaf of packed digest holds a bit only: its entry is the
    // user's claim. At digest an entry holds the 32 bytes of its digest.
    const claimedOnly = granularity === "packed-digest";
    const atDigest = granularity === "digest";
    const heldView = claimedOnly
      ? ESCROW_SIGNATURES.isClaimed
      : ESCROW_SIGNATURES.isStaged;
    // Which leaves are held is read in one go, an entry only where one is.
    const held = await this.node.views(
      address,
      Array.from({ length: leafCount }, (_, index) =>
        encodeCall(heldView, [BigInt(index)]),
      ),
      this.readBatchSize,
    );
    const indexes: number[] = [];
    held.forEach((leaf, index) => {
      if (decodeBool(leaf)) {
        indexes.push(index);
      }
    });
    const entries = await this.node.views(
      address,
      indexes.map((index) =>
        encodeCall(ESCROW_SIGNATURES.stagedEntry, [BigInt(index)]),
      ),
      this.readBatchSize,
    );
    return entries.map((data) => {
      const entry = decodeStagedEntry(data);
      return {
        layer: entry.layer,
        key: text(entry.key),
        value: atDigest ? labelOf(entry.value) : text(entry.value),
      };
    });
  }

  /** True while the escrow is prepared and not committed. */
  async isPrepared(): Promise<boolean> {
    await this.settle();
    return this.node.isPrepared(this.address);
  }

  async isCommitted(): Promise<boolean> {
    await this.settle();
    return this.node.isCommitted(this.address);
  }

  /** Number of commit activations recorded (must be 0 or 1). */
  async activationCount(): Promise<number> {
    await this.settle();
    return Number(await this.node.activationCount(this.address));
  }

  // ---- internals -----------------------------------------------------------------

  /** The tuple the escrow was prepared with, as labels and numbers; zeros read as empty. */
  private async preparedTuple(): Promise<{
    readonly cStar: string;
    readonly dStar: string;
    readonly leafCount: number;
    readonly depth: number;
  }> {
    await this.settle();
    const tuple = await this.node.preparedTuple(this.address);
    return {
      cStar: preparedLabel(tuple.cStar),
      dStar: preparedLabel(tuple.dStar),
      leafCount: Number(tuple.leafCount),
      depth: Number(tuple.depth),
    };
  }

  /** The key of a member of the committee; the constructor checked that it is there. */
  private signerOf(memberId: string): EvmSigningAccount {
    const signer = this.signers[memberId];
    if (signer === undefined) {
      throw new EscrowDisciplineError(
        "not-a-member",
        `${memberId} holds no key on this target`,
      );
    }
    return signer;
  }

  /** Resolves an EvmSigner for open calls (`stage`, `stageBatch`, `commit`): extraSigners, member EvmSigner, or default writer. */
  private writerSignerOf(callerId?: string): EvmSigner {
    if (callerId === undefined) {
      return this.writer;
    }
    const extra = this.extraSigners[callerId];
    if (extra !== undefined) {
      return extra;
    }
    const member = this.signers[callerId];
    if (member !== undefined && "privateKey" in member) {
      return member;
    }
    return this.writer;
  }

  /** Current block number of the node. */
  public blockNumber(): Promise<bigint> {
    return this.node.blockNumber();
  }

  /**
   * Awaits the receipts of every transaction sent and not yet awaited, and
   * deals with each in the order of the sends: a receipt is kept as a cost
   * and handed to the listeners, a reverted one too, as its gas is spent.
   * The first failure among them, in the order of the sends, is the failure
   * of this call, once every receipt has been dealt with: the transactions
   * sent after a refused one are on the node all the same, and their cost
   * must not be lost with it.
   */
  private async settle(): Promise<void> {
    const pending = this.pending;
    this.pending = [];
    const awaited = await Promise.all(
      pending.map(async (sent) => {
        try {
          return { ok: true as const, receipt: await sent.receipt };
        } catch (error) {
          return { ok: false as const, error, entryPoint: sent.entryPoint };
        }
      }),
    );
    let failed = false;
    let failure: unknown = undefined;
    for (let index = 0; index < awaited.length; index += 1) {
      const result = awaited[index];
      const sent = pending[index] as {
        entryPoint: EntryPointCost["entryPoint"];
        sentAt: number;
        meta?: PendingMeta;
      };
      if (result.ok) {
        this.record(sent.entryPoint, result.receipt, sent.sentAt, sent.meta);
      } else {
        // Every failure is dealt with, as the revert of a transaction is a receipt to keep and to hand over; the first is what this call fails with.
        const error = this.failureOf(
          sent.entryPoint,
          result.error,
          sent.sentAt,
          sent.meta,
        );
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    if (failed) {
      throw failure;
    }
  }

  /** One call of an entry point: a refusal of the contract is a refusal of the port. */
  private async call(
    entryPoint: EntryPointCost["entryPoint"],
    send: () => Promise<EvmReceipt>,
    meta?: PendingMeta,
  ): Promise<void> {
    const sentAt = Date.now();
    let receipt: EvmReceipt;
    try {
      receipt = await send();
    } catch (error) {
      throw this.failureOf(entryPoint, error, sentAt, meta);
    }
    this.record(entryPoint, receipt, sentAt, meta);
  }

  /**
   * Keeps the cost of a transaction under its entry point, and hands its
   * receipt to the listeners of the operation log.
   */
  private record(
    entryPoint: EntryPointCost["entryPoint"],
    receipt: EvmReceipt,
    sentAt: number,
    meta?: PendingMeta,
  ): void {
    const calldataBytes =
      this.node.calldataBytesOf(receipt.transactionHash) ?? undefined;
    const isStaging = entryPoint === "storeBatch";
    const changed =
      isStaging && receipt.logCount !== undefined
        ? receipt.logCount > 0
        : undefined;
    const enriched: Partial<EntryPointCost> = {
      ...(meta?.caller === undefined ? {} : { caller: meta.caller }),
      ...(meta?.firstIndex === undefined
        ? {}
        : { firstIndex: meta.firstIndex }),
      ...(meta?.blockSize === undefined ? {} : { blockSize: meta.blockSize }),
      ...(calldataBytes === undefined ? {} : { calldataBytes }),
      ...(changed === undefined ? {} : { changed }),
    };
    this.costs.push({ entryPoint, receipt, ...enriched });
    this.report(entryPoint, receipt, "mined", sentAt, enriched);
  }

  /** One report to the listeners of the operation log: a transaction, its receipt, and when it was sent. */
  private report(
    entryPoint: EscrowEntryPoint,
    receipt: EvmReceipt,
    status: EscrowReceipt["status"],
    sentAt: number,
    enriched: Partial<EscrowReceipt> = {},
  ): void {
    const reported: EscrowReceipt = {
      entryPoint,
      transactionHash: receipt.transactionHash,
      status,
      gasUsed: Number(receipt.gasUsed),
      receiptMs: Date.now() - sentAt,
      ...enriched,
    };
    for (const listener of this.receiptListeners) {
      listener(reported);
    }
  }

  private failureOf(
    operation: Operation,
    error: unknown,
    sentAt: number,
    meta?: PendingMeta,
  ): unknown {
    if (error instanceof EvmTransactionReverted) {
      const calldataBytes =
        this.node.calldataBytesOf(error.receipt.transactionHash) ?? undefined;
      const enriched: Partial<EntryPointCost> = {
        ...(meta?.caller === undefined ? {} : { caller: meta.caller }),
        ...(meta?.firstIndex === undefined
          ? {}
          : { firstIndex: meta.firstIndex }),
        ...(meta?.blockSize === undefined ? {} : { blockSize: meta.blockSize }),
        ...(calldataBytes === undefined ? {} : { calldataBytes }),
        changed: false,
      };
      this.costs.push({
        entryPoint: operation,
        receipt: error.receipt,
        ...enriched,
      });
      this.report(operation, error.receipt, "reverted", sentAt, enriched);
      return new EscrowDisciplineError(
        error.violation,
        `${operation} reverted in transaction ${error.receipt.transactionHash}: ${error.message}`,
      );
    }
    return error;
  }
}
