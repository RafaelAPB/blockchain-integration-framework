/*
 * FabricEscrowTarget: ITargetLedger over the ares-kv chaincode's escrow
 * role (Arm, Stage, Approve and Commit SEND transactions with the
 * chaincode's params; its views as CALLs). The discipline is the
 * chaincode's own, the same rules the protocol core applies: a rejection
 * reaches the core as an EscrowDisciplineError, so its fail-closed
 * migration path stays exact. Every method awaits the facade it fronts,
 * asynchronous like the port it implements.
 *
 * Arm and Approve are submitted in the name of the member that arms or
 * approves (the request carries its id as the signer); Commit takes no
 * argument, since the chaincode verifies nothing it cannot read itself.
 */

import { ArmedPair, ITargetLedger } from "../../target-ledger";
import {
  EscrowCommitRecord,
  EscrowEntry,
  EscrowState,
  stagedInDeliveryOrder,
} from "../../escrow-rules";
import { StagedPlanTransaction } from "../../plan-digest";
import { KvContractDeployment } from "../adapter-registry";
import { IFabricLedgerFacade, parseFabricEscrowState } from "./fabric-client";

export interface FabricEscrowTargetOptions {
  readonly facade: IFabricLedgerFacade;
  readonly deployment: KvContractDeployment;
}

export class FabricEscrowTarget implements ITargetLedger {
  public readonly ledgerId: string;
  private readonly facade: IFabricLedgerFacade;
  private readonly deployment: KvContractDeployment;
  private lastCommitTxId: string | null = null;

  constructor(options: FabricEscrowTargetOptions) {
    this.facade = options.facade;
    this.deployment = options.deployment;
    this.ledgerId = options.facade.ledgerId;
  }

  /** Arm(c*, d*, leafCount, depth), in the name of the member that arms. */
  public async arm(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    await this.send(
      "Arm",
      [cStar, dStar, String(leafCount), String(depth)],
      memberId,
    );
  }

  /** Stage(c*, d*, leafIndex, layer, key, value, proof), by anyone. */
  public async stage(
    cStar: string,
    dStar: string,
    transaction: StagedPlanTransaction,
  ): Promise<void> {
    await this.send("Stage", [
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
    await this.send("Approve", [cStar, dStar], memberId);
  }

  /**
   * Commit(), by anyone. The record is the core's: it stays off the ledger,
   * the chaincode verifies nothing of it.
   */
  public async commit(): Promise<void> {
    await this.send("Commit", []);
  }

  /** The members that armed the tuple, in order. */
  public async arms(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    const output = await this.call("Arms", [
      cStar,
      dStar,
      String(leafCount),
      String(depth),
    ]);
    return JSON.parse(output) as readonly string[];
  }

  public async armedPair(): Promise<ArmedPair> {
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

  public async fullyStaged(): Promise<boolean> {
    return (await this.call("FullyStaged")) === "true";
  }

  /** The members that approved, in the order of their approvals. */
  public async approvals(): Promise<readonly string[]> {
    return [...(await this.state()).approvals];
  }

  /** What the escrow recorded when it committed, as it holds it. */
  public async commitRecord(): Promise<EscrowCommitRecord | null> {
    const output = await this.call("GetCommitRecord");
    return output === "" ? null : (JSON.parse(output) as EscrowCommitRecord);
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

  /** The staged transactions, by leaf index. */
  public async stagedEntries(): Promise<readonly EscrowEntry[]> {
    return stagedInDeliveryOrder(await this.state());
  }

  public async isArmed(): Promise<boolean> {
    return (await this.call("IsArmed")) === "true";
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
    method: string,
    params: readonly string[],
    signer?: string,
  ): Promise<void> {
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
