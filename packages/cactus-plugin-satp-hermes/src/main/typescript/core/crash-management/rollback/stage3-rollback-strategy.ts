import {
  SATPStage,
  Type,
} from "../../../generated/proto/cacti/satp/v13/session/session_pb";
import {
  BaseRollbackStrategy,
  holdOnUnknown,
  RollbackAction,
  type AssetAction,
  type ILedgerActionLog,
  type IRollbackFacts,
  type RollbackDecision,
} from "./base-rollback-strategy";
import { LedgerActionStatus } from "../ledger-actions";

/**
 * Stage 3 (commitment) did not complete, or the transfer finished.
 *
 * | Role   | Log, settled against the ledger     | Decision                |
 * |--------|-------------------------------------|-------------------------|
 * | client | burn done                           | past point of no return |
 * | client | burn done and the peer rolled back  | hold: re-issue needed   |
 * | client | lock done, burn not done            | unlock                  |
 * | server | commit-final seen or assign done    | past point of no return |
 * | server | mint done, assign not done          | burn the minted asset   |
 * | either | an action that could not be settled | hold                    |
 * | either | nothing done                        | no ledger action        |
 *
 * A gateway that compensates also undoes its wrap afterwards.
 */
export class Stage3RollbackStrategy extends BaseRollbackStrategy {
  protected readonly stage = SATPStage.SATP_STAGE_3;

  protected performable(role: Type): readonly AssetAction[] {
    return role === Type.CLIENT ? ["lock", "burn"] : ["mint", "assign"];
  }

  public decide(
    role: Type,
    log: ILedgerActionLog,
    facts: IRollbackFacts,
  ): RollbackDecision {
    return role === Type.CLIENT
      ? this.decideForSource(log, facts)
      : this.decideForDestination(log, facts);
  }

  private decideForSource(
    log: ILedgerActionLog,
    facts: IRollbackFacts,
  ): RollbackDecision {
    if (log.burn === LedgerActionStatus.DONE) {
      // The destination burned what it minted while the source asset was
      // already burned: the asset now exists on neither ledger. Re-issuing
      // it mints value, so it is left to an operator.
      return facts.peerRolledBack
        ? {
            kind: "hold",
            reason:
              "the source asset was burned and the counterparty rolled back; the source asset must be re-issued",
          }
        : {
            kind: "past-point-of-no-return",
            reason: "the source asset was burned",
          };
    }
    if (log.burn === LedgerActionStatus.UNKNOWN) {
      return holdOnUnknown("burn-asset");
    }
    if (log.lock === LedgerActionStatus.UNKNOWN) {
      return holdOnUnknown("lock-asset");
    }
    return this.thenUnwrap(
      log,
      log.lock === LedgerActionStatus.DONE ? [RollbackAction.UNLOCK_ASSET] : [],
    );
  }

  private decideForDestination(
    log: ILedgerActionLog,
    facts: IRollbackFacts,
  ): RollbackDecision {
    if (facts.commitFinalSeen) {
      return {
        kind: "past-point-of-no-return",
        reason: "commit-final was received: the source asset was burned",
      };
    }
    if (log.assign === LedgerActionStatus.DONE) {
      return {
        kind: "past-point-of-no-return",
        reason: "the asset was assigned to the beneficiary",
      };
    }
    if (log.assign === LedgerActionStatus.UNKNOWN) {
      return holdOnUnknown("assign-asset");
    }
    if (log.mint === LedgerActionStatus.UNKNOWN) {
      return holdOnUnknown("mint-asset");
    }
    return this.thenUnwrap(
      log,
      log.mint === LedgerActionStatus.DONE
        ? [RollbackAction.BURN_MINTED_ASSET]
        : [],
    );
  }
}
