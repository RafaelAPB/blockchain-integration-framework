import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import { context, SpanStatusCode } from "@opentelemetry/api";
import {
  CrashRecoveryService,
  type RecoverRequest,
  type RecoverResponse,
  type RecoverSuccessRequest,
  type RecoverSuccessResponse,
  type RecoverUpdateAckRequest,
  type RecoverUpdateAckResponse,
  type RecoverUpdateRequest,
  type RecoverUpdateResponse,
  type RollbackAckRequest,
  type RollbackAckResponse,
  type RollbackRequest,
  type RollbackResponse,
} from "../../generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import type { MonitorService } from "../../services/monitoring/monitor";
import type { IRecoveryWorkflows } from "../../temporal/workflow-launcher";
import { type SATPHandler, SATPHandlerType } from "../../types/satp-protocol";
import { SATPInternalError } from "../errors/satp-errors";
import { SignatureVerificationError } from "../errors/satp-service-errors";
import type { SATPLogger as Logger } from "../satp-logger";
import type { CrashRecoveryServerService } from "./server-service";

const STATUS_TO_CONNECT_CODE: Record<number, Code> = {
  400: Code.InvalidArgument,
  404: Code.NotFound,
  409: Code.FailedPrecondition,
  // The session was rolled back here; the peer rolls back instead of retrying.
  410: Code.Aborted,
  501: Code.Unimplemented,
};

/**
 * Turns a failure into the ConnectRPC error the peer sees. Refusals carry a
 * code the peer can act on; a failure to reach Temporal is `Unavailable`,
 * which the peer's activity retries.
 */
export function toConnectError(error: unknown): ConnectError {
  if (error instanceof ConnectError) {
    return error;
  }
  if (error instanceof SignatureVerificationError) {
    return new ConnectError(error.message, Code.Unauthenticated);
  }
  if (error instanceof SATPInternalError) {
    return new ConnectError(
      error.message,
      STATUS_TO_CONNECT_CODE[error.code] ?? Code.Internal,
    );
  }
  return new ConnectError(String(error), Code.Unavailable);
}

/**
 * ConnectRPC entry point of the crash-recovery service
 * (draft-belchior-satp-gateway-recovery-06 §5.3).
 *
 * Each RPC is validated by the server service and then passed on to this
 * gateway's Temporal workflows, which do the work. The receipt is returned
 * only after that hand-over succeeded, so a peer that holds a receipt knows
 * the message will be acted on.
 */
export class CrashRecoveryHandler implements SATPHandler {
  constructor(
    private readonly serverService: CrashRecoveryServerService,
    private readonly workflows: IRecoveryWorkflows,
    private readonly log: Logger,
    private readonly monitorService: MonitorService,
  ) {
    this.log.trace(`Initialized ${CrashRecoveryHandler.name}`);
  }

  public getHandlerIdentifier(): SATPHandlerType {
    return SATPHandlerType.CRASH;
  }

  public getHandlerSessions(): string[] {
    return [];
  }

  public getStage(): string {
    return "crash";
  }

  public async recover(req: RecoverRequest): Promise<RecoverResponse> {
    return this.handle("recover", async () => {
      const accepted = await this.serverService.handleRecover(req);
      await this.workflows.startRecoveryResponder(
        req.sessionId,
        accepted.hashRecoverMessage,
        accepted.fromSequenceNumber,
        accepted.timeoutMs,
      );
      return accepted.response;
    });
  }

  public async recoverUpdate(
    req: RecoverUpdateRequest,
  ): Promise<RecoverUpdateResponse> {
    return this.handle("recoverUpdate", async () => {
      const accepted = await this.serverService.handleRecoverUpdate(req);
      await this.workflows.signalRecoverUpdate({
        sessionId: req.sessionId,
        hashRecoverUpdateMessage: accepted.hashRecoverUpdateMessage,
        entriesChanged: accepted.entriesChanged,
      });
      return accepted.response;
    });
  }

  public async recoverUpdateAck(
    req: RecoverUpdateAckRequest,
  ): Promise<RecoverUpdateAckResponse> {
    return this.handle("recoverUpdateAck", async () => {
      const response = await this.serverService.handleRecoverUpdateAck(req);
      await this.workflows.signalRecoverUpdateAck({
        sessionId: req.sessionId,
        success: req.success,
        entriesChanged: [...req.entriesChanged],
      });
      return response;
    });
  }

  public async recoverSuccess(
    req: RecoverSuccessRequest,
  ): Promise<RecoverSuccessResponse> {
    return this.handle("recoverSuccess", async () => {
      const response = await this.serverService.handleRecoverSuccess(req);
      await this.workflows.signalRecoverSuccess({ sessionId: req.sessionId });
      return response;
    });
  }

  public async rollback(req: RollbackRequest): Promise<RollbackResponse> {
    return this.handle("rollback", async () => {
      const accepted = await this.serverService.handleRollback(req);
      await this.workflows.deliverPeerRollback({
        sessionId: req.sessionId,
        hashRollbackMessage: accepted.hashRollbackMessage,
      });
      return accepted.response;
    });
  }

  public async rollbackAck(
    req: RollbackAckRequest,
  ): Promise<RollbackAckResponse> {
    return this.handle("rollbackAck", async () => {
      const response = await this.serverService.handleRollbackAck(req);
      await this.workflows.signalRollbackAck({
        sessionId: req.sessionId,
        success: req.success,
        failedActions: [...req.failedActions],
      });
      return response;
    });
  }

  public setupRouter(router: ConnectRouter): void {
    router.service(CrashRecoveryService, {
      recover: (req) => this.recover(req),
      recoverUpdate: (req) => this.recoverUpdate(req),
      recoverUpdateAck: (req) => this.recoverUpdateAck(req),
      recoverSuccess: (req) => this.recoverSuccess(req),
      rollback: (req) => this.rollback(req),
      rollbackAck: (req) => this.rollbackAck(req),
    });
    this.log.info("Router setup completed for CrashRecoveryHandler");
  }

  private handle<T>(rpc: string, fn: () => Promise<T>): Promise<T> {
    const fnTag = `${CrashRecoveryHandler.name}#${rpc}`;
    const { span, context: ctx } = this.monitorService.startSpan(fnTag);
    return context.with(ctx, async () => {
      try {
        return await fn();
      } catch (error) {
        this.log.error(`${fnTag} ${error}`);
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
        span.recordException(error);
        throw toConnectError(error);
      } finally {
        span.end();
      }
    });
  }
}
