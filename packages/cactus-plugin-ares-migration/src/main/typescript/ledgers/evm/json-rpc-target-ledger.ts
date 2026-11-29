/*
 * The target ledger of a migration on an EVM node: the port of the protocol
 * core (ITargetLedger) realized by the Solidity migration escrow through
 * the JSON-RPC interface of the node, without an account library.
 *
 * The core hands over labels (0x-prefixed bytes32 strings), the
 * transactions of the plan with their proofs, and the member that arms or
 * approves; this class signs with the key of that member and sends the
 * transaction. A transaction that the contract refuses with one of its
 * custom errors is a refusal of the port that carries the violation the
 * contract named. Any other revert, and any failure of the transport, is
 * not a violation of the discipline: it is reported as what it is, and the
 * run ends with it.
 *
 * Before anything is sent, the escrow is read: its committee and its quorum
 * must be the configuration's, and, when a code digest is given, its code
 * must hash to it. An escrow deployed otherwise is refused.
 *
 * Staging pipelines: a stage transaction is sent and not awaited, the
 * transactions of the plan follow one another without waiting for receipts,
 * and their errors surface at the next awaited operation. Every view, every
 * approval and the commit first await the receipts of what was sent.
 *
 * Every receipt is kept, so that a report can give the cost of the run as
 * the node measured it.
 */

import { StagedPlanTransaction } from "../../plan-digest";
import { EscrowEntry } from "../../escrow-rules";
import {
  ArmedPair,
  EscrowCommitRecord,
  EscrowDisciplineError,
  ITargetLedger,
} from "../../target-ledger";
import { keccak256Hashing } from "../../hashing";
import { hexToBytes, normalizeAddress } from "./hex";
import {
  EvmReceipt,
  EvmSigner,
  EvmTransactionReverted,
  JsonRpcEscrow,
} from "./json-rpc-escrow";
import { FetchLike, JsonRpcError } from "./json-rpc-client";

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
  /** The committee of the configuration, in order; each member arms and approves with its own key. */
  readonly committee: readonly string[];
  /**
   * The distinct arms that arm the escrow, and the approvals a commit
   * needs: the quorum Q_e of the configuration. The escrow must have been
   * deployed with it.
   */
  readonly quorum: number;
  /** The key of each member, by member id. */
  readonly signers: Readonly<Record<string, EvmSigner>>;
  /** The account that stages the plan and submits the commit. */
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
  /** The gas limit of a stage transaction, sent without an estimate; one million when omitted. */
  readonly stageGasLimit?: bigint;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}

/** What one call of an entry point cost on the node. */
export interface EntryPointCost {
  readonly entryPoint: "arm" | "stage" | "approve" | "commit";
  readonly receipt: EvmReceipt;
}

const ZERO_LABEL = `0x${"00".repeat(32)}`;

/** One of the entry points, or a read: what a failure is reported as. */
type Operation = EntryPointCost["entryPoint"] | "read";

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

/** The label of an armed field; "" where the contract holds zeros. */
function armedLabel(bytes: Uint8Array): string {
  const label = labelOf(bytes);
  return label === ZERO_LABEL ? "" : label;
}

/** Whether two lists hold the same items in the same order. */
function sameList(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => item === right[index])
  );
}

export class JsonRpcTargetLedger implements ITargetLedger {
  readonly ledgerId: string;
  private readonly node: JsonRpcEscrow;
  private readonly address: string;
  private readonly committee: readonly string[];
  private readonly quorum: number;
  private readonly signers: Readonly<Record<string, EvmSigner>>;
  private readonly memberOfAddress: ReadonlyMap<string, string>;
  private readonly writer: EvmSigner;
  private readonly expectedCodeDigest: string | undefined;
  private readonly stageGasLimit: bigint;
  private readonly costs: EntryPointCost[] = [];
  /** The receipts of the transactions sent and not yet awaited, in the order of the sends. */
  private pending: {
    readonly entryPoint: EntryPointCost["entryPoint"];
    readonly receipt: Promise<EvmReceipt>;
  }[] = [];
  private deploymentChecked = false;

  constructor(options: JsonRpcTargetLedgerOptions) {
    if (options.committee.length === 0) {
      throw new Error("evm target: a committee has at least one member");
    }
    if (!Number.isInteger(options.quorum) || options.quorum < 1) {
      throw new Error("evm target: the quorum is at least one");
    }
    for (const member of options.committee) {
      if (options.signers[member] === undefined) {
        throw new Error(`evm target: no key for the member ${member}`);
      }
    }
    this.ledgerId = options.ledgerId;
    this.address = normalizeAddress(options.escrowAddress);
    this.committee = options.committee;
    this.quorum = options.quorum;
    this.signers = options.signers;
    this.writer = options.writer;
    this.expectedCodeDigest = options.expectedCodeDigest;
    this.stageGasLimit = options.stageGasLimit ?? 1_000_000n;
    this.memberOfAddress = new Map(
      options.committee.map((member) => [
        normalizeAddress((options.signers[member] as EvmSigner).address),
        member,
      ]),
    );
    this.node = new JsonRpcEscrow({
      url: options.url,
      chainId: options.chainId,
      gasPrice: options.gasPrice,
      fallbackGasLimit: options.fallbackGasLimit,
      confirmations: options.confirmations,
      receiptAttempts: options.receiptAttempts,
      receiptPauseMs: options.receiptPauseMs,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
  }

  /** Deploys the escrow on the node, with the committee and the quorum of the options, and returns the ledger over it. */
  static async deploy(
    options: Omit<JsonRpcTargetLedgerOptions, "escrowAddress">,
    creationCode: Uint8Array,
  ): Promise<{
    readonly ledger: JsonRpcTargetLedger;
    readonly receipt: EvmReceipt;
  }> {
    const committee = options.committee;
    const signers = options.signers;
    const addresses = committee.map(
      (member) => (signers[member] as EvmSigner).address,
    );
    const node = new JsonRpcEscrow({
      url: options.url,
      chainId: options.chainId,
      gasPrice: options.gasPrice,
      fallbackGasLimit: options.fallbackGasLimit,
      confirmations: options.confirmations,
      receiptAttempts: options.receiptAttempts,
      receiptPauseMs: options.receiptPauseMs,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
    const deployed = await node.deploy(
      options.writer,
      creationCode,
      addresses,
      options.quorum,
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

  /** What the calls of the entry points cost so far, in the order of the calls. */
  entryPointCosts(): readonly EntryPointCost[] {
    return this.costs;
  }

  /**
   * Reads what the escrow was deployed with - its committee and its quorum -
   * and, when a code digest is given, the hash of its code, and refuses a
   * mismatch with the configuration. Read once; nothing is sent before it.
   */
  async checkDeployment(): Promise<void> {
    if (this.deploymentChecked) {
      return;
    }
    const deployed = (await this.node.committee(this.address)).map(
      normalizeAddress,
    );
    const configured = this.committee.map((member) =>
      normalizeAddress((this.signers[member] as EvmSigner).address),
    );
    if (!sameList(deployed, configured)) {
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

  /** arm(c*, d*, leafCount, depth), in the name of the member that arms. */
  async arm(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    await this.checkDeployment();
    await this.call("arm", () =>
      this.node.arm(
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
   * stage(c*, d*, index, layer, key, value, proof), by the writer. The
   * transaction is sent and not awaited: the plan's transactions follow one
   * another, and a failure surfaces at the next awaited operation.
   */
  async stage(
    cStar: string,
    dStar: string,
    transaction: StagedPlanTransaction,
  ): Promise<void> {
    await this.checkDeployment();
    const sent = await this.node.stage(
      this.writer,
      this.address,
      bytesOfLabel(cStar),
      bytesOfLabel(dStar),
      transaction,
      utf8(transaction.key),
      utf8(transaction.value),
      this.stageGasLimit,
    );
    const receipt = sent.receipt;
    // Awaited later; a rejection before then is not to go unhandled.
    void receipt.catch(() => undefined);
    this.pending.push({ entryPoint: "stage", receipt });
  }

  /** approve(c*, d*), in the name of the member that approves. */
  async approve(memberId: string, cStar: string, dStar: string): Promise<void> {
    await this.settle();
    await this.call("approve", () =>
      this.node.approve(
        this.signerOf(memberId),
        this.address,
        bytesOfLabel(cStar),
        bytesOfLabel(dStar),
      ),
    );
  }

  /** commit(), by the writer: the contract takes no argument, the record is the core's. */
  async commit(): Promise<void> {
    await this.settle();
    await this.call("commit", () =>
      this.node.commit(this.writer, this.address),
    );
  }

  // ---- the views ---------------------------------------------------------------

  /** The endorsed pair the escrow was armed with; empty labels before that. */
  async armedPair(): Promise<ArmedPair> {
    const tuple = await this.armedTuple();
    return { cStar: tuple.cStar, dStar: tuple.dStar };
  }

  /**
   * The members that armed the tuple, in order; none for a tuple that is
   * not a pair of labels, i.e. before the escrow is armed.
   */
  async arms(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    await this.settle();
    if (cStar === "" || dStar === "") {
      return [];
    }
    const arms = await this.node.arms(
      this.address,
      bytesOfLabel(cStar),
      bytesOfLabel(dStar),
      leafCount,
      depth,
    );
    return arms.map(
      (address) =>
        this.memberOfAddress.get(normalizeAddress(address)) ?? address,
    );
  }

  /** The number of the plan's transactions; 0 before the escrow is armed. */
  async leafCount(): Promise<number> {
    return (await this.armedTuple()).leafCount;
  }

  /** The number of levels of the plan's tree; 0 before the escrow is armed. */
  async depth(): Promise<number> {
    return (await this.armedTuple()).depth;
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

  /** True while the escrow is armed and every leaf of the plan is staged. */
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

  /** Final state, enumerated as the contract enumerates it; null until the commit. */
  async finalState(): Promise<ReadonlyMap<string, string> | null> {
    if (!(await this.isCommitted())) {
      return null;
    }
    const count = Number(await this.node.finalCount(this.address));
    const state = new Map<string, string>();
    for (let index = 0; index < count; index += 1) {
      const key = text(await this.node.finalKeyAt(this.address, index));
      state.set(key, text(await this.node.finalGet(this.address, utf8(key))));
    }
    return state;
  }

  /** The staged transactions, by leaf index. */
  async stagedEntries(): Promise<readonly EscrowEntry[]> {
    await this.settle();
    const leafCount = await this.leafCount();
    const staged: EscrowEntry[] = [];
    for (let index = 0; index < leafCount; index += 1) {
      if (await this.node.isStaged(this.address, index)) {
        const entry = await this.node.stagedEntry(this.address, index);
        staged.push({
          layer: entry.layer,
          key: text(entry.key),
          value: text(entry.value),
        });
      }
    }
    return staged;
  }

  /** True while the escrow is armed and not committed. */
  async isArmed(): Promise<boolean> {
    await this.settle();
    return this.node.isArmed(this.address);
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

  /** The tuple the escrow was armed with, as labels and numbers; zeros read as empty. */
  private async armedTuple(): Promise<{
    readonly cStar: string;
    readonly dStar: string;
    readonly leafCount: number;
    readonly depth: number;
  }> {
    await this.settle();
    const tuple = await this.node.armedTuple(this.address);
    return {
      cStar: armedLabel(tuple.cStar),
      dStar: armedLabel(tuple.dStar),
      leafCount: Number(tuple.leafCount),
      depth: Number(tuple.depth),
    };
  }

  /** The key of a member of the committee; the constructor checked that it is there. */
  private signerOf(memberId: string): EvmSigner {
    const signer = this.signers[memberId];
    if (signer === undefined) {
      throw new EscrowDisciplineError(
        "not-a-member",
        `${memberId} holds no key on this target`,
      );
    }
    return signer;
  }

  /**
   * Awaits the receipts of every transaction sent and not yet awaited. The
   * first failure among them, in the order of the sends, is the failure of
   * this call; the receipts that arrived are kept as costs.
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
    for (let index = 0; index < awaited.length; index += 1) {
      const result = awaited[index];
      const entryPoint = (
        pending[index] as { entryPoint: EntryPointCost["entryPoint"] }
      ).entryPoint;
      if (result.ok) {
        this.record(entryPoint, result.receipt);
      } else {
        throw this.failureOf(entryPoint, result.error);
      }
    }
  }

  /** One call of an entry point: a refusal of the contract is a refusal of the port. */
  private async call(
    entryPoint: EntryPointCost["entryPoint"],
    send: () => Promise<EvmReceipt>,
  ): Promise<void> {
    let receipt: EvmReceipt;
    try {
      receipt = await send();
    } catch (error) {
      throw this.failureOf(entryPoint, error);
    }
    this.record(entryPoint, receipt);
  }

  /** Keeps the cost of a transaction under its entry point. */
  private record(
    entryPoint: EntryPointCost["entryPoint"],
    receipt: EvmReceipt,
  ): void {
    this.costs.push({ entryPoint, receipt });
  }

  /**
   * The error a failed operation surfaces as. A revert that names a
   * violation of the escrow discipline is a refusal of the port
   * (EscrowDisciplineError). Anything else - a require(string), a Panic, a
   * reorganisation, a node that cannot be reached - is a failure of the
   * transport or of the deployment, and surfaces as it is.
   */
  private failureOf(operation: Operation, error: unknown): unknown {
    if (error instanceof EvmTransactionReverted) {
      return new EscrowDisciplineError(
        error.violation,
        `${operation} reverted in transaction ${error.receipt.transactionHash}: ${error.message}`,
      );
    }
    return error;
  }
}
