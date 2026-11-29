/*
 * BesuEscrowTarget: ITargetLedger over the AresEscrow contract (arm, stage,
 * approve and commit SEND transactions with the contract's arguments; the
 * escrow's views as CALLs). The discipline is the contract's own, the same
 * rules the protocol core applies: a revert reaches the core as an
 * EscrowDisciplineError, so its fail-closed migration path stays exact.
 * Every method awaits the facade it fronts, asynchronous like the port it
 * implements.
 *
 * Arm and approve are submitted in the name of the member that arms or
 * approves (the request carries its id as the signer); the commit takes no
 * argument, since the contract verifies nothing it cannot read itself.
 */

import { ArmedPair, ITargetLedger } from "../../target-ledger";
import { EscrowCommitRecord, EscrowEntry } from "../../escrow-rules";
import { StagedPlanTransaction } from "../../plan-digest";
import { KvContractDeployment } from "../adapter-registry";
import { IBesuLedgerFacade } from "./besu-client";

export interface BesuEscrowTargetOptions {
  readonly facade: IBesuLedgerFacade;
  readonly deployment: KvContractDeployment;
}

/** The tuple the contract's `armedTuple()` view reports. */
interface ArmedTuple {
  readonly cStar: string;
  readonly dStar: string;
  readonly leafCount: number;
  readonly depth: number;
}

export class BesuEscrowTarget implements ITargetLedger {
  public readonly ledgerId: string;
  private readonly facade: IBesuLedgerFacade;
  private readonly deployment: KvContractDeployment;
  private lastCommitTxHash: string | null = null;

  constructor(options: BesuEscrowTargetOptions) {
    this.facade = options.facade;
    this.deployment = options.deployment;
    this.ledgerId = options.facade.ledgerId;
  }

  /** arm(c*, d*, leafCount, depth), in the name of the member that arms. */
  public async arm(
    memberId: string,
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<void> {
    await this.send(
      "arm",
      [cStar, dStar, String(leafCount), String(depth)],
      memberId,
    );
  }

  /** stage(c*, d*, leafIndex, layer, key, value, proof), by anyone. */
  public async stage(
    cStar: string,
    dStar: string,
    transaction: StagedPlanTransaction,
  ): Promise<void> {
    await this.send("stage", [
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
    await this.send("approve", [cStar, dStar], memberId);
  }

  /**
   * commit(), by anyone. The record is the core's: it stays off the chain,
   * the contract verifies nothing of it.
   */
  public async commit(): Promise<void> {
    await this.send("commit", []);
  }

  /** The members that armed the tuple, in order. */
  public async arms(
    cStar: string,
    dStar: string,
    leafCount: number,
    depth: number,
  ): Promise<readonly string[]> {
    const output = await this.call("arms", [
      cStar,
      dStar,
      String(leafCount),
      String(depth),
    ]);
    return JSON.parse(output) as readonly string[];
  }

  public async armedPair(): Promise<ArmedPair> {
    const tuple = await this.armedTuple();
    return { cStar: tuple.cStar, dStar: tuple.dStar };
  }

  public async leafCount(): Promise<number> {
    return (await this.armedTuple()).leafCount;
  }

  public async depth(): Promise<number> {
    return (await this.armedTuple()).depth;
  }

  public async stagedCount(): Promise<number> {
    return this.readCount(await this.call("stagedCount"), "stagedCount");
  }

  public async isStaged(leafIndex: number): Promise<boolean> {
    return (await this.call("isStaged", [String(leafIndex)])) === "true";
  }

  public async fullyStaged(): Promise<boolean> {
    return (await this.call("fullyStaged")) === "true";
  }

  /** The members that approved, in the order of their approvals. */
  public async approvals(): Promise<readonly string[]> {
    return JSON.parse(await this.call("approvers")) as readonly string[];
  }

  /** What the escrow recorded when it committed, as it holds it. */
  public async commitRecord(): Promise<EscrowCommitRecord | null> {
    const output = await this.call("commitRecord");
    return output === "" ? null : (JSON.parse(output) as EscrowCommitRecord);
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

  /** The staged transactions, by leaf index. */
  public async stagedEntries(): Promise<readonly EscrowEntry[]> {
    const leafCount = await this.leafCount();
    const staged: EscrowEntry[] = [];
    for (let index = 0; index < leafCount; index += 1) {
      if (await this.isStaged(index)) {
        const output = await this.call("stagedEntry", [String(index)]);
        staged.push(JSON.parse(output) as EscrowEntry);
      }
    }
    return staged;
  }

  public async isArmed(): Promise<boolean> {
    return (await this.call("isArmed")) === "true";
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

  private async armedTuple(): Promise<ArmedTuple> {
    return JSON.parse(await this.call("armedTuple")) as ArmedTuple;
  }

  /**
   * Submits a transaction. A refusal of the contract reaches the core as
   * the EscrowDisciplineError the facade raises, carrying the violation the
   * contract reverted with. Any other failure is a failure of the transport
   * or of the connector, not of the discipline: it surfaces as it is.
   */
  private async send(
    method: string,
    params: readonly string[],
    signer?: string,
  ): Promise<void> {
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
