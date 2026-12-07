/**
 * The ledger actions of the forward flow, and what the local log and the
 * ledger say about them.
 *
 * The stage services write `init`, `exec`, then `done` or `fail` around each
 * bridge call (the rollback list of draft-belchior-satp-gateway-recovery-06
 * §5.2.3). Two readers need that log: a step that runs again after a crash,
 * which must not repeat an action that already took effect, and the
 * rollback, which must not undo an action that never did.
 */
import { stringify as safeStableStringify } from "safe-stable-stringify";
import type { Asset } from "../../cross-chain-mechanisms/bridge/ontology/assets/asset";
import type {
  SATPBridgeExecutionLayer,
  TransactionReceipt,
} from "../../cross-chain-mechanisms/bridge/satp-bridge-execution-layer";
import type { ILocalLogRepository } from "../../database/repository/interfaces/repository";
import {
  State,
  Type,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import { getSatpLogKey } from "../../utils/gateway-utils";
import type { SATPLogger as Logger } from "../satp-logger";
import type { SATPSession } from "../satp-session";
import { buildAndCheckAsset, SessionSide } from "../satp-utils";

/** What the local log says about one ledger action. */
export enum LedgerActionStatus {
  /** No `exec` row: the bridge was never called. */
  NOT_STARTED = "NOT_STARTED",
  /** `done` row present. */
  DONE = "DONE",
  /** `fail` row newer than the last `exec`: the bridge call threw. */
  FAILED = "FAILED",
  /**
   * `exec` without `done`, and no `fail` after it: the gateway stopped
   * during the call, so only the ledger can tell whether it took effect.
   */
  UNKNOWN = "UNKNOWN",
}

export type GatewayRole = Type.CLIENT | Type.SERVER;

/** The ledger actions of core-16 Figure 2, and the wraps of stage 0. */
export type LedgerAction = "wrap" | "lock" | "burn" | "mint" | "assign";

/** The log type each role writes around each of its actions. */
export const FORWARD_ACTION_TYPES: Record<
  GatewayRole,
  Partial<Record<LedgerAction, string>>
> = {
  [Type.CLIENT]: {
    wrap: "wrap-token-client",
    lock: "lock-asset",
    burn: "burn-asset",
  },
  [Type.SERVER]: {
    wrap: "wrap-token-server",
    mint: "mint-asset",
    assign: "assign-asset",
  },
};

/**
 * Reads the status of one action from the local log.
 *
 * Rows are written with upserts, so a step that ran again after a failure
 * overwrote `init` and `exec` and left the older `fail` in place: a `fail`
 * only counts when it is not older than the last `exec`.
 */
export async function readLedgerActionStatus(
  repository: ILocalLogRepository,
  sessionId: string,
  type: string,
): Promise<LedgerActionStatus> {
  const read = (operation: string) =>
    repository.readById(getSatpLogKey(sessionId, type, operation));
  if (await read("done")) {
    return LedgerActionStatus.DONE;
  }
  const fail = await read("fail");
  const exec = await read("exec");
  if (fail && !(exec && Number(exec.timestamp) > Number(fail.timestamp))) {
    return LedgerActionStatus.FAILED;
  }
  if (exec) {
    return LedgerActionStatus.UNKNOWN;
  }
  return LedgerActionStatus.NOT_STARTED;
}

/**
 * Whether another open session of this gateway uses the same asset on the
 * same network. The bridge keeps one balance per asset id, so what it holds
 * can only be attributed to a session when this returns `false`.
 */
export function isAssetSharedWithOpenSession(
  sessions: Iterable<SATPSession>,
  sessionData: SessionData,
  role: GatewayRole,
  log: Logger,
): boolean {
  const assetOf = (data: SessionData, dataRole: GatewayRole) => {
    try {
      const { token, networkId } = buildAndCheckAsset(
        "isAssetSharedWithOpenSession",
        "ledger-actions",
        log,
        data,
        dataRole === Type.CLIENT ? SessionSide.CLIENT : SessionSide.SERVER,
      );
      return `${networkId.id}/${token.id}`;
    } catch {
      return undefined;
    }
  };
  const own = assetOf(sessionData, role);
  for (const other of sessions) {
    const views: [SessionData, GatewayRole][] = [];
    if (other.hasClientSessionData()) {
      views.push([other.getClientSessionData(), Type.CLIENT]);
    }
    if (other.hasServerSessionData()) {
      views.push([other.getServerSessionData(), Type.SERVER]);
    }
    for (const [data, dataRole] of views) {
      const isThisView = data.id === sessionData.id && dataRole === role;
      const open =
        data.state !== State.COMPLETED && data.state !== State.REJECTED;
      if (!isThisView && open && assetOf(data, dataRole) === own) {
        return true;
      }
    }
  }
  return false;
}

export interface IForwardLedgerActionCheck {
  repository: ILocalLogRepository;
  sessionData: SessionData;
  role: GatewayRole;
  action: LedgerAction;
  bridge: SATPBridgeExecutionLayer;
  token: Asset;
  /**
   * The sessions of this gateway. Without them, an asset the bridge holds
   * cannot be attributed to this session.
   */
  sessions: Iterable<SATPSession> | undefined;
  log: Logger;
}

/** How an earlier run of a step left one of its ledger actions. */
export type EarlierRun =
  /** The action has not taken effect: run it. */
  | { tookEffect: false }
  /** The action took effect; `evidence` says how that is known. */
  | { tookEffect: true; evidence: "log" | "ledger" };

/**
 * Whether an earlier run of this step made the action take effect. A step
 * runs again when the gateway stopped during it and was rebuilt from its
 * log, and its actions must not run twice: lock and burn move the
 * client's asset, mint and assign the server's, and wrapping an asset that
 * is already wrapped reverts.
 *
 * Call it before the step writes its `init` row. An action that was never
 * called runs; one logged `done` took effect. For an action whose call
 * threw or was cut off, the ledger decides: lock, mint and wrap put the
 * asset into the bridge, burn and assign take it out. An asset the bridge
 * does not hold settles the question. One it does hold settles it only
 * when no other open session uses the same asset.
 *
 * @throws When neither the log nor the ledger can tell. The step fails
 *   before writing anything, so the rollback finds the same rows and holds
 *   the session for an operator.
 */
export async function checkEarlierRun(
  check: IForwardLedgerActionCheck,
): Promise<EarlierRun> {
  const { repository, sessionData, role, action, bridge, token, log } = check;
  const type = FORWARD_ACTION_TYPES[role][action];
  if (type === undefined) {
    throw new Error(`a ${Type[role]} gateway does not ${action} assets`);
  }
  const status = await readLedgerActionStatus(repository, sessionData.id, type);
  if (status === LedgerActionStatus.NOT_STARTED) {
    return { tookEffect: false };
  }
  if (status === LedgerActionStatus.DONE) {
    log.info(
      `session ${sessionData.id}: ${type} is logged as done by an earlier run; not run again`,
    );
    return { tookEffect: true, evidence: "log" };
  }

  const putsAssetIntoBridge = action !== "burn" && action !== "assign";
  const present =
    action === "wrap"
      ? await bridge.verifyAssetExistence(token)
      : await bridge.verifyLockAsset(token);
  let tookEffect: boolean;
  if (!present) {
    tookEffect = !putsAssetIntoBridge;
  } else if (
    check.sessions === undefined ||
    isAssetSharedWithOpenSession(check.sessions, sessionData, role, log)
  ) {
    throw new Error(
      `session ${sessionData.id}: ${type} was ${status === LedgerActionStatus.FAILED ? "attempted and failed" : "started and not finished"} by an earlier run, and the bridge's balance of asset ${token.id} cannot be attributed to this session`,
    );
  } else {
    tookEffect = putsAssetIntoBridge;
  }
  log.info(
    `session ${sessionData.id}: ${type} was left ${status} by an earlier run; the ledger shows it ${tookEffect ? "took effect; not run again" : "did not take effect; running it"}`,
  );
  return tookEffect ? { tookEffect, evidence: "ledger" } : { tookEffect };
}

/**
 * The receipt of an action that an earlier run performed. The transaction
 * receipt of that run is lost; this one records how the outcome was
 * established, and the proof is read from the ledger again. It is a JSON
 * object like a transaction receipt, without gas.
 */
export async function receiptOfEarlierRun(
  bridge: SATPBridgeExecutionLayer,
  token: Asset,
  action: LedgerAction,
  evidence: "log" | "ledger",
): Promise<TransactionReceipt> {
  return {
    receipt:
      safeStableStringify({
        recovered: true,
        action,
        assetId: token.id,
        evidence,
      }) ?? "",
    proof: await bridge.getProof(token),
  };
}
