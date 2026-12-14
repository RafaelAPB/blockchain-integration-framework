/*
 * Thin facade over the Besu connector's `invokeContract` / `getBlock`
 * surface, restricted to the operations the Ares ledger adapters need from
 * the AresKVStore / AresEscrow contracts.
 *
 * The shapes mirror InvokeContractV1Request/InvokeContractV1Response and
 * EvmBlock of @hyperledger-cacti/cactus-plugin-ledger-connector-besu (CALL =
 * eth_call, SEND = signed transaction) so that a real implementation is a
 * thin translation layer. On-chain cost accounting comes from the
 * transaction receipts' gasUsed.
 *
 * The facade is asynchronous, like the connector surface it mirrors and
 * like the protocol core's ports it serves underneath (ILedgerReader.
 * extractView, ISourceLedgerAnchor, ITargetLedger): every method returns a
 * promise. Only the edges are asynchronous - the protocol core's pure
 * functions (view acceptance, Merge, endorsement evaluation, the judge, the
 * invariant self-check) stay synchronous and work on plain values.
 */

export type BesuFacadeInvocationType = "CALL" | "SEND";

export interface BesuInvokeRequest {
  readonly contractName: string;
  readonly contractAddress: string;
  readonly invocationType: BesuFacadeInvocationType;
  readonly methodName: string;
  readonly params: readonly string[];
  /** Historical block for a KV getAll call; never substitute latest. */
  readonly atHeight?: number;
  /**
   * The committee member whose key signs a SEND transaction. The escrow
   * takes prepare and approve from a member only; a real implementation holds
   * the member's signing credential where the simulated one holds its
   * identity.
   */
  readonly signer?: string;
}

export interface BesuInvokeResponse {
  readonly success: boolean;
  /** Decoded return value of a CALL, when applicable. */
  readonly callOutput?: string;
  /** Gas used by a SEND transaction (from the receipt on a real node). */
  readonly gasUsed?: number;
  readonly transactionHash?: string;
}

export interface BesuBlockInfo {
  readonly number: number;
  readonly hash: string;
  readonly stateRoot: string;
}

export interface IBesuLedgerFacade {
  readonly ledgerId: string;
  /** Invokes one contract method (CALL = eth_call, SEND = transaction). */
  invokeContract(request: BesuInvokeRequest): Promise<BesuInvokeResponse>;
  /** Block info by number, or the latest block for "latest". */
  getBlock(blockNumber: number | "latest"): Promise<BesuBlockInfo | null>;
  /**
   * State roots committed by the AresKVStore namespaces at a block height:
   * the EVM state root of that block plus the KV namespace root and each
   * instance's own contract-maintained root.
   */
  committedRootsAtHeight(height: number): Promise<readonly string[]>;
}
