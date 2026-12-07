import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
  type WorkflowClient,
  type WorkflowHandle,
} from "@temporalio/client";
import {
  crashRecoveryWorkflowId,
  recoveryResponderWorkflowId,
  rollbackWorkflowId,
  WORKFLOW_SIGNAL,
  WORKFLOW_TYPE,
  type IPeerRollbackSignal,
  type IRecoverSuccessSignal,
  type IRecoverUpdateAckSignal,
  type IRecoverUpdateSignal,
  type IRollbackAckSignal,
  type IRollbackWorkflowOptions,
} from "./workflow-ids";

/**
 * How the gateway reaches its recovery and rollback workflows. The crash
 * manager starts them; the crash handler passes accepted messages on to
 * them as signals.
 */
export interface IRecoveryWorkflows {
  /** Runs recovery for a session this gateway crashed in; resolves when it ends. */
  runRecovery(sessionId: string, timeoutMs: number): Promise<void>;
  /** Runs a rollback this gateway initiates; resolves when it ends. */
  runRollback(sessionId: string, ackTimeoutMs: number): Promise<void>;
  /** A RECOVER was accepted: start answering it. */
  startRecoveryResponder(
    sessionId: string,
    hashRecoverMessage: string,
    fromSequenceNumber: number,
    timeoutMs: number,
  ): Promise<void>;
  /** A ROLLBACK was accepted: roll back here and answer it. */
  deliverPeerRollback(signal: IPeerRollbackSignal): Promise<void>;
  signalRecoverUpdate(signal: IRecoverUpdateSignal): Promise<void>;
  signalRecoverUpdateAck(signal: IRecoverUpdateAckSignal): Promise<void>;
  signalRecoverSuccess(signal: IRecoverSuccessSignal): Promise<void>;
  signalRollbackAck(signal: IRollbackAckSignal): Promise<void>;
}

export interface IRecoveryWorkflowLauncherOptions {
  client: WorkflowClient;
  /** Scopes every workflow id to this gateway. */
  instanceId: string;
  /** The queue this gateway's worker polls. */
  taskQueue: string;
}

export class RecoveryWorkflowLauncher implements IRecoveryWorkflows {
  constructor(private readonly options: IRecoveryWorkflowLauncherOptions) {}

  public async runRecovery(
    sessionId: string,
    timeoutMs: number,
  ): Promise<void> {
    await this.startOrAttach(
      WORKFLOW_TYPE.RECOVERY,
      crashRecoveryWorkflowId(this.options.instanceId, sessionId),
      [sessionId, timeoutMs],
    ).then((handle) => handle.result());
  }

  public async runRollback(
    sessionId: string,
    ackTimeoutMs: number,
  ): Promise<void> {
    const options: IRollbackWorkflowOptions = {
      mode: "initiator",
      ackTimeoutMs,
    };
    await this.startOrAttach(
      WORKFLOW_TYPE.ROLLBACK,
      rollbackWorkflowId(this.options.instanceId, sessionId),
      [sessionId, options],
    ).then((handle) => handle.result());
  }

  public async startRecoveryResponder(
    sessionId: string,
    hashRecoverMessage: string,
    fromSequenceNumber: number,
    timeoutMs: number,
  ): Promise<void> {
    await this.options.client.start(WORKFLOW_TYPE.RECOVERY_RESPONDER, {
      workflowId: recoveryResponderWorkflowId(
        this.options.instanceId,
        sessionId,
      ),
      taskQueue: this.options.taskQueue,
      args: [sessionId, hashRecoverMessage, fromSequenceNumber, timeoutMs],
      workflowIdReusePolicy:
        WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
      // A new RECOVER supersedes the exchange an earlier one started.
      workflowIdConflictPolicy: WorkflowIdConflictPolicy.TERMINATE_EXISTING,
    });
  }

  public async deliverPeerRollback(signal: IPeerRollbackSignal): Promise<void> {
    const options: IRollbackWorkflowOptions = {
      mode: "responder",
      hashRollbackMessage: signal.hashRollbackMessage,
    };
    // Starts the responder, or reaches this gateway's own rollback if it is
    // already running (both gateways initiated).
    await this.options.client.signalWithStart(WORKFLOW_TYPE.ROLLBACK, {
      workflowId: rollbackWorkflowId(this.options.instanceId, signal.sessionId),
      taskQueue: this.options.taskQueue,
      args: [signal.sessionId, options],
      signal: WORKFLOW_SIGNAL.PEER_ROLLBACK,
      signalArgs: [signal],
      workflowIdReusePolicy:
        WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
    });
  }

  public signalRecoverUpdate(signal: IRecoverUpdateSignal): Promise<void> {
    return this.signal(
      crashRecoveryWorkflowId(this.options.instanceId, signal.sessionId),
      WORKFLOW_SIGNAL.RECOVER_UPDATE,
      signal,
    );
  }

  public signalRecoverUpdateAck(
    signal: IRecoverUpdateAckSignal,
  ): Promise<void> {
    return this.signal(
      recoveryResponderWorkflowId(this.options.instanceId, signal.sessionId),
      WORKFLOW_SIGNAL.RECOVER_UPDATE_ACK,
      signal,
    );
  }

  public signalRecoverSuccess(signal: IRecoverSuccessSignal): Promise<void> {
    return this.signal(
      crashRecoveryWorkflowId(this.options.instanceId, signal.sessionId),
      WORKFLOW_SIGNAL.RECOVER_SUCCESS,
      signal,
    );
  }

  public signalRollbackAck(signal: IRollbackAckSignal): Promise<void> {
    return this.signal(
      rollbackWorkflowId(this.options.instanceId, signal.sessionId),
      WORKFLOW_SIGNAL.ROLLBACK_ACK,
      signal,
    );
  }

  // ALLOW_DUPLICATE lets a session that crashes again start a fresh run
  // after a closed one, so "already started" can only mean an open run,
  // which is attached to rather than duplicated.
  private async startOrAttach(
    workflowType: string,
    workflowId: string,
    args: unknown[],
  ): Promise<WorkflowHandle> {
    try {
      return await this.options.client.start(workflowType, {
        workflowId,
        taskQueue: this.options.taskQueue,
        args,
        workflowIdReusePolicy:
          WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
      });
    } catch (err) {
      if (err instanceof WorkflowExecutionAlreadyStartedError) {
        return this.options.client.getHandle(workflowId);
      }
      throw err;
    }
  }

  // A workflow that is gone has already concluded its exchange, so a late or
  // repeated message for it is not an error. Anything else is, and fails
  // the RPC so the sender retries.
  private async signal(
    workflowId: string,
    signalName: string,
    payload: unknown,
  ): Promise<void> {
    try {
      await this.options.client
        .getHandle(workflowId)
        .signal(signalName, payload);
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) {
        return;
      }
      throw err;
    }
  }
}
