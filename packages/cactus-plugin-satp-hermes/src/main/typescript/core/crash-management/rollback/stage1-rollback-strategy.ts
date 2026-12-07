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
 * Stage 1 (transfer agreement) did not complete. Neither gateway has moved
 * the asset yet; only the wrap of stage 0 is undone.
 */
export class Stage1RollbackStrategy extends BaseRollbackStrategy {
  protected readonly stage = SATPStage.SATP_STAGE_1;

  protected performable(): readonly AssetAction[] {
    return [];
  }

  public decide(_role: Type, log: ILedgerActionLog): RollbackDecision {
    return this.thenUnwrap(log, []);
  }
}
