/**
 * Runs the real recovery and rollback workflow functions in the test
 * process, without a Temporal server.
 *
 * `workflowRuntimeMock` stands in for `@temporalio/workflow` (use it with
 * `jest.mock`): activities are called directly, signals are delivered to the
 * handlers a run registered, and `condition` polls. What this does NOT give
 * is Temporal itself: no activity retries, no durability across a process
 * restart, no determinism checks. It verifies the order of messages and
 * the decisions the workflows take.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { ApplicationFailure } from "@temporalio/activity";
import type { IRecoveryWorkflows } from "../../../../main/typescript/temporal/workflow-launcher";
import {
  WORKFLOW_SIGNAL,
  type IPeerRollbackSignal,
  type IRecoverSuccessSignal,
  type IRecoverUpdateAckSignal,
  type IRecoverUpdateSignal,
  type IRollbackAckSignal,
} from "../../../../main/typescript/temporal/workflow-ids";

type Activities = Record<string, (...args: never[]) => Promise<unknown>>;

interface IRun {
  activities: Activities;
  handlers: Map<string, (payload: unknown) => void>;
  /** Signals that arrived before a handler was registered. */
  buffered: Map<string, unknown[]>;
  open: boolean;
  terminated: boolean;
  result: Promise<void>;
}

const currentRun = new AsyncLocalStorage<IRun>();

// Every workflow API call goes through here, so a superseded run stops at
// its next step, as a terminated Temporal workflow would.
function run(): IRun {
  const store = currentRun.getStore();
  if (!store) {
    throw new Error("workflow API used outside an in-process workflow run");
  }
  if (store.terminated) {
    throw new Error("workflow run was terminated");
  }
  return store;
}

export const workflowRuntimeMock = {
  ApplicationFailure,
  proxyActivities: () =>
    new Proxy(
      {},
      {
        get:
          (_target, name: string) =>
          (...args: unknown[]) =>
            run().activities[name](...(args as never[])),
      },
    ),
  defineSignal: (name: string) => ({ type: "signal", name }),
  defineQuery: (name: string) => ({ type: "query", name }),
  setHandler: (
    definition: { type: string; name: string },
    handler: (payload: unknown) => void,
  ) => {
    if (definition.type !== "signal") {
      return;
    }
    const active = run();
    active.handlers.set(definition.name, handler);
    for (const payload of active.buffered.get(definition.name) ?? []) {
      handler(payload);
    }
    active.buffered.delete(definition.name);
  },
  condition: async (predicate: () => boolean, timeoutMs?: number) => {
    const deadline =
      timeoutMs === undefined
        ? Number.POSITIVE_INFINITY
        : Date.now() + timeoutMs;
    while (!predicate()) {
      run();
      if (Date.now() >= deadline) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return true;
  },
  sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
};

// Loaded lazily: the workflow modules must be required after jest.mock has
// replaced @temporalio/workflow.
function workflows(): typeof import("../../../../main/typescript/temporal/workflows/satp-transfer-workflow") {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("../../../../main/typescript/temporal/workflows/satp-transfer-workflow");
}

/** `IRecoveryWorkflows` backed by in-process runs of the real workflows. */
export class InProcessWorkflows implements IRecoveryWorkflows {
  private readonly runs = new Map<string, IRun>();
  /** Outcome of every run that ended, by run key, for assertions. */
  public readonly ended: Array<{ key: string; error?: unknown }> = [];

  constructor(private readonly activities: () => Activities) {}

  public runRecovery(sessionId: string, timeoutMs: number): Promise<void> {
    return this.startOrAttach(`recovery:${sessionId}`, () =>
      workflows().crashRecoveryChildWorkflow(sessionId, timeoutMs),
    ).result;
  }

  public runRollback(sessionId: string, ackTimeoutMs: number): Promise<void> {
    return this.startOrAttach(`rollback:${sessionId}`, () =>
      workflows().rollbackWorkflow(sessionId, {
        mode: "initiator",
        ackTimeoutMs,
      }),
    ).result;
  }

  public async startRecoveryResponder(
    sessionId: string,
    hashRecoverMessage: string,
    fromSequenceNumber: number,
    timeoutMs: number,
  ): Promise<void> {
    const key = `responder:${sessionId}`;
    const previous = this.runs.get(key);
    if (previous) {
      previous.open = false;
      previous.terminated = true;
    }
    this.start(key, () =>
      workflows().recoveryResponderWorkflow(
        sessionId,
        hashRecoverMessage,
        fromSequenceNumber,
        timeoutMs,
      ),
    );
  }

  public async deliverPeerRollback(signal: IPeerRollbackSignal): Promise<void> {
    const key = `rollback:${signal.sessionId}`;
    const existing = this.runs.get(key);
    if (existing?.open) {
      this.deliver(existing, WORKFLOW_SIGNAL.PEER_ROLLBACK, signal);
      return;
    }
    this.start(key, () =>
      workflows().rollbackWorkflow(signal.sessionId, {
        mode: "responder",
        hashRollbackMessage: signal.hashRollbackMessage,
      }),
    );
  }

  public async signalRecoverUpdate(
    signal: IRecoverUpdateSignal,
  ): Promise<void> {
    this.signal(
      `recovery:${signal.sessionId}`,
      WORKFLOW_SIGNAL.RECOVER_UPDATE,
      signal,
    );
  }

  public async signalRecoverUpdateAck(
    signal: IRecoverUpdateAckSignal,
  ): Promise<void> {
    this.signal(
      `responder:${signal.sessionId}`,
      WORKFLOW_SIGNAL.RECOVER_UPDATE_ACK,
      signal,
    );
  }

  public async signalRecoverSuccess(
    signal: IRecoverSuccessSignal,
  ): Promise<void> {
    this.signal(
      `recovery:${signal.sessionId}`,
      WORKFLOW_SIGNAL.RECOVER_SUCCESS,
      signal,
    );
  }

  public async signalRollbackAck(signal: IRollbackAckSignal): Promise<void> {
    this.signal(
      `rollback:${signal.sessionId}`,
      WORKFLOW_SIGNAL.ROLLBACK_ACK,
      signal,
    );
  }

  /** Resolves when every run started so far has ended. */
  public async settled(): Promise<void> {
    let seen = -1;
    while (seen !== this.ended.length) {
      seen = this.ended.length;
      await Promise.all(
        [...this.runs.values()].map((r) => r.result.catch(() => undefined)),
      );
    }
  }

  private startOrAttach(key: string, body: () => Promise<void>): IRun {
    const existing = this.runs.get(key);
    return existing?.open ? existing : this.start(key, body);
  }

  private start(key: string, body: () => Promise<void>): IRun {
    const created: IRun = {
      activities: this.activities(),
      handlers: new Map(),
      buffered: new Map(),
      open: true,
      terminated: false,
      result: Promise.resolve(),
    };
    created.result = currentRun.run(created, body).then(
      () => {
        created.open = false;
        this.ended.push({ key });
      },
      (error: unknown) => {
        created.open = false;
        this.ended.push({ key, error });
        throw error;
      },
    );
    // The caller decides whether to await the result; an unobserved
    // failure must not become an unhandled rejection.
    created.result.catch(() => undefined);
    this.runs.set(key, created);
    return created;
  }

  private signal(key: string, name: string, payload: unknown): void {
    const target = this.runs.get(key);
    if (target?.open) {
      this.deliver(target, name, payload);
    }
  }

  private deliver(target: IRun, name: string, payload: unknown): void {
    const handler = target.handlers.get(name);
    if (handler) {
      handler(payload);
      return;
    }
    target.buffered.set(name, [...(target.buffered.get(name) ?? []), payload]);
  }
}
