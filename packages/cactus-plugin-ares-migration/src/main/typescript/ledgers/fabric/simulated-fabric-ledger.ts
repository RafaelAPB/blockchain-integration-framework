/*
 * Simulated Fabric ledger: an IFabricLedgerFacade whose ares-kv chaincode
 * state lives in-process (SimulatedKvLedgerCore). Method names, params, and
 * JSON wire formats match the real ares-kv chaincode
 * (src/main/typescript/chaincode/ares-kv/) one-to-one, and routing happens
 * by contractName exactly like a real network (one chaincode deployment per
 * KV namespace, plus one escrow deployment), so adapters cannot tell the
 * simulation from the real connector surface.
 *
 * The escrow role takes the chaincode's entry points: Prepare, Stage,
 * StageBatch, Claim, Approve and Commit, with numbers as decimal strings
 * and arrays as JSON; Prepare and Approve are submitted by the member that
 * calls (the chaincode reads the client identity, the request carries the
 * signer), Commit takes no argument, and Claim is the user's, after the
 * commit. The committee, the quorum and the migration granularity that
 * InitEscrow fixes at deployment are the `escrow` option of the
 * constructor. The facade holds no escrow logic of its own: every escrow
 * call is handed to the protocol core's escrow (the rules of
 * escrow-rules.ts through InMemoryTargetLedger, the same rules the
 * chaincode's verbatim copy applies), so a refusal arrives as an
 * EscrowDisciplineError that carries the violation the chaincode throws.
 *
 * Transaction accounting mirrors Fabric semantics: SEND invocations are
 * transactions (counted, bytes accumulated); CALL invocations are queries
 * with no on-chain cost.
 *
 * TODO-MVP: simulation only. The real implementation wraps
 * PluginLedgerConnectorFabric.transact (asynchronous, like this facade) and
 * the ares-kv chaincode deployed from the fabric-cc-tools compiler
 * container. Docker image pin chosen for the eval CI:
 * ghcr.io/hyperledger/cacti/cactus-fabric2-all-in-one:v3.0.1-fixed (the
 * satp-hermes pin).
 */

import {
  KvNamespaceStatus,
  SimulatedKvLedgerCore,
} from "../simulated/simulated-kv-core";
import {
  finalHas,
  finalVerify,
  isStaged,
  stagedGet,
} from "../../migration/escrow-rules";
import { keccak256Hashing } from "../../cryptography/hashing";
import {
  EscrowDeployment,
  EscrowDisciplineError,
} from "../../migration/target-ledger";
import {
  FabricTransactRequest,
  FabricTransactResponse,
  IFabricLedgerFacade,
} from "./fabric-client";

/** One simulated ares-kv chaincode deployment (KV namespace role). */
export interface SimulatedKvDeployment {
  /** Chaincode name used to route transact() calls. */
  readonly contractId: string;
  /** Namespace name the deployment's entries are namespaced under. */
  readonly namespaceName: string;
}

export interface SimulatedFabricLedgerOptions {
  readonly ledgerId: string;
  readonly kvDeployments: readonly SimulatedKvDeployment[];
  /** Chaincode name of the migration escrow deployment. */
  readonly escrowContractId: string;
  readonly escrowChannelName?: string;
  /**
   * The escrow's deployment step (InitEscrow): its committee and its
   * quorum. Without it the ledger holds no escrow, and every escrow call is
   * refused.
   */
  readonly escrow?: EscrowDeployment;
}

/** A non-negative integer given as a decimal string (the wire form of a number). */
function parseCount(text: string, field: string): number {
  if (!/^\d+$/.test(text)) {
    throw new Error(`invalid-entry: ${field} is not a non-negative integer`);
  }
  return Number(text);
}

/** A JSON array of strings (the wire form of a proof). */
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

export class SimulatedFabricLedger implements IFabricLedgerFacade {
  public readonly ledgerId: string;
  private readonly core: SimulatedKvLedgerCore;
  private readonly kvByContractId = new Map<string, string>();
  private readonly escrowContractId: string;

  constructor(options: SimulatedFabricLedgerOptions) {
    this.ledgerId = options.ledgerId;
    this.core = new SimulatedKvLedgerCore({
      ledgerId: options.ledgerId,
      kvInstanceNames: options.kvDeployments.map((d) => d.namespaceName),
      escrow: options.escrow && {
        ...options.escrow,
        migratorAddress: `${options.escrowChannelName ?? "mychannel"}/${options.escrowContractId}`,
      },
    });
    for (const deployment of options.kvDeployments) {
      if (this.kvByContractId.has(deployment.contractId)) {
        throw new Error(
          `SimulatedFabricLedger(${options.ledgerId}): duplicate chaincode id ${deployment.contractId}`,
        );
      }
      this.kvByContractId.set(deployment.contractId, deployment.namespaceName);
    }
    this.escrowContractId = options.escrowContractId;
  }

  /** The underlying simulated ledger core (metrics / seeding access). */
  public get simulatedCore(): SimulatedKvLedgerCore {
    return this.core;
  }

  public async getLedgerHeight(): Promise<number> {
    return this.core.currentHeight;
  }

  public async committedRootsAtHeight(
    height: number,
  ): Promise<readonly string[]> {
    if (height < 0 || height > this.core.currentHeight) {
      return [];
    }
    return this.core.committedRootsAt(height);
  }

  public async transact(
    request: FabricTransactRequest,
  ): Promise<FabricTransactResponse> {
    const { contractName, invocationType, methodName, params } = request;
    if (contractName === this.escrowContractId) {
      return this.transactEscrow(request, invocationType, methodName, params);
    }
    const namespace = this.kvByContractId.get(contractName);
    if (namespace === undefined) {
      throw new Error(
        `SimulatedFabricLedger(${this.ledgerId}): no ares-kv chaincode ${contractName}`,
      );
    }
    return this.transactKv(
      namespace,
      invocationType,
      methodName,
      params,
      request.atHeight,
    );
  }

  private async transactKv(
    namespace: string,
    invocationType: string,
    methodName: string,
    params: readonly string[],
    height = this.core.currentHeight,
  ): Promise<FabricTransactResponse> {
    switch (methodName) {
      case "Put":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        return this.okSend(
          "true",
          await this.core.putBatch(namespace, { [params[0]]: params[1] }),
        );
      case "Get":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 1, methodName);
        return this.okQuery(
          this.core.instanceEntriesAt(namespace, height).get(params[0]) ?? "",
        );
      case "GetAll":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.okQuery(
          JSON.stringify({
            entries: Object.fromEntries(
              this.core.instanceEntriesAt(namespace, height),
            ),
            root: this.core.instanceRootAt(namespace, height),
          }),
        );
      case "GetRoot":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.okQuery(this.core.instanceRootAt(namespace, height));
      case "Freeze":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.okSend("true", await this.core.freeze(namespace));
      case "Status":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.okQuery(this.core.status(namespace));
      default:
        throw new Error(
          `SimulatedFabricLedger(${this.ledgerId}): unknown ares-kv KV method ${methodName}`,
        );
    }
  }

  /** The escrow role's entry points and views, with the chaincode's names and params. */
  private async transactEscrow(
    request: FabricTransactRequest,
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<FabricTransactResponse> {
    switch (methodName) {
      case "Prepare": {
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 4, methodName);
        return this.okSend(
          "true",
          await this.core.escrowPrepare(
            this.caller(request, methodName),
            params[0],
            params[1],
            parseCount(params[2], "leafCount"),
            parseCount(params[3], "depth"),
          ),
        );
      }
      case "StoreBatch": {
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 7, methodName);
        return this.okSend(
          "true",
          await this.core.escrowStoreBatch(params[0], params[1], {
            firstIndex: parseCount(params[2], "firstIndex"),
            blockSize: parseCount(params[3], "blockSize"),
            blockRoot: params[4],
            entries: parseStringArray(params[5], "entries"),
            proof: parseStringArray(params[6], "proof"),
          }),
        );
      }
      case "Claim": {
        // The claim takes what Stage does: one transaction with the proof
        // of its leaf. It is the users' call, after the commit.
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 7, methodName);
        const layer = parseCount(params[3], "layer");
        const key = params[4];
        const value = params[5];
        return this.okSend(
          "true",
          await this.core.escrowClaim(params[0], params[1], {
            layer,
            key,
            value,
            index: parseCount(params[2], "leafIndex"),
            proof: parseStringArray(params[6], "proof"),
          }),
        );
      }
      case "Approve":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        return this.okSend(
          "true",
          await this.core.escrowApprove(
            this.caller(request, methodName),
            params[0],
            params[1],
          ),
        );
      case "Commit":
        // The commit takes no argument: the chaincode verifies nothing it
        // could not read itself.
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.okSend("true", await this.core.escrowCommit());
      default:
        return this.transactEscrowView(invocationType, methodName, params);
    }
  }

  /** The arguments of a tuple view: c*, d*, leafCount and depth. */
  private tupleOf(params: readonly string[]): {
    readonly cStar: string;
    readonly dStar: string;
    readonly leafCount: number;
    readonly depth: number;
  } {
    return {
      cStar: params[0] ?? "",
      dStar: params[1] ?? "",
      leafCount: parseCount(params[2] ?? "", "leafCount"),
      depth: parseCount(params[3] ?? "", "depth"),
    };
  }

  /**
   * The escrow role's views; every one is read off the protocol core's
   * escrow, with the chaincode's names, arguments and outputs.
   */
  private async transactEscrowView(
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<FabricTransactResponse> {
    const escrow = this.core.deployedEscrow();
    const state = escrow.escrowState();
    this.expectCall(invocationType, methodName);
    switch (methodName) {
      case "ActivationCount":
        this.expectArity(params, 0, methodName);
        return this.okQuery(String(await escrow.activationCount()));
      case "FinalGetAll": {
        this.expectArity(params, 0, methodName);
        const final = await escrow.finalState();
        return this.okQuery(
          final === null ? "" : JSON.stringify(Object.fromEntries(final)),
        );
      }
      case "FinalGet":
        this.expectArity(params, 1, methodName);
        return this.okQuery(
          state.phase === "COMMITTED"
            ? stagedGet(keccak256Hashing, state, params[0] ?? "") ?? ""
            : "",
        );
      case "FinalHas":
        this.expectArity(params, 1, methodName);
        return this.okQuery(
          String(finalHas(keccak256Hashing, state, params[0] ?? "")),
        );
      case "FinalVerify":
        this.expectArity(params, 3, methodName);
        return this.okQuery(
          String(
            finalVerify(
              keccak256Hashing,
              state,
              params[0] ?? "",
              parseCount(params[1] ?? "0", "layer"),
              params[2] ?? "",
            ),
          ),
        );
      // The final entries are what the escrow holds once committed: every
      // entry of the plan at packed and digest, the claimed ones at packed
      // digest. The enumeration is read once a height, whatever the number
      // of positions asked for.
      case "FinalCount":
        this.expectArity(params, 0, methodName);
        return this.okQuery(
          String(
            state.phase === "COMMITTED"
              ? this.core.escrowEntriesInDeliveryOrder().length
              : 0,
          ),
        );
      case "FinalKeyAt": {
        this.expectArity(params, 1, methodName);
        const position = parseCount(params[0] ?? "", "position");
        const entries = this.core.escrowEntriesInDeliveryOrder();
        if (state.phase !== "COMMITTED" || position >= entries.length) {
          throw new Error("invalid-entry: no final entry at that position");
        }
        return this.okQuery(entries[position]?.key ?? "");
      }
      case "IsPrepared":
        this.expectArity(params, 0, methodName);
        return this.okQuery(String(await escrow.isPrepared()));
      case "IsCommitted":
        this.expectArity(params, 0, methodName);
        return this.okQuery(String(await escrow.isCommitted()));
      case "IsStaged":
        this.expectArity(params, 1, methodName);
        return this.okQuery(
          String(isStaged(state, parseCount(params[0] ?? "", "leafIndex"))),
        );
      case "Granularity":
        this.expectArity(params, 0, methodName);
        return this.okQuery(state.migrationGranularity);
      case "GlobalTimeout":
        this.expectArity(params, 0, methodName);
        return this.okQuery(String(state.globalTimeoutHeight));
      case "ClaimedCount":
        this.expectArity(params, 0, methodName);
        return this.okQuery(String(Object.keys(state.claimed).length));
      case "IsClaimed":
        this.expectArity(params, 1, methodName);
        return this.okQuery(
          String(
            state.claimed[parseCount(params[0] ?? "", "leafIndex")] !==
              undefined,
          ),
        );
      case "StagedCount":
        this.expectArity(params, 0, methodName);
        return this.okQuery(String(await escrow.stagedCount()));
      case "FullyStaged":
        this.expectArity(params, 0, methodName);
        return this.okQuery(String(await escrow.fullyStaged()));
      case "ApprovalCount":
        this.expectArity(params, 0, methodName);
        return this.okQuery(String(state.approvals.length));
      case "GetCommitRecord": {
        this.expectArity(params, 0, methodName);
        const record = await escrow.commitRecord();
        return this.okQuery(record === null ? "" : JSON.stringify(record));
      }
      case "StagedGet":
        this.expectArity(params, 1, methodName);
        return this.okQuery(
          stagedGet(keccak256Hashing, state, params[0] ?? "") ?? "",
        );
      case "StagedEntry": {
        this.expectArity(params, 1, methodName);
        const entry = state.staged[parseCount(params[0] ?? "", "leafIndex")];
        return this.okQuery(entry === undefined ? "" : JSON.stringify(entry));
      }
      case "Preparers": {
        this.expectArity(params, 4, methodName);
        const tuple = this.tupleOf(params);
        return this.okQuery(
          JSON.stringify(
            await escrow.preparers(
              tuple.cStar,
              tuple.dStar,
              tuple.leafCount,
              tuple.depth,
            ),
          ),
        );
      }
      case "EscrowStateJson":
        this.expectArity(params, 0, methodName);
        return this.okQuery(JSON.stringify(state));
      default:
        throw new Error(
          `SimulatedFabricLedger(${this.ledgerId}): unknown ares-kv escrow method ${methodName}`,
        );
    }
  }

  /**
   * The member that submits a transaction the chaincode reserves to members
   * (the client identity on a real network): a submitter that is not a
   * member of the escrow's committee is refused before the escrow sees the
   * call, as the chaincode's Prepare refuses it.
   */
  private caller(request: FabricTransactRequest, methodName: string): string {
    const signer = request.signer;
    const members = this.core.deployedEscrow().escrowState().members;
    if (signer === undefined || !members.includes(signer)) {
      throw new EscrowDisciplineError(
        "not-a-member",
        `SimulatedFabricLedger(${this.ledgerId}): ${methodName} is submitted by ${
          signer ?? "<no signer>"
        }, who is not a member of the escrow's committee`,
      );
    }
    return signer;
  }

  /** Response of a submitting (SEND) transaction, carrying the real tx id. */
  private okSend(
    output: string,
    tx: { readonly txId: string; readonly changed?: boolean },
  ): FabricTransactResponse {
    if (this.core.migrationGranularity !== null) {
      this.core.deployedEscrow().setTargetHeight(this.core.currentHeight);
    }
    return {
      functionOutput: tx.changed === undefined ? output : String(tx.changed),
      transactionId: tx.txId,
    };
  }

  /** Response of a read-only query: no on-chain transaction, no tx id. */
  private okQuery(output: string): FabricTransactResponse {
    return { functionOutput: output, transactionId: "" };
  }

  private expectSend(
    invocationType: string,
    method: string,
  ): asserts invocationType is "SEND" {
    if (invocationType !== "SEND") {
      throw new Error(
        `SimulatedFabricLedger(${this.ledgerId}): ${method} must be invoked with SEND`,
      );
    }
  }

  private expectCall(
    invocationType: string,
    method: string,
  ): asserts invocationType is "CALL" {
    if (invocationType !== "CALL") {
      throw new Error(
        `SimulatedFabricLedger(${this.ledgerId}): ${method} must be invoked with CALL`,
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
        `SimulatedFabricLedger(${this.ledgerId}): ${method} expects ${arity} params, got ${params.length}`,
      );
    }
  }

  /** Burn-on-source status helper for post-condition checks. */
  public kvStatus(namespaceName: string): KvNamespaceStatus {
    return this.core.status(namespaceName);
  }
}
