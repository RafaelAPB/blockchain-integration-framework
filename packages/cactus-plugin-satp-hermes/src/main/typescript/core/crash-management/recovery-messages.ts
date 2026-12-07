import { create, toJson, type Message } from "@bufbuild/protobuf";
import type { Client as PromiseConnectClient } from "@connectrpc/connect";
import type { JsObjectSigner } from "@hyperledger-cacti/cactus-common";
import { stringify as safeStableStringify } from "safe-stable-stringify";
import type { ILocalLogRepository } from "../../database/repository/interfaces/repository";
import { parseLogTimestampMs } from "../../database/repository/knex-local-log-repository";
import {
  LogEntrySchema,
  LogOperation,
  type LogEntry,
} from "../../generated/proto/cacti/satp/v13/common/crash_recovery_log_pb";
import type { CrashRecoveryService } from "../../generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import { MessageType } from "../../generated/proto/cacti/satp/v13/common/message_pb";
import {
  State,
  Type,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import type { GatewayOrchestrator } from "../../services/gateway/gateway-orchestrator";
import {
  getHash,
  getSatpLogKey,
  signProtoMessage,
  verifyProtoMessage,
  type GenMessage,
} from "../../utils/gateway-utils";
import type { SATPSession } from "../satp-session";
import { getMessageInSessionData } from "../session-utils";
import {
  COUNTERPARTY_LOG_TYPE_PREFIX,
  RECOVERY_LOG_TYPE_PREFIX,
  type LocalLog,
} from "../types";
import {
  RecoverySessionNotFoundError,
  RecoverySessionRoleError,
} from "../errors/crash-recovery-errors";

/**
 * Message-type URNs of draft-belchior-satp-gateway-recovery-06 §5.3. The
 * draft keeps its own namespace (`urn:ietf:SATP-2pc`) rather than core's
 * `urn:ietf:params:satp:core:msgtype`. RECOVER_UPDATE_ACK and
 * RECOVER_SUCCESS are separate URNs here; the draft names only the former.
 */
export const RECOVERY_MESSAGE_TYPE = {
  RECOVER: "urn:ietf:SATP-2pc:msgtype:recover-msg",
  RECOVER_UPDATE: "urn:ietf:SATP-2pc:msgtype:recover-update-msg",
  RECOVER_UPDATE_ACK: "urn:ietf:SATP-2pc:msgtype:recover-update-ack-msg",
  RECOVER_SUCCESS: "urn:ietf:SATP-2pc:msgtype:recover-success-msg",
  ROLLBACK: "urn:ietf:SATP-2pc:msgtype:rollback-msg",
  ROLLBACK_ACK: "urn:ietf:SATP-2pc:msgtype:rollback-ack-msg",
} as const;

/**
 * Log-entry type of the durable terminal-state snapshot (COMPLETED,
 * REJECTED, RECOVERED). Its data is a SessionData snapshot, so a restarted
 * gateway reconstructs the session as concluded.
 */
export const TERMINAL_STATE_LOG_TYPE = "terminal-state";

/** Upper bound on entries accepted in one RECOVER-UPDATE. */
export const MAX_RECOVERED_LOG_ENTRIES = 1000;

export type CrashRecoveryClient = PromiseConnectClient<
  typeof CrashRecoveryService
>;

type SignatureField = "senderSignature" | "clientSignature" | "serverSignature";

// Each recovery message has exactly one signature field; upstream's names
// differ per message, so the field is looked up instead of passed around.
function signatureFieldOf(msg: object): SignatureField {
  for (const field of [
    "senderSignature",
    "clientSignature",
    "serverSignature",
  ] as const) {
    if (field in msg) {
      return field;
    }
  }
  throw new Error("recovery message has no signature field");
}

/**
 * Signs a recovery message in place over its canonical proto-JSON form with
 * the signature field emptied. The canonical form survives a wire round
 * trip; the stringified message instance does not.
 */
export function signRecoveryMessage<T extends Message>(
  signer: JsObjectSigner,
  schema: GenMessage<T>,
  msg: T,
): T {
  const field = signatureFieldOf(msg);
  (msg as unknown as Record<SignatureField, string>)[field] = signProtoMessage(
    signer,
    schema,
    msg,
    field,
  );
  return msg;
}

/** Fails closed: unsigned, tampered, wrong-key and malformed all yield false. */
export function verifyRecoveryMessage<T extends Message>(
  signer: JsObjectSigner,
  schema: GenMessage<T>,
  msg: T,
  pubKey: string,
): boolean {
  try {
    return verifyProtoMessage(
      signer,
      schema,
      msg,
      pubKey,
      signatureFieldOf(msg),
    );
  } catch {
    return false;
  }
}

/** SHA-256 over the canonical proto-JSON form, signature included. */
export function hashRecoveryMessage<T extends Message>(
  schema: GenMessage<T>,
  msg: T,
): string {
  return getHash(toJson(schema, msg as never));
}

/**
 * The SessionData view matching the role this gateway plays in the session.
 * The same services answer RPCs on the source and the destination gateway,
 * so the view is never assumed.
 */
export function sessionDataView(session: SATPSession): SessionData {
  if (session.hasClientSessionData()) {
    const data = session.getClientSessionData();
    if (data.role === Type.CLIENT) {
      return data;
    }
  }
  if (session.hasServerSessionData()) {
    const data = session.getServerSessionData();
    if (data.role === Type.SERVER) {
      return data;
    }
  }
  throw new RecoverySessionRoleError(session.getSessionId());
}

export function requireSession(
  sessions: Map<string, SATPSession>,
  sessionId: string,
): SATPSession {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new RecoverySessionNotFoundError(sessionId);
  }
  return session;
}

export function counterpartyPubkey(sessionData: SessionData): string {
  if (sessionData.role === Type.CLIENT) {
    return sessionData.serverGatewayPubkey;
  }
  if (sessionData.role === Type.SERVER) {
    return sessionData.clientGatewayPubkey;
  }
  throw new RecoverySessionRoleError(sessionData.id);
}

/**
 * Network served by the counterparty gateway. The asset's own network id is
 * preferred: on the client view `recipientGatewayNetworkId` is first set in
 * stage 1, so a stage-0 crash would otherwise have no channel.
 */
export function counterpartyNetworkId(sessionData: SessionData): string {
  const networkId =
    sessionData.role === Type.CLIENT
      ? sessionData.receiverAsset?.networkId?.id ||
        sessionData.recipientGatewayNetworkId
      : sessionData.role === Type.SERVER
        ? sessionData.senderAsset?.networkId?.id ||
          sessionData.senderGatewayNetworkId
        : undefined;
  if (!networkId) {
    throw new RecoverySessionRoleError(sessionData.id);
  }
  return networkId;
}

export function resolveCrashClient(
  orchestrator: GatewayOrchestrator,
  sessionData: SessionData,
): CrashRecoveryClient {
  const networkId = counterpartyNetworkId(sessionData);
  const client = orchestrator.getChannel(networkId).clients.get("crash") as
    | CrashRecoveryClient
    | undefined;
  if (!client) {
    throw new Error(
      `no crash-recovery client on the channel for network ${networkId}; is crash recovery enabled on both gateways?`,
    );
  }
  return client;
}

const OPERATION_TO_PROTO: Record<string, LogOperation> = {
  init: LogOperation.INIT,
  exec: LogOperation.EXEC,
  done: LogOperation.DONE,
  ack: LogOperation.ACK,
  fail: LogOperation.FAIL,
};

const PROTO_TO_OPERATION: Record<number, string> = {
  [LogOperation.INIT]: "init",
  [LogOperation.EXEC]: "exec",
  [LogOperation.DONE]: "done",
  [LogOperation.ACK]: "ack",
  [LogOperation.FAIL]: "fail",
};

/** A local log row as the proto LogEntry carried by RECOVER-UPDATE. */
export function toLogEntryProto(
  log: LocalLog,
  sessionData: SessionData,
): LogEntry {
  const timestampMs = parseLogTimestampMs(log.timestamp);
  return create(LogEntrySchema, {
    version: sessionData.version,
    sessionId: log.sessionId,
    contextId: sessionData.transferContextId,
    sequenceNumber: BigInt(log.sequenceNumber),
    satpPhase: log.type,
    payload: Buffer.from(log.data, "utf-8"),
    payloadHash: getHash(log.data),
    timestamp: BigInt(Number.isFinite(timestampMs) ? timestampMs : 0),
    originGatewayPubkey: sessionData.clientGatewayPubkey,
    destGatewayPubkey: sessionData.serverGatewayPubkey,
    operation: OPERATION_TO_PROTO[log.operation] ?? LogOperation.UNSPECIFIED,
  });
}

/**
 * The row under which a received counterparty entry is stored. The type
 * prefix keeps it out of this gateway's own session reconstruction.
 */
export function toCounterpartyLogRow(entry: LogEntry): LocalLog {
  const type = `${COUNTERPARTY_LOG_TYPE_PREFIX}${entry.satpPhase}`;
  const operation = PROTO_TO_OPERATION[entry.operation] ?? "unspecified";
  return {
    sessionId: entry.sessionId,
    type,
    key: getSatpLogKey(entry.sessionId, type, operation),
    operation,
    timestamp: String(entry.timestamp),
    data: Buffer.from(entry.payload).toString("utf-8"),
    sequenceNumber: Number(entry.sequenceNumber),
  };
}

/** Steps whose message hash a later message must echo. */
export type RecoveryExchangeStep =
  | "recover-sent"
  | "recover-update-sent"
  | "recover-update-received"
  | "rollback-sent"
  | "rollback-received";

function exchangeKey(sessionId: string, step: RecoveryExchangeStep): string {
  return getSatpLogKey(sessionId, `${RECOVERY_LOG_TYPE_PREFIX}${step}`, "done");
}

/**
 * Stores a message hash in the local log so the binding survives a restart
 * between two messages of the same exchange.
 */
export async function saveExchangeHash(
  repository: ILocalLogRepository,
  sessionData: SessionData,
  step: RecoveryExchangeStep,
  hash: string,
): Promise<void> {
  await repository.upsert({
    sessionId: sessionData.id,
    type: `${RECOVERY_LOG_TYPE_PREFIX}${step}`,
    key: exchangeKey(sessionData.id, step),
    operation: "done",
    timestamp: Date.now().toString(),
    data: hash,
    sequenceNumber: safeSequenceNumber(sessionData),
  });
}

export async function readExchangeHash(
  repository: ILocalLogRepository,
  sessionId: string,
  step: RecoveryExchangeStep,
): Promise<string | undefined> {
  const row = await repository.readById(exchangeKey(sessionId, step));
  return row?.data || undefined;
}

export function safeSequenceNumber(sessionData: SessionData): number {
  const sequenceNumber = Number(sessionData.lastSequenceNumber);
  return Number.isSafeInteger(sequenceNumber) && sequenceNumber >= 0
    ? sequenceNumber
    : 0;
}

/**
 * The durable terminal-state row. Same key scheme as the forward flow's
 * `persistLogEntry`, numeric-ms timestamp like every production writer.
 */
export function buildTerminalStateLogEntry(sessionData: SessionData): LocalLog {
  return {
    sessionId: sessionData.id,
    type: TERMINAL_STATE_LOG_TYPE,
    key: getSatpLogKey(sessionData.id, TERMINAL_STATE_LOG_TYPE, "done"),
    operation: "done",
    timestamp: Date.now().toString(),
    data: safeStableStringify(sessionData) ?? "",
    sequenceNumber: safeSequenceNumber(sessionData),
  };
}

const SESSION_HOLD_TYPE = `${RECOVERY_LOG_TYPE_PREFIX}held`;

/**
 * Takes a session out of automatic recovery and rollback: sets it to ERROR
 * and records why, durably. Used when acting further could lose or duplicate
 * an asset (unknown ledger state, unconfirmed peer rollback, point of no
 * return). An operator resolves it.
 */
export async function holdSession(
  repository: ILocalLogRepository,
  session: SATPSession,
  reason: string,
): Promise<void> {
  const sessionData = sessionDataView(session);
  if (session.hasClientSessionData()) {
    session.getClientSessionData().state = State.ERROR;
  }
  if (session.hasServerSessionData()) {
    session.getServerSessionData().state = State.ERROR;
  }
  await repository.upsert({
    sessionId: sessionData.id,
    type: SESSION_HOLD_TYPE,
    key: getSatpLogKey(sessionData.id, SESSION_HOLD_TYPE, "done"),
    operation: "done",
    timestamp: Date.now().toString(),
    data: reason,
    sequenceNumber: safeSequenceNumber(sessionData),
  });
  await repository.upsert(buildTerminalStateLogEntry(sessionData));
}

/** The reason a session is held, or undefined when it is not. */
export async function readSessionHold(
  repository: ILocalLogRepository,
  sessionId: string,
): Promise<string | undefined> {
  const row = await repository.readById(
    getSatpLogKey(sessionId, SESSION_HOLD_TYPE, "done"),
  );
  return row?.data || undefined;
}

/** Ends a hold, once what it waited for has happened. */
export async function releaseSessionHold(
  repository: ILocalLogRepository,
  sessionData: SessionData,
): Promise<void> {
  if (!(await readSessionHold(repository, sessionData.id))) {
    return;
  }
  await repository.upsert({
    sessionId: sessionData.id,
    type: SESSION_HOLD_TYPE,
    key: getSatpLogKey(sessionData.id, SESSION_HOLD_TYPE, "done"),
    operation: "done",
    timestamp: Date.now().toString(),
    data: "",
    sequenceNumber: safeSequenceNumber(sessionData),
  });
}

/** Sets a concluded state on every view the session holds and persists it. */
export async function concludeSession(
  repository: ILocalLogRepository,
  session: SATPSession,
  state: State.RECOVERED | State.REJECTED,
): Promise<void> {
  await persistSessionState(repository, session, state);
}

/**
 * Puts a recovered session back into the forward flow: sets ONGOING on
 * every view the session holds and persists it, so that requests for it are
 * served again and a restart rebuilds it as running.
 */
export async function resumeSession(
  repository: ILocalLogRepository,
  session: SATPSession,
): Promise<void> {
  await persistSessionState(repository, session, State.ONGOING);
}

async function persistSessionState(
  repository: ILocalLogRepository,
  session: SATPSession,
  state: State,
): Promise<void> {
  if (session.hasClientSessionData()) {
    session.getClientSessionData().state = state;
  }
  if (session.hasServerSessionData()) {
    session.getServerSessionData().state = state;
  }
  await repository.upsert(buildTerminalStateLogEntry(sessionDataView(session)));
}

/** Each request the client sends, last first, with the response it awaits. */
const REQUESTS_LAST_FIRST: ReadonlyArray<[MessageType, MessageType]> = [
  [
    MessageType.COMMIT_TRANSFER_COMPLETE,
    MessageType.COMMIT_TRANSFER_COMPLETE_RESPONSE,
  ],
  [MessageType.COMMIT_FINAL, MessageType.ACK_COMMIT_FINAL],
  [MessageType.COMMIT_PREPARE, MessageType.COMMIT_READY],
  [MessageType.LOCK_ASSERT, MessageType.ASSERTION_RECEIPT],
  [
    MessageType.TRANSFER_COMMENCE_REQUEST,
    MessageType.TRANSFER_COMMENCE_RESPONSE,
  ],
  [MessageType.INIT_PROPOSAL, MessageType.INIT_RECEIPT],
  [
    MessageType.PRE_SATP_TRANSFER_REQUEST,
    MessageType.PRE_SATP_TRANSFER_RESPONSE,
  ],
  [MessageType.NEW_SESSION_REQUEST, MessageType.NEW_SESSION_RESPONSE],
];

/**
 * Where `SATPManager.transfer` takes up a resumed transfer on the client.
 * The client stores the requests it sends and not the responses, so it
 * sends its last stored request again, and the server answers it from its
 * own log or runs the step again. With no request stored, the transfer
 * starts from the new-session request.
 */
export function resumeEntryStage(sessionData: SessionData): MessageType {
  const stored = sessionData.satpMessages;
  if (stored?.stage0 && stored.stage1 && stored.stage2 && stored.stage3) {
    for (const [request, response] of REQUESTS_LAST_FIRST) {
      if (getMessageInSessionData(sessionData, request)) {
        return response;
      }
    }
  }
  return MessageType.NEW_SESSION_REQUEST;
}
