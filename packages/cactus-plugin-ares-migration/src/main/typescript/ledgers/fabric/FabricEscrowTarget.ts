/*
 * FabricEscrowTarget: ITargetLedger over the ares-kv chaincode's escrow
 * role (Prepare, Stage, StageBatch, Claim, Approve and Commit SEND
 * transactions with the chaincode's params; its views as CALLs). The
 * discipline is the chaincode's own, the same rules the protocol core
 * applies: a rejection reaches the core as an EscrowDisciplineError, so
 * its fail-closed migration path stays exact. Every method awaits the
 * facade it fronts, asynchronous like the port it implements.
 *
 * Prepare and Approve are submitted in the name of the member that prepares
 * or approves (the request carries its id as the signer); Commit takes no
 * argument, since the chaincode verifies nothing it cannot read itself;
 * Claim is the user's, after the commit.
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
  EscrowState,
  StagedPlanBatch,
  stagedInDeliveryOrder,
} from "../../migration/escrow-rules";
import { KvContractDeployment } from "../adapter-registry";
import { IFabricLedgerFacade, parseFabricEscrowState } from "./fabric-client";
import { SimulatedFabricLedger } from "./simulated-fabric-ledger";

export interface FabricEscrowTargetOptions {
  readonly controllerKeys?: Readonly<Record<string, string>>;
  readonly facade: IFabricLedgerFacade;
  readonly deployment: KvContractDeployment;
}

/** The entry point of the port that each function of the chaincode's escrow submits for. */
const ENTRY_POINTS = {
  Prepare: "prepare",
  StoreBatch: "storeBatch",
  Claim: "claim",
  Approve: "approve",
  Commit: "commit",
} as const satisfies Readonly<Record<string, EscrowEntryPoint>>;

export class FabricEscrowTarget implements ITargetLedger {
  public readonly ledgerId: string;
  private readonly facade: IFabricLedgerFacade;
  private readonly deployment: KvContractDeployment;
  private readonly controllers: TargetControllers;
  private lastCommitTxId: string | null = null;
  /** The listeners of the run's operation log: one report per transaction the facade answers for. */
  private readonly receiptListeners: ((receipt: EscrowReceipt) => void)[] = [];

  constructor(options: FabricEscrowTargetOptions) {
    this.facade = options.facade;
    this.controllers = new TargetControllers(options.controllerKeys);
    this.deployment = options.deployment;
    this.ledgerId = options.facade.ledgerId;
  }

  public async deployMigrator(): Promise<void> {
    if (this.facade instanceof SimulatedFabricLedger)
      this.facade.simulatedCore.deployMigrator();
  }

  private deployedEscrow() {
    if (!(this.facade instanceof SimulatedFabricLedger))
      throw new Error(
        "Fabric connector does not expose authenticated chaincode package inspection",
      );
    const core = this.facade.simulatedCore;
    if (core.migrationGranularity === null)
      throw new MigratorInspectionRefusal("missing-migrator");
    const escrow = core.deployedEscrow();
    if (
      escrow.migratorAddress !==
      `${this.deployment.channelName ?? "mychannel"}/${this.deployment.contractId}`
    )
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

  /** Prepare(c*, d*, leafCount, depth), in the name of the member that prepares. */
  public async prepare(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    await this.send(
      "Prepare",
      [cStar, dStar, String(leafCount), String(depth)],
      this.controllers.key(memberId),
    );
  }

  /** StoreBatch(c*, d*, firstIndex, blockSize, blockRoot, entries, proof), by anyone: an aligned batch of entries (from 1 upwards) with one proof. */
  public async storeBatch(
    cStar: string,
    dStar: string,
    batch: StagedPlanBatch,
    callerId?: string,
  ): Promise<void> {
    await this.send(
      "StoreBatch",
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

  /** Claim(c*, d*, leafIndex, layer, key, value, proof), by the user of the entry, after the commit. */
  public async claim(
    cStar: string,
    dStar: string,
    transaction: StagedCall,
  ): Promise<void> {
    await this.send("Claim", [
      cStar,
      dStar,
      String(transaction.index),
      String(transaction.layer),
      transaction.key,
      transaction.value,
      JSON.stringify(transaction.proof),
    ]);
  }

  /** Approve(c*, d*), in the name of the member that approves. */
  public async approve(
    memberId: string,
    cStar: string,
    dStar: string,
  ): Promise<void> {
    await this.send("Approve", [cStar, dStar], this.controllers.key(memberId), {
      caller: memberId,
    });
  }

  /**
   * Commit(), by anyone. The record is the core's: it stays off the ledger,
   * the chaincode verifies nothing of it.
   */
  public async commit(_record?: unknown, callerId?: string): Promise<void> {
    await this.send(
      "Commit",
      [],
      undefined,
      callerId === undefined ? {} : { caller: callerId },
    );
  }

  /**
   * Hands over every transaction sent to the escrow as the facade answers
   * for it, told by its transaction id.
   */
  public onReceipt(listener: (receipt: EscrowReceipt) => void): void {
    this.receiptListeners.push(listener);
  }

  /** The members that prepared the tuple, in order. */
  public async preparers(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    const output = await this.call("Preparers", [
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
    const state = await this.state();
    return { cStar: state.cStar, dStar: state.dStar };
  }

  public async leafCount(): Promise<number> {
    return (await this.state()).leafCount;
  }

  public async depth(): Promise<number> {
    return (await this.state()).depth;
  }

  public async stagedCount(): Promise<number> {
    return this.readCount(await this.call("StagedCount"), "StagedCount");
  }

  public async isStaged(leafIndex: number): Promise<boolean> {
    return (await this.call("IsStaged", [String(leafIndex)])) === "true";
  }

  public async isStagedBatch(
    firstIndex: number,
    count: number,
  ): Promise<readonly boolean[]> {
    if (this.facade instanceof SimulatedFabricLedger) {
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

  /** What the escrow stores for each entry, as the chaincode holds it. */
  public async migrationGranularity(): Promise<EscrowGranularity> {
    return (await this.state()).migrationGranularity;
  }

  public async globalTimeoutHeight(): Promise<number> {
    return Number(await this.call("GlobalTimeout"));
  }

  public async claimedCount(): Promise<number> {
    return this.readCount(await this.call("ClaimedCount"), "ClaimedCount");
  }

  public async isClaimed(leafIndex: number): Promise<boolean> {
    return (await this.call("IsClaimed", [String(leafIndex)])) === "true";
  }

  public async fullyStaged(): Promise<boolean> {
    return (await this.call("FullyStaged")) === "true";
  }

  /** The members that approved, in the order of their approvals. */
  public async approvals(): Promise<readonly string[]> {
    return (await this.state()).approvals.map((key) =>
      this.controllers.member(key),
    );
  }

  /** What the escrow recorded when it committed, as it holds it. */
  public async commitRecord(): Promise<EscrowCommitRecord | null> {
    const output = await this.call("GetCommitRecord");
    return this.controllers.record(output === "" ? null : JSON.parse(output));
  }

  /** Final state, enumerated as the chaincode enumerates it; null until the commit. */
  public async finalState(): Promise<ReadonlyMap<string, string> | null> {
    if (!(await this.isCommitted())) {
      return null;
    }
    const count = this.readCount(await this.call("FinalCount"), "FinalCount");
    const state = new Map<string, string>();
    for (let index = 0; index < count; index += 1) {
      const key = await this.call("FinalKeyAt", [String(index)]);
      state.set(key, await this.call("FinalGet", [key]));
    }
    return state;
  }

  public async finalGet(key: string): Promise<string | null> {
    const out = await this.call("FinalGet", [key]);
    return out === "" ? null : out;
  }

  public async finalHas(key: string): Promise<boolean> {
    return (await this.call("FinalHas", [key])) === "true";
  }

  public async finalVerify(
    key: string,
    layer: number,
    value: string,
  ): Promise<boolean> {
    return (
      (await this.call("FinalVerify", [key, String(layer), value])) === "true"
    );
  }

  /** The staged transactions, by leaf index. */
  public async stagedEntries(): Promise<readonly EscrowEntry[]> {
    return stagedInDeliveryOrder(await this.state());
  }

  public async isPrepared(): Promise<boolean> {
    return (await this.call("IsPrepared")) === "true";
  }

  public async isCommitted(): Promise<boolean> {
    return (await this.call("IsCommitted")) === "true";
  }

  /** Number of commit activations recorded (must be 0 or 1). */
  public async activationCount(): Promise<number> {
    return this.readCount(
      await this.call("ActivationCount"),
      "ActivationCount",
    );
  }

  /** Transaction id of the commit transaction (for transcripts/reports). */
  public getLastCommitTxId(): string | null {
    return this.lastCommitTxId;
  }

  /** The escrow's state as the chaincode holds it (one query). */
  private async state(): Promise<EscrowState> {
    return parseFabricEscrowState(await this.call("EscrowStateJson"));
  }

  /**
   * Submits a transaction. A refusal of the chaincode reaches the core as
   * the EscrowDisciplineError the facade raises, carrying the violation the
   * chaincode threw. Any other failure is a failure of the transport or of
   * the connector, not of the discipline: it surfaces as it is.
   */
  private async send(
    method: keyof typeof ENTRY_POINTS,
    params: readonly string[],
    signer?: string,
    extra: Partial<EscrowReceipt> = {},
  ): Promise<void> {
    const calldataBytes = params.join("").length;
    const response = await this.facade.transact({
      channelName: this.deployment.channelName ?? "mychannel",
      contractName: this.deployment.contractId,
      invocationType: "SEND",
      methodName: method,
      params,
      ...(signer === undefined ? {} : { signer }),
    });
    if (method === "Commit") {
      this.lastCommitTxId = response.transactionId;
    }
    const changed =
      method === "StoreBatch" &&
      (response.functionOutput === "true" ||
        response.functionOutput === "false")
        ? response.functionOutput === "true"
        : undefined;
    const receipt: EscrowReceipt = {
      entryPoint: ENTRY_POINTS[method],
      transactionHash: response.transactionId,
      status: "mined",
      calldataBytes,
      ...(changed === undefined ? {} : { changed }),
      ...extra,
    };
    for (const listener of this.receiptListeners) {
      listener(receipt);
    }
  }

  private async call(
    method: string,
    params: readonly string[] = [],
  ): Promise<string> {
    const response = await this.facade.transact({
      channelName: this.deployment.channelName ?? "mychannel",
      contractName: this.deployment.contractId,
      invocationType: "CALL",
      methodName: method,
      params,
    });
    return response.functionOutput;
  }

  /** A count view, as the chaincode reports it: a non-negative integer. */
  private readCount(output: string, view: string): number {
    const parsed = Number.parseInt(output, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(
        `FabricEscrowTarget(${this.ledgerId}): malformed ${view} output`,
      );
    }
    return parsed;
  }
}
