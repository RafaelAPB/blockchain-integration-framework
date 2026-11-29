/*
 * Simulated Besu ledger: an IBesuLedgerFacade whose AresKVStore/AresEscrow
 * contract state lives in-process (SimulatedKvLedgerCore). Method names and
 * routing mirror the Solidity contracts (src/main/typescript/contracts/):
 * one AresKVStore deployment per namespace (routed by contract address),
 * plus one AresEscrow deployment.
 *
 * The escrow deployment is given at construction: its committee and quorum,
 * the constructor arguments of the contract. Its four entry points take the
 * contract's arguments (numbers as decimal strings, the proof as a JSON
 * array); arm and approve name the member that calls. The facade holds no
 * escrow logic of its own: it hands every escrow call, transaction or view,
 * to the protocol core's escrow (the rules of escrow-rules.ts through
 * InMemoryTargetLedger), so a refusal arrives as an EscrowDisciplineError
 * that carries the name of the violation the contract reverts with.
 * finalGetAll and stagedGetAll are facade conveniences over the contract's
 * finalCount, finalKeyAt, finalGet and stagedEntry.
 *
 * Gas model (documented approximation, EIP-2029-flavoured):
 *   21_000 base per transaction
 *   + 16 per non-zero calldata byte
 *   + 20_000 per storage slot written (stage: the entry's slots, written
 *     once, at staging; commit: a fixed three slots, whatever the plan)
 * CALL (eth_call) costs no gas. TODO-MVP: replace with real receipts'
 * gasUsed once the contracts are compiled and deployed.
 *
 * TODO-MVP: simulation only, including the block stateRoot: the simulated
 * chain reports the KV namespace root as the block state root instead of a
 * full EVM state trie root. Image pin chosen for the eval CI:
 * ghcr.io/hyperledger/cacti/besu-all-in-one:v3.0.1.
 */

import {
  KvNamespaceStatus,
  SimulatedKvLedgerCore,
  SimulatedTxRecord,
} from "../simulated/simulated-kv-core";
import { ArmTuple, isStaged, stagedGet } from "../../escrow-rules";
import { keccak256Hashing } from "../../hashing";
import { planLeafHash } from "../../plan-digest";
import { EscrowDeployment, EscrowDisciplineError } from "../../target-ledger";
import {
  BesuBlockInfo,
  BesuInvokeRequest,
  BesuInvokeResponse,
  IBesuLedgerFacade,
} from "./besu-client";

/** One simulated AresKVStore deployment. */
export interface SimulatedBesuKvDeployment {
  /** Contract address used to route invokeContract() calls. */
  readonly address: string;
  /** Namespace name the deployment's entries are namespaced under. */
  readonly namespaceName: string;
}

export interface SimulatedBesuLedgerOptions {
  readonly ledgerId: string;
  readonly kvDeployments: readonly SimulatedBesuKvDeployment[];
  readonly escrowAddress: string;
  /**
   * The escrow deployed at escrowAddress: its committee and its quorum.
   * Without it the ledger holds no escrow, and every escrow call is refused.
   */
  readonly escrow?: EscrowDeployment;
}

/** Gas model constants (see file header). */
const GAS_BASE_TX = 21_000;
const GAS_CALLDATA_NON_ZERO_BYTE = 16;
const GAS_STORAGE_WRITE = 20_000;

function estimateGas(
  request: BesuInvokeRequest,
  tx: SimulatedTxRecord,
): number {
  const calldataBytes = request.params.join("").length;
  return (
    GAS_BASE_TX +
    calldataBytes * GAS_CALLDATA_NON_ZERO_BYTE +
    tx.storageWrites * GAS_STORAGE_WRITE
  );
}

/** A non-negative integer given as a decimal string (the wire form of a number). */
function parseCount(text: string, field: string): number {
  if (!/^\d+$/.test(text)) {
    throw new Error(`invalid-entry: ${field} is not a non-negative integer`);
  }
  return Number(text);
}

/** A JSON array of strings (the wire form of a proof, or of a list of members). */
function parseStringArray(json: string, field: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(`invalid-entry: ${field} is not JSON (${String(error)})`);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some((item: unknown) => typeof item !== "string")
  ) {
    throw new Error(`invalid-entry: ${field} is not a JSON string array`);
  }
  return parsed as readonly string[];
}

export class SimulatedBesuLedger implements IBesuLedgerFacade {
  public readonly ledgerId: string;
  private readonly core: SimulatedKvLedgerCore;
  private readonly kvByAddress = new Map<string, string>();
  private readonly escrowAddress: string;
  /** Gas per executed SEND transaction, newest last. */
  private readonly gasByTxId = new Map<string, number>();

  constructor(options: SimulatedBesuLedgerOptions) {
    this.ledgerId = options.ledgerId;
    this.core = new SimulatedKvLedgerCore({
      ledgerId: options.ledgerId,
      kvInstanceNames: options.kvDeployments.map((d) => d.namespaceName),
      escrow: options.escrow,
    });
    for (const deployment of options.kvDeployments) {
      if (this.kvByAddress.has(deployment.address)) {
        throw new Error(
          `SimulatedBesuLedger(${options.ledgerId}): duplicate contract address ${deployment.address}`,
        );
      }
      this.kvByAddress.set(deployment.address, deployment.namespaceName);
    }
    this.escrowAddress = options.escrowAddress;
  }

  /** The underlying simulated ledger core (metrics / seeding access). */
  public get simulatedCore(): SimulatedKvLedgerCore {
    return this.core;
  }

  /** Total gas used by all SEND transactions so far. */
  public get totalGasUsed(): number {
    let total = 0;
    for (const gas of this.gasByTxId.values()) {
      total += gas;
    }
    return total;
  }

  /** Gas used grouped by contract method (cost breakdown input). */
  public gasByMethod(): Readonly<Record<string, number>> {
    const byMethod: Record<string, number> = {};
    for (const tx of this.core.transactions()) {
      const gas = this.gasByTxId.get(tx.txId) ?? 0;
      byMethod[tx.method] = (byMethod[tx.method] ?? 0) + gas;
    }
    return byMethod;
  }

  public async getBlock(
    blockNumber: number | "latest",
  ): Promise<BesuBlockInfo | null> {
    const height =
      blockNumber === "latest" ? this.core.currentHeight : blockNumber;
    if (height < 0 || height > this.core.currentHeight) {
      return null;
    }
    return {
      number: height,
      hash: `0x${this.core.namespaceRootAt(height)}`,
      // TODO-MVP: the simulated chain reports the KV namespace root as the
      // block state root instead of a full EVM state trie root.
      stateRoot: `0x${this.core.namespaceRootAt(height)}`,
    };
  }

  public async committedRootsAtHeight(
    height: number,
  ): Promise<readonly string[]> {
    if (height < 0 || height > this.core.currentHeight) {
      return [];
    }
    const block = await this.getBlock(height);
    if (block === null) {
      return [];
    }
    return [block.stateRoot, ...this.core.committedRootsAt(height)];
  }

  public async invokeContract(
    request: BesuInvokeRequest,
  ): Promise<BesuInvokeResponse> {
    const { contractAddress, invocationType, methodName, params } = request;
    if (contractAddress === this.escrowAddress) {
      return this.invokeEscrow(request, invocationType, methodName, params);
    }
    const namespace = this.kvByAddress.get(contractAddress);
    if (namespace === undefined) {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): no contract at ${contractAddress}`,
      );
    }
    return this.invokeKv(
      request,
      namespace,
      invocationType,
      methodName,
      params,
    );
  }

  private async invokeKv(
    request: BesuInvokeRequest,
    namespace: string,
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<BesuInvokeResponse> {
    const height = this.core.currentHeight;
    switch (methodName) {
      case "put":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        return this.send(
          request,
          await this.core.putBatch(namespace, { [params[0]]: params[1] }),
        );
      case "get":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 1, methodName);
        return this.call(
          this.core.instanceEntriesAt(namespace, height).get(params[0]) ?? "",
        );
      case "getAll":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(
          JSON.stringify({
            entries: Object.fromEntries(
              this.core.instanceEntriesAt(namespace, height),
            ),
            root: this.core.instanceRootAt(namespace, height),
          }),
        );
      case "root":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(this.core.instanceRootAt(namespace, height));
      case "freeze":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.send(request, await this.core.freeze(namespace));
      case "status":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(this.core.status(namespace));
      default:
        throw new Error(
          `SimulatedBesuLedger(${this.ledgerId}): unknown AresKVStore method ${methodName}`,
        );
    }
  }

  /** The escrow's entry points and views, with the contract's names and arguments. */
  private async invokeEscrow(
    request: BesuInvokeRequest,
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<BesuInvokeResponse> {
    switch (methodName) {
      case "arm":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 4, methodName);
        return this.send(
          request,
          await this.core.escrowArm(
            this.caller(request, methodName),
            params[0],
            params[1],
            parseCount(params[2], "leafCount"),
            parseCount(params[3], "depth"),
          ),
        );
      case "stage": {
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 7, methodName);
        const layer = parseCount(params[3], "layer");
        const key = params[4];
        const value = params[5];
        return this.send(
          request,
          await this.core.escrowStage(params[0], params[1], {
            layer,
            key,
            value,
            index: parseCount(params[2], "leafIndex"),
            leaf: planLeafHash(keccak256Hashing, { layer, key, value }),
            proof: parseStringArray(params[6], "proof"),
          }),
        );
      }
      case "approve":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        return this.send(
          request,
          await this.core.escrowApprove(
            this.caller(request, methodName),
            params[0],
            params[1],
          ),
        );
      case "commit":
        // The commit takes no argument: the escrow verifies nothing it
        // could not read itself.
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.send(request, await this.core.escrowCommit());
      default:
        return this.invokeEscrowView(invocationType, methodName, params);
    }
  }

  /** The arguments of a tuple view: c*, d*, leafCount and depth. */
  private tupleOf(params: readonly string[]): ArmTuple {
    return {
      cStar: params[0] ?? "",
      dStar: params[1] ?? "",
      leafCount: parseCount(params[2] ?? "", "leafCount"),
      depth: parseCount(params[3] ?? "", "depth"),
    };
  }

  /** The escrow's views; every one is read off the protocol core's escrow. */
  private async invokeEscrowView(
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<BesuInvokeResponse> {
    const escrow = this.core.deployedEscrow();
    this.expectCall(invocationType, methodName);
    const state = escrow.escrowState();
    switch (methodName) {
      case "phase":
        this.expectArity(params, 0, methodName);
        return this.call(state.phase);
      case "armedTuple": {
        this.expectArity(params, 0, methodName);
        const armed = await escrow.armedPair();
        return this.call(
          JSON.stringify({
            cStar: armed.cStar,
            dStar: armed.dStar,
            leafCount: await escrow.leafCount(),
            depth: await escrow.depth(),
          }),
        );
      }
      case "arms": {
        this.expectArity(params, 4, methodName);
        const tuple = this.tupleOf(params);
        return this.call(
          JSON.stringify(
            await escrow.arms(
              tuple.cStar,
              tuple.dStar,
              tuple.leafCount,
              tuple.depth,
            ),
          ),
        );
      }
      case "approvalQuorum":
        this.expectArity(params, 0, methodName);
        return this.call(String(state.quorum));
      case "committee":
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(state.members));
      case "isArmed":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.isArmed()));
      case "isCommitted":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.isCommitted()));
      case "isStaged":
        this.expectArity(params, 1, methodName);
        return this.call(
          String(isStaged(state, parseCount(params[0] ?? "", "leafIndex"))),
        );
      case "stagedCount":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.stagedCount()));
      case "fullyStaged":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.fullyStaged()));
      case "approvalCount":
        this.expectArity(params, 0, methodName);
        return this.call(String(state.approvals.length));
      case "approvers":
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(await escrow.approvals()));
      case "stagedEntry": {
        this.expectArity(params, 1, methodName);
        const entry = state.staged[parseCount(params[0] ?? "", "leafIndex")];
        return this.call(entry === undefined ? "" : JSON.stringify(entry));
      }
      case "stagedGet":
        this.expectArity(params, 1, methodName);
        return this.call(
          stagedGet(keccak256Hashing, state, params[0] ?? "") ?? "",
        );
      case "commitRecord": {
        this.expectArity(params, 0, methodName);
        const record = await escrow.commitRecord();
        return this.call(record === null ? "" : JSON.stringify(record));
      }
      case "activationCount":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.activationCount()));
      case "finalCount":
        this.expectArity(params, 0, methodName);
        return this.call(
          String(state.phase === "COMMITTED" ? state.leafCount : 0),
        );
      case "finalKeyAt": {
        this.expectArity(params, 1, methodName);
        const entry = state.staged[parseCount(params[0] ?? "", "leafIndex")];
        if (state.phase !== "COMMITTED" || entry === undefined) {
          throw new Error("escrow: no final entry at that index");
        }
        return this.call(entry.key);
      }
      case "finalGet":
        this.expectArity(params, 1, methodName);
        return this.call(
          state.phase === "COMMITTED"
            ? stagedGet(keccak256Hashing, state, params[0] ?? "") ?? ""
            : "",
        );
      // Facade conveniences: the final state and the staged entries at once.
      case "finalGetAll": {
        this.expectArity(params, 0, methodName);
        const final = await escrow.finalState();
        return this.call(
          final === null ? "" : JSON.stringify(Object.fromEntries(final)),
        );
      }
      case "stagedGetAll":
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(await escrow.stagedEntries()));
      default:
        throw new Error(
          `SimulatedBesuLedger(${this.ledgerId}): unknown AresEscrow method ${methodName}`,
        );
    }
  }

  /**
   * The member that calls an entry point the contract reserves to members
   * (msg.sender on a real node): a caller that is not a member of the
   * escrow's committee is refused before the escrow sees the call.
   */
  private caller(request: BesuInvokeRequest, methodName: string): string {
    const signer = request.signer;
    const members = this.core.deployedEscrow().escrowState().members;
    if (signer === undefined || !members.includes(signer)) {
      throw new EscrowDisciplineError(
        "not-a-member",
        `SimulatedBesuLedger(${this.ledgerId}): ${methodName} is called by ${
          signer ?? "<no signer>"
        }, who is not a member of the escrow's committee`,
      );
    }
    return signer;
  }

  private send(
    request: BesuInvokeRequest,
    tx: SimulatedTxRecord,
  ): BesuInvokeResponse {
    const gasUsed = estimateGas(request, tx);
    this.gasByTxId.set(tx.txId, gasUsed);
    return {
      success: true,
      gasUsed,
      transactionHash: tx.txId,
    };
  }

  private call(output: string): BesuInvokeResponse {
    return { success: true, callOutput: output };
  }

  private expectSend(
    invocationType: string,
    method: string,
  ): asserts invocationType is "SEND" {
    if (invocationType !== "SEND") {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): ${method} must be invoked with SEND`,
      );
    }
  }

  private expectCall(
    invocationType: string,
    method: string,
  ): asserts invocationType is "CALL" {
    if (invocationType !== "CALL") {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): ${method} must be invoked with CALL`,
      );
    }
  }

  private expectArity(
    params: readonly string[],
    arity: number,
    method: string,
  ): void {
    if (params.length !== arity) {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): ${method} expects ${arity} params, got ${params.length}`,
      );
    }
  }

  /** Burn-on-source status helper for post-condition checks. */
  public kvStatus(namespaceName: string): KvNamespaceStatus {
    return this.core.status(namespaceName);
  }
}
