import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdConflictPolicy,
  WorkflowNotFoundError,
  type WorkflowClient,
} from "@temporalio/client";
import { RecoveryWorkflowLauncher } from "../../../../main/typescript/temporal/workflow-launcher";
import {
  WORKFLOW_SIGNAL,
  WORKFLOW_TYPE,
} from "../../../../main/typescript/temporal/workflow-ids";

const SESSION_ID = "session-1";

interface IStartCall {
  workflowType: string;
  workflowId: string;
  taskQueue: string;
  args: unknown[];
  workflowIdConflictPolicy?: unknown;
  signal?: string;
}

/** Stands in for the Temporal client: records calls, fails on request. */
function fakeTemporal() {
  const state = {
    started: [] as IStartCall[],
    signals: [] as { workflowId: string; name: string; payload: unknown }[],
    attachedTo: [] as string[],
    startError: undefined as Error | undefined,
    signalError: undefined as Error | undefined,
    result: (): Promise<void> => Promise.resolve(),
  };
  const handle = (workflowId: string) => ({
    workflowId,
    result: () => state.result(),
    signal: async (name: string, payload: unknown) => {
      if (state.signalError) {
        throw state.signalError;
      }
      state.signals.push({ workflowId, name, payload });
    },
  });
  const record = (workflowType: string, options: Record<string, unknown>) =>
    state.started.push({
      workflowType,
      workflowId: options.workflowId as string,
      taskQueue: options.taskQueue as string,
      args: options.args as unknown[],
      workflowIdConflictPolicy: options.workflowIdConflictPolicy,
      signal: options.signal as string | undefined,
    });
  const client = {
    start: async (workflowType: string, options: Record<string, unknown>) => {
      if (state.startError) {
        throw state.startError;
      }
      record(workflowType, options);
      return handle(options.workflowId as string);
    },
    signalWithStart: async (
      workflowType: string,
      options: Record<string, unknown>,
    ) => {
      record(workflowType, options);
      return handle(options.workflowId as string);
    },
    getHandle: (workflowId: string) => {
      state.attachedTo.push(workflowId);
      return handle(workflowId);
    },
  } as unknown as WorkflowClient;
  return { state, client };
}

function launcherFor(client: WorkflowClient, instanceId = "gateway-a") {
  return new RecoveryWorkflowLauncher({
    client,
    instanceId,
    taskQueue: `queue-${instanceId}`,
  });
}

describe("RecoveryWorkflowLauncher", () => {
  it("keeps the workflows of two gateways on one Temporal namespace apart", async () => {
    const { state, client } = fakeTemporal();

    await launcherFor(client, "gateway-a").runRecovery(SESSION_ID, 1_000);
    await launcherFor(client, "gateway-b").runRecovery(SESSION_ID, 1_000);

    const [a, b] = state.started;
    expect(a.workflowId).not.toBe(b.workflowId);
    expect(a.taskQueue).toBe("queue-gateway-a");
    expect(b.taskQueue).toBe("queue-gateway-b");
  });

  it("gives recovery, its responder and rollback of one session distinct ids", async () => {
    const { state, client } = fakeTemporal();
    const launcher = launcherFor(client);

    await launcher.runRecovery(SESSION_ID, 1_000);
    await launcher.startRecoveryResponder(SESSION_ID, "hash", 1, 1_000);
    await launcher.runRollback(SESSION_ID, 1_000);

    expect(new Set(state.started.map((call) => call.workflowId)).size).toBe(3);
  });

  it("attaches to the open run instead of failing when recovery is already running", async () => {
    const { state, client } = fakeTemporal();
    state.startError = new WorkflowExecutionAlreadyStartedError(
      "already started",
      "id",
      WORKFLOW_TYPE.RECOVERY,
    );

    await launcherFor(client).runRecovery(SESSION_ID, 1_000);

    expect(state.attachedTo).toHaveLength(1);
  });

  it("reports a recovery that failed, or could not be started", async () => {
    const failed = fakeTemporal();
    failed.state.result = () => Promise.reject(new Error("workflow failed"));
    await expect(
      launcherFor(failed.client).runRecovery(SESSION_ID, 1_000),
    ).rejects.toThrow("workflow failed");

    const unreachable = fakeTemporal();
    unreachable.state.startError = new Error("Temporal unreachable");
    await expect(
      launcherFor(unreachable.client).runRollback(SESSION_ID, 1_000),
    ).rejects.toThrow("Temporal unreachable");
    expect(unreachable.state.attachedTo).toEqual([]);
  });

  it("lets a new RECOVER supersede the exchange an earlier one started", async () => {
    const { state, client } = fakeTemporal();

    await launcherFor(client).startRecoveryResponder(
      SESSION_ID,
      "hash",
      4,
      500,
    );

    expect(state.started[0]).toMatchObject({
      workflowType: WORKFLOW_TYPE.RECOVERY_RESPONDER,
      args: [SESSION_ID, "hash", 4, 500],
      workflowIdConflictPolicy: WorkflowIdConflictPolicy.TERMINATE_EXISTING,
    });
  });

  it("delivers a peer ROLLBACK to the rollback already running for the session, or starts the responder", async () => {
    const { state, client } = fakeTemporal();
    const launcher = launcherFor(client);
    await launcher.runRollback(SESSION_ID, 1_000);

    await launcher.deliverPeerRollback({
      sessionId: SESSION_ID,
      hashRollbackMessage: "hash-of-rollback",
    });

    const [own, peer] = state.started;
    expect(peer.workflowId).toBe(own.workflowId);
    expect(peer.signal).toBe(WORKFLOW_SIGNAL.PEER_ROLLBACK);
    expect(peer.args).toEqual([
      SESSION_ID,
      { mode: "responder", hashRollbackMessage: "hash-of-rollback" },
    ]);
  });

  it("routes each message to the workflow that waits for it", async () => {
    const { state, client } = fakeTemporal();
    const launcher = launcherFor(client);
    await launcher.runRecovery(SESSION_ID, 1_000);
    await launcher.startRecoveryResponder(SESSION_ID, "hash", 1, 1_000);
    await launcher.runRollback(SESSION_ID, 1_000);
    const [recovery, responder, rollback] = state.started.map(
      (call) => call.workflowId,
    );

    await launcher.signalRecoverUpdate({
      sessionId: SESSION_ID,
      hashRecoverUpdateMessage: "h",
      entriesChanged: [],
    });
    await launcher.signalRecoverUpdateAck({
      sessionId: SESSION_ID,
      success: true,
      entriesChanged: [],
    });
    await launcher.signalRecoverSuccess({ sessionId: SESSION_ID });
    await launcher.signalRollbackAck({
      sessionId: SESSION_ID,
      success: true,
      failedActions: [],
    });

    expect(state.signals.map((s) => [s.workflowId, s.name])).toEqual([
      [recovery, WORKFLOW_SIGNAL.RECOVER_UPDATE],
      [responder, WORKFLOW_SIGNAL.RECOVER_UPDATE_ACK],
      [recovery, WORKFLOW_SIGNAL.RECOVER_SUCCESS],
      [rollback, WORKFLOW_SIGNAL.ROLLBACK_ACK],
    ]);
  });

  it("treats a message for a workflow that already ended as delivered", async () => {
    const { state, client } = fakeTemporal();
    state.signalError = new WorkflowNotFoundError("gone", "id", undefined);

    await expect(
      launcherFor(client).signalRecoverSuccess({ sessionId: SESSION_ID }),
    ).resolves.toBeUndefined();
  });

  it("fails the delivery when Temporal cannot take the message, so the sender retries", async () => {
    const { state, client } = fakeTemporal();
    state.signalError = new Error("Temporal unreachable");

    await expect(
      launcherFor(client).signalRollbackAck({
        sessionId: SESSION_ID,
        success: true,
        failedActions: [],
      }),
    ).rejects.toThrow("Temporal unreachable");
  });
});
