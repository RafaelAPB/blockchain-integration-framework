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
  type RollbackDecision,
} from "./base-rollback-strategy";
import { LedgerActionStatus } from "../ledger-actions";

/**
 * Stage 2 (lock evidence) did not complete. The client may have locked the
 * asset on the source ledger (core-16 Figure 2 step 2.1) and unlocks it; the
 * server has done nothing on the destination ledger. Either then undoes its
 * wrap.
 */
export class Stage2RollbackStrategy extends BaseRollbackStrategy {
  protected readonly stage = SATPStage.SATP_STAGE_2;

  protected performable(role: Type): readonly AssetAction[] {
    return role === Type.CLIENT ? ["lock"] : [];
  }

  public decide(role: Type, log: ILedgerActionLog): RollbackDecision {
    if (role !== Type.CLIENT) {
      return this.thenUnwrap(log, []);
    }
    if (log.lock === LedgerActionStatus.UNKNOWN) {
      return holdOnUnknown("lock-asset");
    }
    return this.thenUnwrap(
      log,
      log.lock === LedgerActionStatus.DONE ? [RollbackAction.UNLOCK_ASSET] : [],
    );
  }
}
