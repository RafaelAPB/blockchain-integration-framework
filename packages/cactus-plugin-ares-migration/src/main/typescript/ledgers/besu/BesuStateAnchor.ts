/*
 * BesuStateAnchor: ISourceLedgerAnchor over the Besu ledger facade.
 *
 * I3 requires consolidation to accept a view only if its header
 * state root was committed by the source ledger at the cut-off height. The
 * Besu anchor publishes, for a block height: the block's EVM state root
 * (getBlock(h).stateRoot), the AresKVStore namespace root, and each
 * deployment's own contract-maintained root.
 *
 * The anchor is also the source's decommissioner: once the target has
 * committed, it freezes every in-scope AresKVStore deployment
 * (burn-on-source).
 */

import {
  ISourceLedgerAnchor,
  SourceDecommission,
  SourceNamespaceFreeze,
  sourceDecommissionOf,
} from "../../views/ledger-reader";
import { KvContractDeployment } from "../adapter-registry";
import { SimulatedBesuLedger } from "./simulated-besu-ledger";
import {
  BesuFacadeInvocationType,
  BesuInvokeResponse,
  IBesuLedgerFacade,
} from "./besu-client";

export interface BesuStateAnchorOptions {
  readonly facade: IBesuLedgerFacade;
  /** The in-scope AresKVStore deployments: the namespaces decommissioning freezes. */
  readonly deployments: readonly KvContractDeployment[];
}

/** The write that must be refused once a namespace is frozen. */
const POST_FREEZE_PROBE: readonly string[] = [
  "post-freeze-probe",
  "must-be-refused",
];

export class BesuStateAnchor implements ISourceLedgerAnchor {
  public readonly ledgerId: string;
  private readonly facade: IBesuLedgerFacade;
  private readonly deployments: readonly KvContractDeployment[];

  constructor(options: BesuStateAnchorOptions) {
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
    return this.facade instanceof SimulatedBesuLedger
      ? this.facade.simulatedCore.namespaceRootAt(height)
      : null;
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

  /** Decommissions one namespace unless it already is, and proves the closure. */
  private async freeze(
    deployment: KvContractDeployment,
  ): Promise<SourceNamespaceFreeze> {
    let freezeTxId: string | null = null;
    const statusBefore = await this.invoke(deployment, "CALL", "status");
    if (statusBefore.callOutput !== "MIGRATED") {
      const closed = await this.invoke(deployment, "SEND", "decommission");
      freezeTxId = closed.transactionHash ?? null;
    }
    let furtherWriteRefused = false;
    try {
      await this.invoke(deployment, "SEND", "put", POST_FREEZE_PROBE);
    } catch {
      furtherWriteRefused = true;
    }
    const statusAfter = await this.invoke(deployment, "CALL", "status");
    return {
      namespace: deployment.name,
      frozen: statusAfter.callOutput === "MIGRATED",
      freezeTxId,
      furtherWriteRefused,
    };
  }

  private invoke(
    deployment: KvContractDeployment,
    invocationType: BesuFacadeInvocationType,
    methodName: string,
    params: readonly string[] = [],
  ): Promise<BesuInvokeResponse> {
    return this.facade.invokeContract({
      contractName: deployment.contractId,
      contractAddress: deployment.address ?? "",
      invocationType,
      methodName,
      params,
    });
  }
}
