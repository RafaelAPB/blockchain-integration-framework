/**
 * @fileoverview
 * Utility functions for SATP protocol stage handlers and message processing.
 *
 * @description
 * This module provides common utility functions used across all SATP protocol stage handlers
 * for consistent message processing, session management, and protocol compliance validation.
 * These utilities ensure standardized handling of SATP message structures and session data
 * according to the IETF SATP Core v13 specification.
 *
 * **Core Utilities:**
 * - **Session ID Extraction**: Safe extraction of session identifiers from SATP messages
 * - **Message Validation**: Common validation logic for protocol message structures
 * - **Error Handling**: Standardized error reporting for handler operations
 *
 * **Usage Context:**
 * These utilities are used by all SATP stage handlers (Stage 0-3) to ensure consistent
 * message processing and session management across the entire cross-chain transfer workflow.
 * They provide a unified interface for common operations while maintaining protocol compliance.
 *
 * @example
 * Session ID extraction in stage handlers:
 * ```typescript
 * import { getSessionId } from './handler-utils';
 *
 * async function processMessage(request: SatpMessage) {
 *   try {
 *     const sessionId = getSessionId(request);
 *     const session = this.sessions.get(sessionId);
 *     // Process message with valid session
 *   } catch (error) {
 *     // Handle session ID extraction errors
 *   }
 * }
 * ```
 *
 * @since 0.0.3-beta
 * @see {@link https://www.ietf.org/archive/id/draft-ietf-satp-core-16.txt} SATP Core Specification
 * @see {@link SessionIdNotFoundError} for session validation error handling
 *
 * @author SATP Hermes Development Team
 * @copyright 2024 Hyperledger Foundation
 * @license Apache-2.0
 */

import {
  isMessage,
  type DescMessage,
  type MessageShape,
} from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { SessionIdNotFoundError } from "../errors/satp-handler-errors";
import { isReceivedProtocolTerminationError } from "../errors/satp-errors";
import type { ExecutionPointAdapterPayload } from "../../adapters/adapter-manager";
import type { StageExecutionStep } from "../../adapters/adapter-config";
import { SatpStageKey } from "../../generated/gateway-client/typescript-axios";
import { type Span, SpanStatusCode } from "@opentelemetry/api";
import {
  ErrorMessage,
  MessageType,
  RejectMessage,
  SessionAbortMessage,
} from "../../generated/proto/cacti/satp/v13/common/message_pb";
import {
  SessionData,
  State,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";
import { getHash } from "../../utils/gateway-utils";
import { SATPSession } from "../satp-session";
import { getMessageTypeName } from "../satp-utils";
import { getMessageHash, getMessageInSessionData } from "../session-utils";
import {
  handleIncomingProtocolRejectMessage,
  type IIncomingProtocolMessageResult,
} from "../stage-services/protocol-message-service";
import {
  ReceivedErrorMessageError,
  ReceivedRejectMessageError,
  ReceivedSessionAbortError,
} from "../errors/satp-errors";

/**
 * Safely extracts the session ID from a SATP protocol message.
 *
 * @description
 * Retrieves the session identifier from the common fields of SATP protocol messages,
 * ensuring proper validation and error handling for missing or invalid session IDs.
 * This function is used across all stage handlers to maintain consistent session
 * identification and tracking throughout the cross-chain transfer workflow.
 *
 * **Session ID Requirements:**
 * - Must be present in the message's common field structure
 * - Must be a valid non-empty string identifier
 * - Used for session lookup and message routing
 * - Critical for maintaining transfer state consistency
 *
 * **Protocol Compliance:**
 * According to the IETF SATP Core v13 specification, all protocol messages must
 * include a session identifier in their common message fields to enable proper
 * session management and message correlation across the transfer workflow.
 *
 * **Error Handling:**
 * Throws SessionIdNotFoundError if the session ID is missing, undefined, or empty,
 * providing clear error context for debugging and protocol compliance validation.
 *
 * @function getSessionId
 * @param {any} obj - SATP protocol message object containing common fields
 * @returns {string} The extracted session identifier
 * @throws {SessionIdNotFoundError} When session ID is missing or invalid
 *
 * @example
 * Basic session ID extraction:
 * ```typescript
 * const transferRequest = {
 *   common: {
 *     sessionId: 'satp-session-123-abc',
 *     messageType: MessageType.TRANSFER_COMMENCE_REQUEST,
 *     // ... other common fields
 *   },
 *   // ... message-specific fields
 * };
 *
 * try {
 *   const sessionId = getSessionId(transferRequest);
 *   console.log(`Processing session: ${sessionId}`);
 * } catch (error) {
 *   if (error instanceof SessionIdNotFoundError) {
 *     console.error('Invalid message: missing session ID');
 *   }
 * }
 * ```
 *
 * @example
 * Stage handler usage pattern:
 * ```typescript
 * class Stage1SATPHandler {
 *   async processTransferProposal(request: TransferProposalRequest) {
 *     const sessionId = getSessionId(request);
 *     const session = this.sessions.get(sessionId);
 *
 *     if (!session) {
 *       throw new SessionNotFoundError(`Session ${sessionId} not found`);
 *     }
 *
 *     // Continue with message processing
 *   }
 * }
 * ```
 *
 * @example
 * Error handling with logging:
 * ```typescript
 * function processIncomingMessage(message: any) {
 *   try {
 *     const sessionId = getSessionId(message);
 *     return processWithSession(sessionId, message);
 *   } catch (error) {
 *     if (error instanceof SessionIdNotFoundError) {
 *       logger.error('Message validation failed', {
 *         error: error.message,
 *         messageType: message.type,
 *         timestamp: Date.now()
 *       });
 *     }
 *     throw error;
 *   }
 * }
 * ```
 *
 * @since 0.0.3-beta
 * @see {@link SessionIdNotFoundError} for specific error type
 * @see {@link SATPHandler} for stage handler interface
 */
export function getSessionId(obj: any): string {
  if (!obj.common.sessionId) {
    throw new SessionIdNotFoundError("getSessionId");
  }
  return obj.common.sessionId;
}

/**
 * Builds an ExecutionPointAdapterPayload for adapter execution.
 *
 * @description
 * Constructs a standardized payload object containing all necessary context
 * for adapter hook execution during SATP protocol stages. This helper ensures
 * consistent payload creation across all stage handlers.
 *
 * **Payload Contents:**
 * - Stage identifier (STAGE0, STAGE1, STAGE2, STAGE3)
 * - Step tag identifying the specific protocol step
 * - Execution order (before, after, during, rollback)
 * - Session and gateway identifiers
 * - Optional context ID for transfer tracking
 * - Optional metadata and payload for adapter-specific data
 *
 * @function buildAdapterPayload
 * @param {Stage} stage - The SATP protocol stage (SatpStageKey.Stage0, SatpStageKey.Stage1, etc.)
 * @param {string} stepTag - The step identifier (e.g., "newSessionRequest", "checkNewSessionRequest")
 * @param {StageExecutionStep} stepOrder - Execution order: "before" | "after" | "during" | "rollback"
 * @param {SATPSession | undefined} session - The current SATP session
 * @param {string} gatewayId - The gateway identifier
 * @param {Record<string, unknown>} [metadata] - Optional metadata to pass to adapters (e.g., { operation, role })
 * @param {Record<string, unknown>} [payload] - Optional payload data to pass to adapters
 * @returns {ExecutionPointAdapterPayload | undefined} The constructed payload or undefined if session is invalid
 *
 * @example
 * ```typescript
 * const payload = buildAdapterPayload(
 *   SatpStageKey.Stage0,
 *   "newSessionRequest",
 *   "before",
 *   session,
 *   this.gatewayId,
 *   { operation: "newSession", role: "client" }
 * );
 * await this.executeAdapters(payload);
 * ```
 *
 * @since 0.0.3-beta
 */
export function buildAdapterPayload(
  stage: SatpStageKey,
  stepTag: string,
  stepOrder: StageExecutionStep,
  session: SATPSession | undefined,
  gatewayId: string,
  metadata?: Record<string, unknown>,
  payload?: Record<string, unknown>,
): ExecutionPointAdapterPayload | undefined {
  if (!session) {
    return undefined;
  }
  const sessionId = session.getSessionId();
  if (!sessionId) {
    return undefined;
  }
  const contextId = getContextIdSafe(session);
  return {
    stage,
    stepTag,
    stepOrder,
    order: stepOrder,
    sessionId,
    gatewayId,
    contextId,
    metadata,
    payload,
  };
}

/**
 * Apply cross-stage protocol message semantics before a normal stage message is
 * processed. This keeps reject/error/session-abort handling centralized and
 * ensures those message types short-circuit normal protocol flow.
 */
export function applyCrossStageProtocolMessage(
  sessionData: SessionData,
  message:
    | RejectMessage
    | ErrorMessage
    | SessionAbortMessage
    | { common?: { messageType?: number } },
): IIncomingProtocolMessageResult | undefined {
  if (!message || !message.common || message.common.messageType == undefined) {
    return undefined;
  }

  const result = handleIncomingProtocolRejectMessage(
    sessionData,
    message as RejectMessage | ErrorMessage | SessionAbortMessage,
  );

  if (result?.terminate || message.common.messageType === MessageType.ERROR) {
    const reason = result?.reason ?? "protocol cross-stage error message";
    switch (message.common.messageType) {
      case MessageType.INIT_REJECT:
        throw new ReceivedRejectMessageError(reason);
      case MessageType.ERROR:
        throw new ReceivedErrorMessageError(reason);
      case MessageType.SESSION_ABORT:
        throw new ReceivedSessionAbortError(reason);
      default:
        throw new Error(reason);
    }
  }

  return result;
}

/**
 * Shared high-level guard applied once per stage handler catch block,
 * mirroring the "session exists" check: if the inbound message was a
 * peer-originated reject/error/session-abort message, the session state
 * has already been updated by {@link applyCrossStageProtocolMessage}, so
 * this records the failure on the span and rethrows to abort the RPC call
 * without producing a peer-facing error response. Otherwise it is a no-op
 * and normal local-failure handling (setError + *ErrorResponse) continues.
 */
export function abortOnReceivedProtocolTermination(
  error: unknown,
  span: Span,
): void {
  if (!isReceivedProtocolTerminationError(error)) {
    return;
  }
  span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
  span.recordException(error);
  throw error;
}

/**
 * What a server does with a request for a step of the session that it has
 * received before. Core has no rule for this (draft-ietf-satp-core-16
 * §5.4.1 only says that messages are not idempotent), so a request that
 * arrives twice must never run a step, and its ledger action, twice.
 *
 * - The same request, already answered: the stored response is returned
 *   and nothing else happens. A client that lost a response, or was rebuilt
 *   from its log, sends its request again and gets the same answer.
 * - Never received: `undefined`; the caller processes the request.
 * - The same request, received and not answered, while the session is
 *   ONGOING and no delivery of it is being processed: `undefined`. The
 *   process that received it stopped during the step, and the session was
 *   rebuilt from its log. The step runs again; its ledger action checks the
 *   ledger before it acts (see `checkEarlierRun` in `ledger-actions.ts`).
 * - Anything else is refused with a ConnectRPC error and the session is not
 *   touched. `Unavailable` means "send again later": the session is being
 *   recovered, or was recovered and waits to be resumed, or the first
 *   delivery is still being processed. `FailedPrecondition` means "this
 *   will not be answered": a different message of the same type was
 *   received before, or the session has stopped since it received or
 *   answered the request.
 *
 * It is called before the handler's own processing, whose error path would
 * mark the session as failed.
 *
 * @param firstDeliveryRunning - whether this gateway is processing an
 * earlier delivery of the request now (see {@link StepsInFlight}).
 */
export function replayAnsweredRequest<ResponseDesc extends DescMessage>(
  session: SATPSession | undefined,
  request: unknown,
  requestType: MessageType,
  responseType: MessageType,
  responseSchema: ResponseDesc,
  firstDeliveryRunning: boolean,
): MessageShape<ResponseDesc> | undefined {
  if (!session?.hasServerSessionData()) {
    return undefined;
  }
  const sessionData = session.getServerSessionData();
  const refuse = (code: Code, why: string): ConnectError =>
    new ConnectError(
      `${getMessageTypeName(requestType)} for session ${sessionData.id}: ${why}`,
      code,
    );

  if (sessionData.state === State.RECOVERING) {
    throw refuse(Code.Unavailable, "the session is being recovered");
  }
  if (sessionData.state === State.RECOVERED) {
    throw refuse(
      Code.Unavailable,
      "the session was recovered and has not been resumed",
    );
  }
  const receivedHash = getMessageHash(sessionData, requestType);
  if (receivedHash === "") {
    return undefined;
  }
  if (getHash(request) !== receivedHash) {
    throw refuse(
      Code.FailedPrecondition,
      "a different message of this type was received before",
    );
  }
  const response = getMessageInSessionData(sessionData, responseType);
  if (!isMessage(response, responseSchema)) {
    if (firstDeliveryRunning) {
      throw refuse(Code.Unavailable, "received before and not answered yet");
    }
    if (sessionData.state === State.ONGOING) {
      return undefined;
    }
    throw refuse(
      Code.FailedPrecondition,
      `received before and not answered; the session is ${State[sessionData.state]}`,
    );
  }
  if (
    sessionData.state !== State.ONGOING &&
    sessionData.state !== State.COMPLETED
  ) {
    throw refuse(
      Code.FailedPrecondition,
      `answered before the session became ${State[sessionData.state]}`,
    );
  }
  return response;
}

/**
 * The steps a handler is processing now, keyed by session and request type.
 *
 * The set belongs to the handler, not to the session: a NewSession request
 * arrives before its session exists, and a gateway rebuilt after a crash
 * gets new handlers and so starts with an empty set. An unanswered request
 * that is not in the set was therefore received by a process that stopped.
 */
export class StepsInFlight {
  private readonly running = new Set<string>();

  /**
   * Answers a request: replays a stored response, refuses a repeated
   * request (see {@link replayAnsweredRequest}), or runs `step` while the
   * step is marked as running.
   */
  public async serve<ResponseDesc extends DescMessage>(
    sessionId: string,
    session: SATPSession | undefined,
    request: unknown,
    requestType: MessageType,
    responseType: MessageType,
    responseSchema: ResponseDesc,
    step: () => Promise<MessageShape<ResponseDesc>>,
  ): Promise<MessageShape<ResponseDesc>> {
    const key = `${sessionId}/${requestType}`;
    const running = this.running.has(key);
    const replayed = replayAnsweredRequest(
      session,
      request,
      requestType,
      responseType,
      responseSchema,
      running,
    );
    if (replayed !== undefined) {
      return replayed;
    }
    if (running) {
      throw new ConnectError(
        `${getMessageTypeName(requestType)} for session ${sessionId}: received before and not answered yet`,
        Code.Unavailable,
      );
    }
    if (sessionId === "") {
      return step();
    }
    this.running.add(key);
    try {
      return await step();
    } finally {
      this.running.delete(key);
    }
  }
}

/**
 * Safely extracts the transfer context ID from a session.
 *
 * @description
 * Attempts to retrieve the transferContextId from either server or client
 * session data, returning undefined if not available or on error.
 *
 * @function getContextIdSafe
 * @param {SATPSession} session - The SATP session to extract context ID from
 * @returns {string | undefined} The transfer context ID or undefined
 */
export function getContextIdSafe(session: SATPSession): string | undefined {
  try {
    if (session.hasServerSessionData()) {
      return session.getServerSessionData().transferContextId;
    }
  } catch {
    // ignore
  }
  try {
    if (session.hasClientSessionData()) {
      return session.getClientSessionData().transferContextId;
    }
  } catch {
    // ignore
  }
  return undefined;
}
