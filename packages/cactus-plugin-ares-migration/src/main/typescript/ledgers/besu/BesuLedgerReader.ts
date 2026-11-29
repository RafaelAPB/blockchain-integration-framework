/*
 * BesuLedgerReader: ILedgerReader over the AresKVStore contracts' KV role.
 *
 * extractView pulls every entry of every in-scope deployment via getAll
 * (CALL / eth_call), verifies each deployment's contract-maintained Merkle
 * root, and signs the scope view against the namespace root (see kv-view.ts).
 * The Besu state anchor additionally binds the block state root
 * (getBlock(h).stateRoot) into Invariant 2's commitment set.
 *
 * Only the reads are asynchronous; the view itself is built and signed by
 * the synchronous buildSignedKvView.
 */

import { AresConfig } from "../../ares-cfg";
import { ILedgerReader, SignedView } from "../../ledger-reader";
import { MemberKeyPair } from "../../crypto";
import { KvContractDeployment } from "../adapter-registry";
import {
  KvInstanceSnapshot,
  buildSignedKvView,
  parseKvGetAllOutput,
} from "../kv-view";
import { IBesuLedgerFacade } from "./besu-client";

export interface BesuLedgerReaderOptions {
  readonly readerId: string;
  readonly keyPair: MemberKeyPair;
  readonly facade: IBesuLedgerFacade;
  /** The in-scope AresKVStore deployments of the source Besu ledger. */
  readonly deployments: readonly KvContractDeployment[];
}

export class BesuLedgerReader implements ILedgerReader {
  public readonly readerId: string;
  private readonly keyPair: MemberKeyPair;
  private readonly facade: IBesuLedgerFacade;
  private readonly deployments: readonly KvContractDeployment[];

  constructor(options: BesuLedgerReaderOptions) {
    this.readerId = options.readerId;
    this.keyPair = options.keyPair;
    this.facade = options.facade;
    this.deployments = options.deployments;
  }

  public get sourceLedgerId(): string {
    return this.facade.ledgerId;
  }

  /** Algorithm 2 (extractView) over the AresKVStore namespaces. */
  public async extractView(cfg: AresConfig): Promise<SignedView> {
    const instances: KvInstanceSnapshot[] = [];
    for (const deployment of this.deployments) {
      const response = await this.facade.invokeContract({
        contractName: deployment.contractId,
        contractAddress: deployment.address ?? "",
        invocationType: "CALL",
        methodName: "getAll",
        params: [],
      });
      const parsed = parseKvGetAllOutput(
        typeof response.callOutput === "string" ? response.callOutput : "",
      );
      instances.push({
        instanceName: deployment.name,
        entries: parsed.entries,
        committedRoot: parsed.root,
      });
    }
    return buildSignedKvView({
      cfg,
      readerId: this.readerId,
      keyPair: this.keyPair,
      height: cfg.cutoffHeight,
      instances,
    });
  }
}
