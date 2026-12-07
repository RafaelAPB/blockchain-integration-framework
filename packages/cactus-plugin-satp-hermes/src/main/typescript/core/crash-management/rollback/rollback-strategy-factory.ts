import type { RollbackState } from "../../../generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  SATPStage,
  type SessionData,
  type Type,
} from "../../../generated/proto/cacti/satp/v13/session/session_pb";
import type { SATPSession } from "../../satp-session";
import { getCrashedStage } from "../../session-utils";
import type { IRollbackStrategyDeps } from "./base-rollback-strategy";
import { Stage0RollbackStrategy } from "./stage0-rollback-strategy";
import { Stage1RollbackStrategy } from "./stage1-rollback-strategy";
import { Stage2RollbackStrategy } from "./stage2-rollback-strategy";
import { Stage3RollbackStrategy } from "./stage3-rollback-strategy";

/**
 * How one gateway undoes its own ledger actions for a session
 * (draft-belchior-satp-gateway-recovery-06 §5.2).
 */
export interface RollbackStrategy {
  /**
   * Rolls the session back on this gateway's ledger.
   *
   * @param role The role this gateway plays in the session
   * @returns What was undone, skipped, refused or left for an operator
   * @throws When the ledger cannot be read; nothing was changed
   */
  execute(session: SATPSession, role: Type): Promise<RollbackState>;
}

/** Chooses the strategy for a session. Replace it to swap implementations. */
export interface IRollbackStrategyFactory {
  createStrategy(sessionData: SessionData): RollbackStrategy;
}

/** Picks the strategy of the stage the session stopped in. */
export class RollbackStrategyFactory implements IRollbackStrategyFactory {
  constructor(private readonly deps: IRollbackStrategyDeps) {}

  public createStrategy(sessionData: SessionData): RollbackStrategy {
    const stage = stoppedStage(sessionData);
    this.deps.log.debug(
      `RollbackStrategyFactory#createStrategy session ${sessionData.id} stopped in ${SATPStage[stage]}`,
    );
    switch (stage) {
      case SATPStage.SATP_STAGE_0:
        return new Stage0RollbackStrategy(this.deps);
      case SATPStage.SATP_STAGE_1:
        return new Stage1RollbackStrategy(this.deps);
      case SATPStage.SATP_STAGE_2:
        return new Stage2RollbackStrategy(this.deps);
      default:
        // A session whose stages are all complete passed commit-final;
        // the stage-3 strategy refuses to undo it.
        return new Stage3RollbackStrategy(this.deps);
    }
  }
}

function stoppedStage(sessionData: SessionData): SATPStage {
  try {
    return getCrashedStage(sessionData);
  } catch {
    // No message hashes at all: the session never left stage 0.
    return SATPStage.SATP_STAGE_0;
  }
}
