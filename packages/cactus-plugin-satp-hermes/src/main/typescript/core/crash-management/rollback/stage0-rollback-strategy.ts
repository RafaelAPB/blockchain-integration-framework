import {
  SATPStage,
  type Type,
} from "../../../generated/proto/cacti/satp/v13/session/session_pb";
import {
  BaseRollbackStrategy,
  type AssetAction,
  type ILedgerActionLog,
  type RollbackDecision,
} from "./base-rollback-strategy";

/**
 * Stage 0 (transfer initiation) did not complete. The only ledger action a
 * gateway can have performed is wrapping the asset in its bridge, which is
 * undone.
 */
export class Stage0RollbackStrategy extends BaseRollbackStrategy {
  protected readonly stage = SATPStage.SATP_STAGE_0;

  protected performable(): readonly AssetAction[] {
    return [];
  }

  public decide(_role: Type, log: ILedgerActionLog): RollbackDecision {
    return this.thenUnwrap(log, []);
  }
}
