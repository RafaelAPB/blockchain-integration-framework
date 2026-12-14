/*
 * FabricLedgerReader: ILedgerReader over the ares-kv chaincode's KV role.
 *
 * extractView pulls every entry of every in-scope deployment via GetAll
 * (CALL), verifies each deployment's contract-maintained Merkle root, and
 * signs the scope view against the namespace root (see kv-view.ts).
 *
 * Only the reads are asynchronous; the view itself is built and signed by
 * the synchronous buildSignedKvView.
 */

import { AresConfig } from "../../protocol/ares-cfg";
import { waitForCutOff } from "../../views/confirmation-wait";
import { ILedgerReader, SignedView } from "../../views/ledger-reader";
import { MemberKeyPair } from "../../cryptography/crypto";
import { KvContractDeployment } from "../adapter-registry";
import { KvInstanceSnapshot, buildSignedKvView } from "../kv-view";
import { IFabricLedgerFacade, parseFabricGetAllOutput } from "./fabric-client";

export interface FabricLedgerReaderOptions {
  readonly readerId: string;
  readonly keyPair: MemberKeyPair;
  readonly facade: IFabricLedgerFacade;
  /** The in-scope KV deployments of the source Fabric ledger. */
  readonly deployments: readonly KvContractDeployment[];
}

export class FabricLedgerReader implements ILedgerReader {
  public readonly readerId: string;
  private readonly keyPair: MemberKeyPair;
  private readonly facade: IFabricLedgerFacade;
  private readonly deployments: readonly KvContractDeployment[];

  constructor(options: FabricLedgerReaderOptions) {
    this.readerId = options.readerId;
    this.keyPair = options.keyPair;
    this.facade = options.facade;
    this.deployments = options.deployments;
  }

  public get sourceLedgerId(): string {
    return this.facade.ledgerId;
  }

  /** Algorithm 2 (extractView) over the ares-kv namespaces. */
  public async extractView(
    cfg: AresConfig,
    deadline?: number,
  ): Promise<SignedView> {
    await waitForCutOff(cfg, () => this.facade.getLedgerHeight(), deadline);
    const instances: KvInstanceSnapshot[] = [];
    for (const deployment of this.deployments) {
      const response = await this.facade.transact({
        channelName: deployment.channelName ?? "mychannel",
        contractName: deployment.contractId,
        invocationType: "CALL",
        methodName: "GetAll",
        atHeight: cfg.cutoffHeight,
        params: [],
      });
      const parsed = parseFabricGetAllOutput(response.functionOutput);
      instances.push({
        instanceName: deployment.name,
        entries: parsed.entries,
        committedRoot: parsed.root,
      });
    }
    return buildSignedKvView({
      cfg,
      sourceLedgerId: this.sourceLedgerId,
      readerId: this.readerId,
      keyPair: this.keyPair,
      height: cfg.cutoffHeight,
      instances,
    });
  }
}
