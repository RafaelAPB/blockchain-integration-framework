/*
 * FabricStateAnchor: ISourceLedgerAnchor over the Fabric ledger facade.
 *
 * I3 requires consolidation to accept a view only if its header
 * state root was committed by the source ledger at the cut-off height. On
 * Fabric the ares-kv chaincode namespaces commit their Merkle roots in
 * chaincode state; the anchor publishes the namespace root plus each
 * deployment's own root for the height.
 *
 * The anchor is also the source's decommissioner: once the target has
 * committed, it freezes every in-scope ares-kv deployment (burn-on-source).
 */

import {
  ISourceLedgerAnchor,
  SourceDecommission,
  SourceNamespaceFreeze,
  sourceDecommissionOf,
} from "../../views/ledger-reader";
import { KvContractDeployment } from "../adapter-registry";
import { SimulatedFabricLedger } from "./simulated-fabric-ledger";
import {
  FabricFacadeInvocationType,
  FabricTransactResponse,
  IFabricLedgerFacade,
} from "./fabric-client";

export interface FabricStateAnchorOptions {
  readonly facade: IFabricLedgerFacade;
  /** The in-scope ares-kv deployments: the namespaces decommissioning freezes. */
  readonly deployments: readonly KvContractDeployment[];
}

/** The write that must be refused once a namespace is frozen. */
const POST_FREEZE_PROBE: readonly string[] = [
  "post-freeze-probe",
  "must-be-refused",
];

export class FabricStateAnchor implements ISourceLedgerAnchor {
  public readonly ledgerId: string;
  private readonly facade: IFabricLedgerFacade;
  private readonly deployments: readonly KvContractDeployment[];

  constructor(options: FabricStateAnchorOptions) {
    this.facade = options.facade;
    this.deployments = options.deployments;
    this.ledgerId = options.facade.ledgerId;
  }

  public async committedStateRootsAt(
    height: number,
  ): Promise<readonly string[]> {
    return this.facade.committedRootsAtHeight(height);
  }

  public async canonicalStateRootAt(height: number): Promise<string | null> {
    if (this.facade instanceof SimulatedFabricLedger) {
      return this.facade.simulatedCore.namespaceRootAt(height);
    }
    if (this.facade.canonicalRootAtHeight !== undefined) {
      return this.facade.canonicalRootAtHeight(height);
    }
    return null;
  }

  /**
   * Burn-on-source: freezes every in-scope namespace, in deployment order,
   * and proves each freeze with a further write, which must be refused. A
   * namespace that is already MIGRATED is left alone, so a repeated call is
   * harmless. Rejects when a namespace cannot be frozen.
   */
  public async decommission(): Promise<SourceDecommission> {
    const namespaces: SourceNamespaceFreeze[] = [];
    for (const deployment of this.deployments) {
      namespaces.push(await this.freeze(deployment));
    }
    return sourceDecommissionOf(this.ledgerId, namespaces);
  }

  /** Freezes one namespace unless it already is, and proves the freeze. */
  private async freeze(
    deployment: KvContractDeployment,
  ): Promise<SourceNamespaceFreeze> {
    let freezeTxId: string | null = null;
    const statusBefore = await this.invoke(deployment, "CALL", "Status");
    if (statusBefore.functionOutput !== "MIGRATED") {
      const frozen = await this.invoke(deployment, "SEND", "Freeze");
      freezeTxId = frozen.transactionId;
    }
    let furtherWriteRefused = false;
    try {
      await this.invoke(deployment, "SEND", "Put", POST_FREEZE_PROBE);
    } catch {
      furtherWriteRefused = true;
    }
    const statusAfter = await this.invoke(deployment, "CALL", "Status");
    return {
      namespace: deployment.name,
      frozen: statusAfter.functionOutput === "MIGRATED",
      freezeTxId,
      furtherWriteRefused,
    };
  }

  private invoke(
    deployment: KvContractDeployment,
    invocationType: FabricFacadeInvocationType,
    methodName: string,
    params: readonly string[] = [],
  ): Promise<FabricTransactResponse> {
    return this.facade.transact({
      channelName: deployment.channelName ?? "mychannel",
      contractName: deployment.contractId,
      invocationType,
      methodName,
      params,
    });
  }
}
