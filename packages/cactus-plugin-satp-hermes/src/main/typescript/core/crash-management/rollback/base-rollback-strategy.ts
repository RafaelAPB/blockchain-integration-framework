import { create } from "@bufbuild/protobuf";
import { context, SpanStatusCode } from "@opentelemetry/api";
import { stringify as safeStableStringify } from "safe-stable-stringify";
import type { BridgeManagerClientInterface } from "../../../cross-chain-mechanisms/bridge/interfaces/bridge-manager-client-interface";
import {
  instanceOfFungibleAsset,
  type Amount,
  type Asset,
} from "../../../cross-chain-mechanisms/bridge/ontology/assets/asset";
import type {
  SATPBridgeExecutionLayer,
  TransactionReceipt,
} from "../../../cross-chain-mechanisms/bridge/satp-bridge-execution-layer";
import type { ILocalLogRepository } from "../../../database/repository/interfaces/repository";
import { ClaimFormat } from "../../../generated/proto/cacti/satp/v13/common/message_pb";
import {
  RollbackLogEntrySchema,
  RollbackStateSchema,
  type RollbackState,
} from "../../../generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  SATPStage,
  Type,
  type SessionData,
} from "../../../generated/proto/cacti/satp/v13/session/session_pb";
import type { MonitorService } from "../../../services/monitoring/monitor";
import type { IRollbackOutcome } from "../../../temporal/workflow-ids";
import { getHash, getSatpLogKey } from "../../../utils/gateway-utils";
import type { SATPLogger as Logger } from "../../satp-logger";
import { describeError } from "../../errors/crash-recovery-errors";
import type { SATPSession } from "../../satp-session";
import { buildAndCheckAsset, SessionSide } from "../../satp-utils";
import { ROLLBACK_LOG_TYPE_PREFIX } from "../../types";
import {
  FORWARD_ACTION_TYPES,
  isAssetSharedWithOpenSession,
  LedgerActionStatus,
  readLedgerActionStatus,
  type GatewayRole,
} from "../ledger-actions";
import { readExchangeHash, safeSequenceNumber } from "../recovery-messages";
import type { RollbackStrategy } from "./rollback-strategy-factory";

export interface ILedgerActionLog {
  wrap: LedgerActionStatus;
  /** Client only (core-16 Figure 2 step 2.1). */
  lock: LedgerActionStatus;
  /** Client only (step 3.4). */
  burn: LedgerActionStatus;
  /** Server only (step 3.2). */
  mint: LedgerActionStatus;
  /** Server only (step 3.6). */
  assign: LedgerActionStatus;
}

/** A ledger action that moves the asset; wrap only registers it. */
export type AssetAction = Exclude<keyof ILedgerActionLog, "wrap">;

export interface IRollbackFacts {
  /** Server only: commit-final (step 3.5) was received. */
  commitFinalSeen: boolean;
  /** The counterparty sent ROLLBACK: it has undone its own side. */
  peerRolledBack: boolean;
}

export enum RollbackAction {
  UNLOCK_ASSET = "UNLOCK_ASSET",
  BURN_MINTED_ASSET = "BURN_MINTED_ASSET",
  UNWRAP_ASSET = "UNWRAP_ASSET",
}

export type RollbackDecision =
  /** Run these compensations in order; an empty list means nothing to undo. */
  | { kind: "compensate"; actions: RollbackAction[] }
  /**
   * The transfer passed commit-final. draft-ietf-satp-core-16 §11.5: an
   * abort is no longer effective, so nothing is undone.
   */
  | { kind: "past-point-of-no-return"; reason: string }
  /**
   * Neither the log nor the ledger can tell whether a ledger action
   * happened. Compensating blindly could move funds that belong to another
   * session, so the session is left for an operator.
   */
  | { kind: "hold"; reason: string };

/** The decision for a ledger action whose outcome could not be settled. */
export function holdOnUnknown(action: string): RollbackDecision {
  return {
    kind: "hold",
    reason: `${action} was started, its outcome was not logged, and the ledger could not settle it`,
  };
}

/** Outcome of a whole rollback (`RollbackState.status`). */
export const ROLLBACK_STATUS = {
  /** Every needed compensation is done; the session can be closed. */
  COMPLETED: "COMPLETED",
  /** A compensation threw. It is not retried automatically. */
  FAILED: "FAILED",
  /** Log and ledger cannot tell what happened; left for an operator. */
  HELD: "HELD",
  /** The transfer is past the point of no return; nothing was undone. */
  REFUSED: "REFUSED",
} as const;

/** Outcome of one entry (`RollbackLogEntry.status`). */
export const ROLLBACK_ENTRY_STATUS = {
  SUCCESS: "SUCCESS",
  FAILED: "FAILED",
  /** Done by an earlier run of the rollback. */
  SKIPPED: "SKIPPED",
  /** Nothing was undone and nothing is wrong: see the entry's details. */
  NOT_NEEDED: "NOT_NEEDED",
  HELD: "HELD",
  REFUSED: "REFUSED",
} as const;

const ASSET_ACTIONS: readonly AssetAction[] = [
  "lock",
  "burn",
  "mint",
  "assign",
];

export interface IRollbackStrategyDeps {
  bridgeManager: BridgeManagerClientInterface;
  logRepository: ILocalLogRepository;
  log: Logger;
  monitorService: MonitorService;
  /**
   * The sessions of this gateway. The bridge keeps one balance per asset
   * id, so what it holds can only be attributed to a session when no other
   * open session uses the same asset.
   */
  sessions: Map<string, SATPSession>;
  /** Claim format of the bridge leaves the forward path uses. */
  claimFormat?: ClaimFormat;
}

/**
 * Shared machinery of the per-stage rollback strategies.
 *
 * A strategy only decides which compensations its stage needs
 * ({@link decide}). This class establishes what happened, from the forward
 * flow's own log and from the ledger, and runs the compensations safely:
 *
 * - An action with a `done` row happened. An action with `exec` and no
 *   outcome is settled by reading the bridge's balance on the ledger.
 * - Before a compensation runs, the ledger is read again: an asset the
 *   bridge no longer holds is not compensated.
 * - The wrap is undone last, and only when this session wrapped the asset,
 *   the bridge holds nothing under its id, and no other open session uses
 *   it. Wrapping only registers the asset in the bridge, so a wrap that is
 *   left in place never holds or fails a rollback.
 * - Each compensation is itself logged (`rollback:<ACTION>` init, exec, done
 *   or fail) and runs at most once, so a retried or replayed rollback is a
 *   no-op.
 *
 * A ledger that cannot be read makes {@link execute} throw. Nothing has been
 * changed at that point, so the caller may try again later.
 */
export abstract class BaseRollbackStrategy implements RollbackStrategy {
  /** The stage whose crash this strategy rolls back. */
  protected abstract readonly stage: SATPStage;

  constructor(protected readonly deps: IRollbackStrategyDeps) {}

  /**
   * Asset-moving actions a gateway can have performed by this stage. Any
   * other one in the log means the stage was derived wrongly, and the
   * session is held instead of being closed with that action in place.
   */
  protected abstract performable(role: Type): readonly AssetAction[];

  /**
   * The compensations this stage needs. Pure: `log` is already settled
   * against the ledger, so `UNKNOWN` means the ledger could not tell.
   */
  public abstract decide(
    role: Type,
    log: ILedgerActionLog,
    facts: IRollbackFacts,
  ): RollbackDecision;

  /** `actions`, then the unwrap when this session wrapped the asset. */
  protected thenUnwrap(
    log: ILedgerActionLog,
    actions: RollbackAction[],
  ): RollbackDecision {
    return {
      kind: "compensate",
      actions:
        log.wrap === LedgerActionStatus.DONE
          ? [...actions, RollbackAction.UNWRAP_ASSET]
          : actions,
    };
  }

  public async execute(
    session: SATPSession,
    role: Type,
  ): Promise<RollbackState> {
    const fnTag = `${this.constructor.name}#execute`;
    const { log, monitorService } = this.deps;
    const { span, context: ctx } = monitorService.startSpan(fnTag);
    return context.with(ctx, async () => {
      try {
        const state = create(RollbackStateSchema, {
          sessionId: session.getSessionId(),
          currentStage: SATPStage[this.stage],
          rollbackLogEntries: [],
          status: ROLLBACK_STATUS.COMPLETED,
          details: "",
        });
        if (role !== Type.CLIENT && role !== Type.SERVER) {
          return this.conclude(
            state,
            ROLLBACK_STATUS.HELD,
            "session role is unspecified",
          );
        }
        const sessionData =
          role === Type.CLIENT
            ? session.getClientSessionData()
            : session.getServerSessionData();

        const ledgerLog = await this.settleWithLedger(
          sessionData,
          role,
          await this.readLedgerActionLog(sessionData.id, role),
        );
        const unexpected = ASSET_ACTIONS.find(
          (action) =>
            !this.performable(role).includes(action) &&
            (ledgerLog[action] === LedgerActionStatus.DONE ||
              ledgerLog[action] === LedgerActionStatus.UNKNOWN),
        );
        if (unexpected) {
          return this.conclude(
            state,
            ROLLBACK_STATUS.HELD,
            `the log records ${unexpected}, which a session in ${SATPStage[this.stage]} cannot have performed`,
          );
        }

        const decision = this.decide(role, ledgerLog, {
          commitFinalSeen:
            !!sessionData.hashes?.stage3
              ?.commitFinalAssertionRequestMessageHash,
          peerRolledBack: !!(await readExchangeHash(
            this.deps.logRepository,
            sessionData.id,
            "rollback-received",
          )),
        });
        log.info(
          `${fnTag} session ${sessionData.id}: ${safeStableStringify(decision)}`,
        );

        if (decision.kind === "past-point-of-no-return") {
          return this.conclude(state, ROLLBACK_STATUS.REFUSED, decision.reason);
        }
        if (decision.kind === "hold") {
          return this.conclude(state, ROLLBACK_STATUS.HELD, decision.reason);
        }

        for (const action of decision.actions) {
          const status = await this.compensateOnce(
            sessionData,
            role,
            action,
            state,
          );
          if (status === ROLLBACK_ENTRY_STATUS.FAILED) {
            state.status = ROLLBACK_STATUS.FAILED;
            break;
          }
          if (status === ROLLBACK_ENTRY_STATUS.HELD) {
            state.status = ROLLBACK_STATUS.HELD;
            break;
          }
        }
        return state;
      } catch (err) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
        span.recordException(err);
        throw err;
      } finally {
        span.end();
      }
    });
  }

  private conclude(
    state: RollbackState,
    status: typeof ROLLBACK_STATUS.HELD | typeof ROLLBACK_STATUS.REFUSED,
    reason: string,
  ): RollbackState {
    state.status = status;
    state.details = reason;
    this.addEntry(state, "NONE", status, reason);
    return state;
  }

  /**
   * Replaces `UNKNOWN` entries by what the ledger shows. Lock and mint put
   * the asset into the bridge; burn and assign take it out.
   *
   * An asset the bridge does not hold settles the question whoever else
   * uses the asset id. An asset it does hold settles it only when no other
   * open session could have put it there.
   */
  private async settleWithLedger(
    sessionData: SessionData,
    role: GatewayRole,
    ledgerLog: ILedgerActionLog,
  ): Promise<ILedgerActionLog> {
    const actions = Object.keys(ledgerLog) as (keyof ILedgerActionLog)[];
    if (actions.every((a) => ledgerLog[a] !== LedgerActionStatus.UNKNOWN)) {
      return ledgerLog;
    }
    let target: { bridge: SATPBridgeExecutionLayer; token: Asset };
    try {
      target = this.resolveBridge(sessionData, role, "settleWithLedger");
    } catch {
      // The session never got as far as naming its asset.
      return ledgerLog;
    }
    const exclusive = !this.isAssetSharedWithOpenSession(sessionData, role);
    const settle = (
      present: boolean,
      ifPresent: LedgerActionStatus,
      ifAbsent: LedgerActionStatus,
    ): LedgerActionStatus => {
      if (!present) {
        return ifAbsent;
      }
      return exclusive ? ifPresent : LedgerActionStatus.UNKNOWN;
    };
    const { DONE, NOT_STARTED, UNKNOWN } = LedgerActionStatus;
    const settled = { ...ledgerLog };

    if (ledgerLog.wrap === UNKNOWN) {
      settled.wrap = settle(
        await target.bridge.verifyAssetExistence(target.token),
        DONE,
        NOT_STARTED,
      );
    }
    if (ASSET_ACTIONS.some((action) => ledgerLog[action] === UNKNOWN)) {
      const held = await target.bridge.verifyLockAsset(target.token);
      for (const action of ["lock", "mint"] as const) {
        if (ledgerLog[action] === UNKNOWN) {
          settled[action] = settle(held, DONE, NOT_STARTED);
        }
      }
      for (const action of ["burn", "assign"] as const) {
        if (ledgerLog[action] === UNKNOWN) {
          settled[action] = settle(held, NOT_STARTED, DONE);
        }
      }
    }
    this.deps.log.info(
      `${this.constructor.name} session ${sessionData.id}: log ${safeStableStringify(ledgerLog)} settled against the ledger as ${safeStableStringify(settled)}`,
    );
    return settled;
  }

  private isAssetSharedWithOpenSession(
    sessionData: SessionData,
    role: GatewayRole,
  ): boolean {
    return isAssetSharedWithOpenSession(
      this.deps.sessions.values(),
      sessionData,
      role,
      this.deps.log,
    );
  }

  private async compensateOnce(
    sessionData: SessionData,
    role: GatewayRole,
    action: RollbackAction,
    state: RollbackState,
  ): Promise<string> {
    const fnTag = `${this.constructor.name}#compensateOnce`;
    const type = `${ROLLBACK_LOG_TYPE_PREFIX}${action}`;

    const previous = await this.readActionStatus(sessionData.id, type);
    if (previous === LedgerActionStatus.DONE) {
      return this.addEntry(
        state,
        action,
        ROLLBACK_ENTRY_STATUS.SKIPPED,
        "already compensated by an earlier run",
      );
    }
    if (previous === LedgerActionStatus.FAILED) {
      return this.addEntry(
        state,
        action,
        ROLLBACK_ENTRY_STATUS.FAILED,
        "an earlier run failed; not retried automatically",
      );
    }

    const { bridge, token } = this.resolveBridge(sessionData, role, action);
    const isUnwrap = action === RollbackAction.UNWRAP_ASSET;
    const present = isUnwrap
      ? await bridge.verifyAssetExistence(token)
      : await bridge.verifyLockAsset(token);
    if (!present) {
      if (previous === LedgerActionStatus.UNKNOWN) {
        // The earlier run's call took effect; only its `done` row is missing.
        await this.writeRow(sessionData, type, "done", "confirmed on ledger");
        return this.addEntry(
          state,
          action,
          ROLLBACK_ENTRY_STATUS.SKIPPED,
          "compensated by an earlier run, confirmed on the ledger",
        );
      }
      return this.addEntry(
        state,
        action,
        ROLLBACK_ENTRY_STATUS.NOT_NEEDED,
        isUnwrap
          ? "the asset is not wrapped on the ledger: nothing to undo"
          : "the bridge does not hold the asset on the ledger: nothing to undo",
      );
    }
    if (isUnwrap) {
      const inUse = await this.whyStillInUse(sessionData, role, bridge, token);
      if (inUse) {
        return this.addEntry(
          state,
          action,
          ROLLBACK_ENTRY_STATUS.NOT_NEEDED,
          `${inUse}: left wrapped`,
        );
      }
    }
    if (
      previous === LedgerActionStatus.UNKNOWN &&
      this.isAssetSharedWithOpenSession(sessionData, role)
    ) {
      return this.addEntry(
        state,
        action,
        ROLLBACK_ENTRY_STATUS.HELD,
        "an earlier run started this compensation, its outcome was not logged, and the asset is shared with another open session",
      );
    }

    await this.writeRow(sessionData, type, "init", "");
    await this.writeRow(sessionData, type, "exec", "");
    try {
      const receipt = await this.callBridge(bridge, token, action);
      await this.writeRow(
        sessionData,
        type,
        "done",
        safeStableStringify(receipt) ?? "",
      );
      return this.addEntry(
        state,
        action,
        ROLLBACK_ENTRY_STATUS.SUCCESS,
        receipt.proof ?? "",
      );
    } catch (error) {
      const reason = describeError(error);
      this.deps.log.error(
        `${fnTag} ${action} failed for session ${sessionData.id}: ${reason}`,
      );
      await this.writeRow(sessionData, type, "fail", reason);
      return this.addEntry(state, action, ROLLBACK_ENTRY_STATUS.FAILED, reason);
    }
  }

  // The wrapper refuses to unwrap an asset it still holds, and unwrapping
  // one that another session is about to lock would break that session.
  private async whyStillInUse(
    sessionData: SessionData,
    role: GatewayRole,
    bridge: SATPBridgeExecutionLayer,
    token: Asset,
  ): Promise<string | undefined> {
    if (this.isAssetSharedWithOpenSession(sessionData, role)) {
      return "another open session uses the asset";
    }
    // For a fungible asset, ask for the smallest amount: a negative answer
    // means the bridge holds nothing under the asset's id.
    const anyOfIt = instanceOfFungibleAsset(token)
      ? { ...token, amount: 1 as Amount }
      : token;
    return (await bridge.verifyLockAsset(anyOfIt))
      ? "the bridge still holds the asset"
      : undefined;
  }

  // Resolves the token and network exactly as the forward step did, so the
  // compensation targets the ledger the original action ran on.
  private resolveBridge(
    sessionData: SessionData,
    role: GatewayRole,
    step: string,
  ): { bridge: SATPBridgeExecutionLayer; token: Asset } {
    const { token, networkId } = buildAndCheckAsset(
      `${this.constructor.name}#resolveBridge`,
      step,
      this.deps.log,
      sessionData,
      role === Type.CLIENT ? SessionSide.CLIENT : SessionSide.SERVER,
    );
    return {
      token,
      bridge: this.deps.bridgeManager.getSATPExecutionLayer(
        networkId,
        this.deps.claimFormat ?? ClaimFormat.DEFAULT,
      ),
    };
  }

  private callBridge(
    bridge: SATPBridgeExecutionLayer,
    token: Asset,
    action: RollbackAction,
  ): Promise<TransactionReceipt> {
    switch (action) {
      case RollbackAction.UNLOCK_ASSET:
        return bridge.unlockAsset(token);
      case RollbackAction.BURN_MINTED_ASSET:
        return bridge.burnAsset(token);
      case RollbackAction.UNWRAP_ASSET:
        return bridge.unwrapAsset(token);
    }
  }

  private async readLedgerActionLog(
    sessionId: string,
    role: GatewayRole,
  ): Promise<ILedgerActionLog> {
    const types: Partial<Record<keyof ILedgerActionLog, string>> =
      FORWARD_ACTION_TYPES[role];
    const read = (action: keyof ILedgerActionLog) => {
      const type = types[action];
      return type
        ? this.readActionStatus(sessionId, type)
        : Promise.resolve(LedgerActionStatus.NOT_STARTED);
    };
    return {
      wrap: await read("wrap"),
      lock: await read("lock"),
      burn: await read("burn"),
      mint: await read("mint"),
      assign: await read("assign"),
    };
  }

  private readActionStatus(
    sessionId: string,
    type: string,
  ): Promise<LedgerActionStatus> {
    return readLedgerActionStatus(this.deps.logRepository, sessionId, type);
  }

  private async writeRow(
    sessionData: SessionData,
    type: string,
    operation: string,
    data: string,
  ): Promise<void> {
    await this.deps.logRepository.upsert({
      sessionId: sessionData.id,
      type,
      key: getSatpLogKey(sessionData.id, type, operation),
      operation,
      timestamp: Date.now().toString(),
      data,
      sequenceNumber: safeSequenceNumber(sessionData),
    });
  }

  private addEntry(
    state: RollbackState,
    action: string,
    status: string,
    details: string,
  ): string {
    state.rollbackLogEntries.push(
      create(RollbackLogEntrySchema, {
        sessionId: state.sessionId,
        stage: state.currentStage,
        timestamp: Date.now().toString(),
        action,
        status,
        details,
      }),
    );
    return status;
  }
}

/** `RollbackState` as the plain outcome carried by ROLLBACK and ROLLBACK-ACK. */
export function toRollbackOutcome(state: RollbackState): IRollbackOutcome {
  const done = state.rollbackLogEntries.filter(
    (entry) =>
      entry.status === ROLLBACK_ENTRY_STATUS.SUCCESS ||
      entry.status === ROLLBACK_ENTRY_STATUS.SKIPPED,
  );
  return {
    status: state.status,
    completed: state.status === ROLLBACK_STATUS.COMPLETED,
    actionsPerformed: done.map((entry) => entry.action),
    proofs: done
      .filter((entry) => entry.status === ROLLBACK_ENTRY_STATUS.SUCCESS)
      .map((entry) => ({
        action: entry.action,
        stage: entry.stage,
        proofHash: getHash(entry.details),
        timestampMs: Number(entry.timestamp) || 0,
      })),
    failedActions: state.rollbackLogEntries
      .filter(
        (entry) =>
          entry.status !== ROLLBACK_ENTRY_STATUS.SUCCESS &&
          entry.status !== ROLLBACK_ENTRY_STATUS.SKIPPED &&
          entry.status !== ROLLBACK_ENTRY_STATUS.NOT_NEEDED,
      )
      .map((entry) => `${entry.action} (${entry.status}): ${entry.details}`),
  };
}
