/*
 * Thin facade over the Fabric connector's `transact` surface, restricted to
 * the operations the Ares ledger adapters need from the `ares-kv` chaincode
 * (KV store + migration escrow roles).
 *
 * The shapes mirror RunTransactionRequest/RunTransactionResponse of
 * @hyperledger-cacti/cactus-plugin-ledger-connector-fabric (string params,
 * string functionOutput, CALL = evaluate / SEND = submit) so that a real
 * implementation is a thin translation layer.
 *
 * The facade is asynchronous, like the connector's own transact surface and
 * like the protocol core's ports it serves underneath (ILedgerReader.
 * extractView, ISourceLedgerAnchor, ITargetLedger): every method returns a
 * promise. Only the edges are asynchronous - the protocol core's pure
 * functions (view acceptance, Merge, endorsement evaluation, the judge, the
 * invariant self-check) stay synchronous and work on plain values.
 */

import {
  ESCROW_GRANULARITIES,
  EscrowState,
} from "../../migration/escrow-rules";
import { parseKvGetAllOutput } from "../kv-view";

/** Invocation types, mirroring FabricContractInvocationType. */
export type FabricFacadeInvocationType = "CALL" | "SEND";

export interface FabricTransactRequest {
  readonly channelName: string;
  readonly contractName: string;
  readonly invocationType: FabricFacadeInvocationType;
  readonly methodName: string;
  readonly params: readonly string[];
  /** Historical block for a KV GetAll query; fail if it cannot be served. */
  readonly atHeight?: number;
  /**
   * The committee member whose identity submits a SEND transaction (the
   * connector's signUserId). The escrow takes Prepare and Approve from a member
   * only.
   */
  readonly signer?: string;
}

export interface FabricTransactResponse {
  readonly functionOutput: string;
  readonly transactionId: string;
}

export interface IFabricLedgerFacade {
  readonly ledgerId: string;
  /** Submits (SEND) or evaluates (CALL) one chaincode transaction. */
  transact(request: FabricTransactRequest): Promise<FabricTransactResponse>;
  /** Current channel block height (queryBlock-derived on a real connector). */
  getLedgerHeight(): Promise<number>;
  /**
   * State roots committed by the ares-kv chaincode namespaces at a past
   * block height: the namespace root plus each instance's own root.
   *
   * TODO-MVP: a real connector cannot cheaply serve historical chaincode
   * roots; the real implementation returns roots only for the current
   * height and requires the cut-off height to be the anchor of a Fabric
   * block whose validating reads are checked via qscc (design follow-up).
   */
  committedRootsAtHeight(height: number): Promise<readonly string[]>;
}

/** Parses a GetAll functionOutput (wire shape shared by both ledgers). */
export const parseFabricGetAllOutput = parseKvGetAllOutput;

/**
 * Parses an EscrowStateJson functionOutput: the state of the escrow as the
 * chaincode's copy of escrow-rules.ts holds it. Fails closed on a malformed
 * state.
 */
export function parseFabricEscrowState(output: string): EscrowState {
  const parsed = JSON.parse(output) as unknown;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    typeof (parsed as EscrowState).phase !== "string" ||
    typeof (parsed as EscrowState).cStar !== "string" ||
    typeof (parsed as EscrowState).dStar !== "string" ||
    typeof (parsed as EscrowState).leafCount !== "number" ||
    !Array.isArray((parsed as EscrowState).members) ||
    !Array.isArray((parsed as EscrowState).approvals) ||
    typeof (parsed as EscrowState).staged !== "object" ||
    (parsed as EscrowState).staged === null ||
    typeof (parsed as EscrowState).preparers !== "object" ||
    (parsed as EscrowState).preparers === null ||
    typeof (parsed as EscrowState).keyLeaf !== "object" ||
    (parsed as EscrowState).keyLeaf === null ||
    !(ESCROW_GRANULARITIES as readonly string[]).includes(
      (parsed as EscrowState).migrationGranularity,
    )
  ) {
    throw new Error(
      `parseFabricEscrowState: malformed escrow state: ${output.slice(0, 120)}`,
    );
  }
  // A state that holds no bit per leaf and no claim yet carries neither map.
  const state = parsed as EscrowState;
  return {
    ...state,
    stagedLeaves: state.stagedLeaves ?? {},
    claimed: state.claimed ?? {},
  };
}
