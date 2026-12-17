/*
 * BesuEscrowTarget: ITargetLedger over the AresEscrow contract (prepare, stage,
 * stageBatch, claim, approve and commit SEND transactions with the contract's
 * arguments; the escrow's views as CALLs). The discipline is the contract's
 * own, the same rules the protocol core applies: a revert reaches the core
 * as an EscrowDisciplineError, so its fail-closed migration path stays
 * exact. Every method awaits the facade it fronts, asynchronous like the
 * port it implements.
 *
 * Prepare and approve are submitted in the name of the member that prepares
 * or approves (the request carries its id as the signer); the commit takes
 * no argument, since the contract verifies nothing it cannot read itself;
 * the claim is the user's, after the commit.
 */

import {
  EscrowEntryPoint,
  EscrowReceipt,
  ITargetLedger,
  TargetControllers,
  MigratorInspectionRefusal,
  PreparedPair,
  StagedCall,
} from "../../migration/target-ledger";
import {
  EscrowCommitRecord,
  EscrowEntry,
  EscrowGranularity,
  StagedPlanBatch,
  granularityOfCode,
} from "../../migration/escrow-rules";
import { KvContractDeployment } from "../adapter-registry";
import { IBesuLedgerFacade } from "./besu-client";
import { SimulatedBesuLedger } from "./simulated-besu-ledger";

export interface BesuEscrowTargetOptions {
  readonly controllerKeys?: Readonly<Record<string, string>>;
  readonly facade: IBesuLedgerFacade;
  readonly deployment: KvContractDeployment;
}

/** The tuple the contract's `preparedTuple()` view reports. */
interface PreparedTuple {
  readonly cStar: string;
  readonly dStar: string;
  readonly leafCount: number;
  readonly depth: number;
}

export class BesuEscrowTarget implements ITargetLedger {
  public readonly ledgerId: string;
  private readonly facade: IBesuLedgerFacade;
  private readonly deployment: KvContractDeployment;
  private readonly controllers: TargetControllers;
  private lastCommitTxHash: string | null = null;
  /** The listeners of the run's operation log: one report per transaction the facade answers for. */
  private readonly receiptListeners: ((receipt: EscrowReceipt) => void)[] = [];

  constructor(options: BesuEscrowTargetOptions) {
    this.facade = options.facade;
    this.controllers = new TargetControllers(options.controllerKeys);
    this.deployment = options.deployment;
    this.ledgerId = options.facade.ledgerId;
  }

  public async deployMigrator(): Promise<void> {
    if (this.facade instanceof SimulatedBesuLedger)
      this.facade.simulatedCore.deployMigrator();
  }

  private deployedEscrow() {
    if (!(this.facade instanceof SimulatedBesuLedger))
      throw new Error(
        "Besu connector does not expose authenticated runtime inspection; use JsonRpcTargetLedger",
      );
    const core = this.facade.simulatedCore;
    if (core.migrationGranularity === null)
      throw new MigratorInspectionRefusal("missing-migrator");
    const escrow = core.deployedEscrow();
    if (escrow.migratorAddress !== this.deployment.address)
      throw new MigratorInspectionRefusal("unexpected-migrator");
    return escrow;
  }

  public async inspectMigrator() {
    return this.deployedEscrow().inspectMigrator();
  }

  public async readControllerActions() {
    return this.deployedEscrow().readControllerActions();
  }

  public async readControllerCommit() {
    return this.deployedEscrow().readControllerCommit();
  }

  /** prepare(c*, d*, leafCount, depth), in the name of the member that prepares. */
  public async prepare(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    await this.send(
      "prepare",
      [cStar, dStar, String(leafCount), String(depth)],
      this.controllers.key(memberId),
    );
  }

  /** storeBatch(c*, d*, firstIndex, blockSize, blockRoot, entries, proof), by anyone: an aligned batch of entries (from 1 upwards) with one proof. */
  public async storeBatch(
    cStar: string,
    dStar: string,
    batch: StagedPlanBatch,
    callerId?: string,
  ): Promise<void> {
    await this.send(
      "storeBatch",
      [
        cStar,
        dStar,
        String(batch.firstIndex),
        String(batch.blockSize),
        batch.blockRoot,
        JSON.stringify(batch.entries),
        JSON.stringify(batch.proof),
      ],
      undefined,
      {
        ...(callerId === undefined ? {} : { caller: callerId }),
        firstIndex: batch.firstIndex,
        blockSize: batch.blockSize,
      },
    );
  }

  /** claim(c*, d*, leafIndex, layer, key, value, proof), by the user of the entry, after the commit. */
  public async claim(
    cStar: string,
    dStar: string,
    transaction: StagedCall,
  ): Promise<void> {
    await this.send("claim", [
      cStar,
      dStar,
      String(transaction.index),
      String(transaction.layer),
      transaction.key,
      transaction.value,
      JSON.stringify(transaction.proof),
    ]);
  }

  /** approve(c*, d*), in the name of the member that approves. */
  public async approve(
    memberId: string,
    cStar: string,
    dStar: string,
  ): Promise<void> {
    await this.send("approve", [cStar, dStar], this.controllers.key(memberId), {
      caller: memberId,
    });
  }

  /**
   * commit(), by anyone. The record is the core's: it stays off the chain,
   * the contract verifies nothing of it.
   */
  public async commit(_record?: unknown, callerId?: string): Promise<void> {
    await this.send(
      "commit",
      [],
      undefined,
      callerId === undefined ? {} : { caller: callerId },
    );
  }

  /** The members that prepared the tuple, in order. */
  public async preparers(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    const output = await this.call("preparers", [
      cStar,
      dStar,
      String(leafCount),
      String(depth),
    ]);
    return (JSON.parse(output) as string[]).map((key) =>
      this.controllers.member(key),
    );
  }

  public async preparedPair(): Promise<PreparedPair> {
    const tuple = await this.preparedTuple();
    return { cStar: tuple.cStar, dStar: tuple.dStar };
  }

  public async leafCount(): Promise<number> {
    return (await this.preparedTuple()).leafCount;
  }

  public async depth(): Promise<number> {
    return (await this.preparedTuple()).depth;
  }

  public async stagedCount(): Promise<number> {
    return this.readCount(await this.call("stagedCount"), "stagedCount");
  }

  public async isStaged(leafIndex: number): Promise<boolean> {
    return (await this.call("isStaged", [String(leafIndex)])) === "true";
  }

  public async isStagedBatch(
    firstIndex: number,
    count: number,
  ): Promise<readonly boolean[]> {
    if (this.facade instanceof SimulatedBesuLedger) {
      return this.facade.simulatedCore
        .deployedEscrow()
        .isStagedBatch(firstIndex, count);
    }
    return Promise.all(
      Array.from({ length: Math.max(0, count) }, (_, offset) =>
        this.isStaged(firstIndex + offset),
      ),
    );
  }

  /** What the escrow stores for each entry, as its `granularity()` view names it. */
  public async migrationGranularity(): Promise<EscrowGranularity> {
    return granularityOfCode(
      this.readCount(await this.call("granularity"), "granularity"),
    );
  }

  public async globalTimeoutHeight(): Promise<number> {
    return Number(await this.call("globalTimeout"));
  }

  public async claimedCount(): Promise<number> {
    return this.readCount(await this.call("claimedCount"), "claimedCount");
  }

  public async isClaimed(leafIndex: number): Promise<boolean> {
    return (await this.call("isClaimed", [String(leafIndex)])) === "true";
  }

  public async fullyStaged(): Promise<boolean> {
    return (await this.call("fullyStaged")) === "true";
  }

  /** The members that approved, in the order of their approvals. */
  public async approvals(): Promise<readonly string[]> {
    return (JSON.parse(await this.call("approvers")) as string[]).map((key) =>
      this.controllers.member(key),
    );
  }

  /** What the escrow recorded when it committed, as it holds it. */
  public async commitRecord(): Promise<EscrowCommitRecord | null> {
    const output = await this.call("commitRecord");
    return this.controllers.record(output === "" ? null : JSON.parse(output));
  }

  /** Final state, enumerated as the contract enumerates it; null until the commit. */
  public async finalState(): Promise<ReadonlyMap<string, string> | null> {
    if (!(await this.isCommitted())) {
      return null;
    }
    const count = this.readCount(await this.call("finalCount"), "finalCount");
    const state = new Map<string, string>();
    for (let index = 0; index < count; index += 1) {
      const key = await this.call("finalKeyAt", [String(index)]);
      state.set(key, await this.call("finalGet", [key]));
    }
    return state;
  }

  public async finalGet(key: string): Promise<string | null> {
    const out = await this.call("finalGet", [key]);
    return out === "" ? null : out;
  }

  public async finalHas(key: string): Promise<boolean> {
    return (await this.call("finalHas", [key])) === "true";
  }

  public async finalVerify(
    key: string,
    layer: number,
    value: string,
  ): Promise<boolean> {
    return (
      (await this.call("finalVerify", [key, String(layer), value])) === "true"
    );
  }

  /** The staged transactions, by leaf index. */
  public async stagedEntries(): Promise<readonly EscrowEntry[]> {
    const leafCount = await this.leafCount();
    // A staged leaf of packed digest holds a bit only: its entry is the
    // user's claim.
    const claimedOnly = (await this.migrationGranularity()) === "packed-digest";
    const staged: EscrowEntry[] = [];
    for (let index = 0; index < leafCount; index += 1) {
      const held = claimedOnly
        ? await this.isClaimed(index)
        : await this.isStaged(index);
      if (held) {
        const output = await this.call("stagedEntry", [String(index)]);
        staged.push(JSON.parse(output) as EscrowEntry);
      }
    }
    return staged;
  }

  public async isPrepared(): Promise<boolean> {
    return (await this.call("isPrepared")) === "true";
  }

  public async isCommitted(): Promise<boolean> {
    return (await this.call("isCommitted")) === "true";
  }

  /** Number of commit activations recorded (must be 0 or 1). */
  public async activationCount(): Promise<number> {
    return this.readCount(
      await this.call("activationCount"),
      "activationCount",
    );
  }

  /** Transaction hash of the commit transaction (for transcripts/reports). */
  public getLastCommitTxHash(): string | null {
    return this.lastCommitTxHash;
  }

  /**
   * Hands over every transaction sent to the escrow as the facade answers
   * for it, with the gas the facade reports: a transaction of a simulated
   * ledger settles at once, so its receipt is handed over as it is sent.
   */
  public onReceipt(listener: (receipt: EscrowReceipt) => void): void {
    this.receiptListeners.push(listener);
  }

  private async preparedTuple(): Promise<PreparedTuple> {
    return JSON.parse(await this.call("preparedTuple")) as PreparedTuple;
  }

  /**
   * Submits a transaction. A refusal of the contract reaches the core as
   * the EscrowDisciplineError the facade raises, carrying the violation the
   * contract reverted with. Any other failure is a failure of the transport
   * or of the connector, not of the discipline: it surfaces as it is.
   */
  private async send(
    method: EscrowEntryPoint,
    params: readonly string[],
    signer?: string,
    extra: Partial<EscrowReceipt> = {},
  ): Promise<void> {
    const calldataBytes = params.join("").length;
    const response = await this.facade.invokeContract({
      contractName: this.deployment.contractId,
      contractAddress: this.deployment.address ?? "",
      invocationType: "SEND",
      methodName: method,
      params,
      ...(signer === undefined ? {} : { signer }),
    });
    if (method === "commit") {
      this.lastCommitTxHash = response.transactionHash ?? null;
    }
    // The transaction's receipt reaches the listeners as the facade reports
    // it; a facade that names no transaction reports none.
    if (response.transactionHash !== undefined) {
      const changed =
        response.callOutput === "true"
          ? true
          : response.callOutput === "false"
            ? false
            : undefined;
      const receipt: EscrowReceipt = {
        entryPoint: method,
        transactionHash: response.transactionHash,
        status: "mined",
        calldataBytes,
        ...(response.gasUsed === undefined
          ? {}
          : { gasUsed: response.gasUsed }),
        ...(changed === undefined ? {} : { changed }),
        ...extra,
      };
      for (const listener of this.receiptListeners) {
        listener(receipt);
      }
    }
  }

  private async call(
    method: string,
    params: readonly string[] = [],
  ): Promise<string> {
    const response = await this.facade.invokeContract({
      contractName: this.deployment.contractId,
      contractAddress: this.deployment.address ?? "",
      invocationType: "CALL",
      methodName: method,
      params,
    });
    return typeof response.callOutput === "string" ? response.callOutput : "";
  }

  /** A count view, as the contract reports it: a non-negative integer. */
  private readCount(output: string, view: string): number {
    const parsed = Number.parseInt(output, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(
        `BesuEscrowTarget(${this.ledgerId}): malformed ${view} output`,
      );
    }
    return parsed;
  }
}
