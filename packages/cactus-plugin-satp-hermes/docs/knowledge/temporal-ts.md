# Temporal in SATP Hermes

How the gateway uses the Temporal TypeScript SDK. Temporal runs crash
recovery and rollback, and nothing else.

| | |
|---|---|
| SDK | `@temporalio/activity`, `client`, `worker` and `workflow` 1.23.0; `@temporalio/testing` 1.23.0 in tests |
| Server in the compose file | `temporalio/auto-setup:1.27.0`, with the web UI `temporalio/ui:2.34.0` on port 8080 (`docker-compose-satp.yml`) |
| Protocol | `draft-belchior-satp-gateway-recovery-06`, on the SATP v13 code base (`draft-ietf-satp-core-16`) |
| SDK documentation | [docs.temporal.io/develop/typescript](https://docs.temporal.io/develop/typescript/) |

Related:

- [integration-architecture.md](./integration-architecture.md): what the
  workflows and activities do for the protocol.
- [ietf-crash-recovery.md](./ietf-crash-recovery.md): the draft.
- [Workflows and activities](../temporal/workflows-and-activities.md) and
  the [deployment guide](../temporal/deployment-guide.md).

Source paths are relative to
[`src/main/typescript/`](../../src/main/typescript/).

## 1. What Temporal is used for

| Used for | How |
|---|---|
| Waiting for the counterparty's answer, with a deadline | A workflow waits on a signal with `condition(..., timeoutMs)` |
| Retrying a send that failed in transit | Activity retry policy |
| One recovery and one rollback per session and gateway | Workflow ids derived from the gateway instance and the session |
| A record of each exchange that an operator can inspect | Workflow history, and one state query per workflow |

Not used for:

- the forward transfer. Stages 0 to 3 run in `SATPManager` and the stage
  handlers;
- detecting a crash. `CrashManager` does that on an in-process timer;
- carrying messages between gateways. They use ConnectRPC on `/crash`;
- storing log entries. Signals carry hashes, never entries.

## 2. The parts

```mermaid
graph TB
  subgraph GatewayCode["Gateway process: code that calls Temporal"]
    C["<b>WorkflowClient</b><br/>CrashManager starts workflows<br/>CrashRecoveryHandler signals them"]
  end

  subgraph TemporalServer["Temporal service"]
    TS["<b>Frontend</b><br/>gRPC at TEMPORAL_ADDRESS"]
    DB[("<b>Persistence</b><br/>event history")]
    TQ["<b>Task queue</b><br/>one per gateway instance"]
  end

  subgraph WorkerProcess["Gateway process: Temporal worker"]
    W["<b>Worker</b><br/>long-polls the task queue"]
    WF["<b>Workflow sandbox</b><br/>deterministic code<br/>recovery, responder, rollback"]
    AE["<b>Activities</b><br/>normal Node.js, I/O allowed<br/>makeCrashRecoveryActivities"]
  end

  subgraph ExternalSystems["What the activities reach"]
    PEER["<b>Counterparty gateway</b><br/>CrashRecoveryService on /crash"]
    LEDGER["<b>Own ledger</b><br/>through the bridge"]
    LOG[("<b>Local log</b><br/>Knex repository")]
  end

  C -->|"start, signal"| TS
  TS <-->|"persist events"| DB
  TS -->|"dispatch tasks"| TQ
  W -->|"long-poll"| TQ
  W --> WF
  W --> AE
  WF -->|"schedules"| AE
  AE -->|"ConnectRPC"| PEER
  AE -->|"read, unlock, burn, unwrap"| LEDGER
  AE -->|"read and write rows"| LOG

  classDef clientNode fill:#22c55e,stroke:#16a34a,stroke-width:3px,color:#ffffff,rx:10,ry:10
  classDef serverNode fill:#4ade80,stroke:#22c55e,stroke-width:3px,color:#065f46,rx:10,ry:10
  classDef workerNode fill:#86efac,stroke:#4ade80,stroke-width:3px,color:#065f46,rx:10,ry:10
  classDef externalNode fill:#bbf7d0,stroke:#86efac,stroke-width:3px,color:#065f46,rx:10,ry:10

  class C clientNode
  class TS,DB,TQ serverNode
  class W,WF,AE workerNode
  class PEER,LEDGER,LOG externalNode
```

| Part | In the gateway | Source |
|---|---|---|
| Client | `RecoveryWorkflowLauncher`, used by `CrashManager` and `CrashRecoveryHandler` | `temporal/workflow-launcher.ts` |
| Worker | `createSatpTemporalWorker`, started by `CrashManager.startTemporalWorker()` | `temporal/worker.ts` |
| Workflows | Three types, exported from one bundle root | `temporal/workflows/` |
| Activities | One factory, `makeCrashRecoveryActivities` | `temporal/activities/crash-recovery-activities.ts` |
| Names | Workflow types, ids, signal names, failure types | `temporal/workflow-ids.ts` |

The worker runs inside the gateway process. Activities call the gateway's
own services, so they need its sessions, log repository, signer, rollback
strategies and channels. The factory receives these as arguments.

## 3. Configuration

| Setting | Taken from | Default |
|---|---|---|
| Frontend address | Gateway config `temporalAddress`, else `TEMPORAL_ADDRESS` | None when started through the CLI, which refuses to start without one. A gateway built in code falls back to `localhost:7233`. |
| Namespace | Gateway config `temporalNamespace`, else `TEMPORAL_NAMESPACE` | `satp`. The compose file has the server register it (`DEFAULT_NAMESPACE`) |
| Task queue | `TEMPORAL_TASK_QUEUE`, with `-<instanceId>` appended | `satp-crash-recovery-<instanceId>` |
| TLS to Temporal | `TEMPORAL_TLS_CERT_PATH` and `TEMPORAL_TLS_KEY_PATH`, optionally `TEMPORAL_TLS_CA_CERT_PATH` | Plain text |
| Tries to reach Temporal at startup | `CrashManager` options `temporalConnectAttempts`, `temporalConnectRetryMs` | 5 tries, 2 s apart |

If Temporal cannot be reached after those tries, the gateway does not
start.

The installed SDK ships prebuilt native code for glibc Linux, macOS and
Windows, on x64 and arm64 where the platform has both. There is no musl
build, so an Alpine image does not work as is.

## 4. Workflows

| Type | Runs on | Workflow id | Started by |
|---|---|---|---|
| `crashRecoveryChildWorkflow` | The gateway that crashed | `crash-recovery-<instanceId>-<sessionId>` | `CrashManager`, for a session rebuilt after a restart |
| `recoveryResponderWorkflow` | The gateway that did not crash | `recovery-responder-<instanceId>-<sessionId>` | `CrashRecoveryHandler`, when it accepts RECOVER |
| `rollbackWorkflow` | Either gateway | `rollback-<instanceId>-<sessionId>` | `CrashManager` as initiator, or `CrashRecoveryHandler` as responder when it accepts ROLLBACK |

`crashRecoveryChildWorkflow` is not a child workflow. The name is kept from
an earlier design.

Ids are opaque. Build them with the helpers in `temporal/workflow-ids.ts`
and never parse them.

How a start behaves when a run with the same id exists:

| Start | Reuse and conflict policy | Effect |
|---|---|---|
| Recovery, rollback as initiator | Allow duplicate. On "already started", attach to the open run | A session that crashes again gets a fresh run after a closed one. An open run is never duplicated. |
| Responder | Allow duplicate, terminate existing | A new RECOVER replaces the exchange an earlier one started. |
| Rollback as responder | `signalWithStart`, allow duplicate | Starts the workflow, or delivers the ROLLBACK to this gateway's own rollback if it is already running. |

Workflows are started by type name, not by importing the function, so the
workflow modules are loaded only in the worker's sandbox. The worker
bundles `temporal/workflows/satp-transfer-workflow.ts`, which re-exports
the three workflows and contains no logic. Temporal can only start a
workflow that the bundle root exports.

How a workflow ends in failure. Each is an `ApplicationFailure` that is not
retried, with a type that names the reason:

| Workflow | Failure type | When |
|---|---|---|
| Recovery | `RecoverUpdateTimeout` | No RECOVER-UPDATE within the wait |
| Recovery | `RecoverSuccessTimeout` | No RECOVER-SUCCESS within the wait |
| Recovery | `PeerRolledBack`, from the activity | RECOVER was refused: the counterparty rolled back or holds the session |
| Responder | `RecoverUpdateAckTimeout` | No RECOVER-UPDATE-ACK within the wait |
| Responder | `RecoverUpdateRejected` | The ack reported that the log diff could not be applied |
| Rollback | `LocalRollbackIncomplete` | This gateway's rollback did not complete |
| Rollback | `PeerRollbackUnconfirmed` | No ROLLBACK-ACK after three sends |
| Rollback | `CounterpartyRollbackFailed` | The ack reported a failed rollback |

`CrashManager` reads the type through the chain of causes of the error it
gets from the client. It acts on `PeerRolledBack` only: it stops retrying
recovery and rolls back.

## 5. Signals and queries

A message arrives at `CrashRecoveryHandler`, is validated, and is then
passed to the workflow as a signal. The RPC receipt is returned after that.

| Signal | To | Sent when | Carries |
|---|---|---|---|
| `recoverUpdate` | Recovery | RECOVER-UPDATE was accepted and its entries stored | Session id, hash of the message, payload hashes of the stored entries |
| `recoverSuccess` | Recovery | RECOVER-SUCCESS was accepted | Session id |
| `recoverUpdateAck` | Responder | RECOVER-UPDATE-ACK was accepted | Session id, `success`, entries changed |
| `peerRollback` | Rollback | ROLLBACK was accepted | Session id, hash of the message |
| `rollbackAck` | Rollback | ROLLBACK-ACK was accepted | Session id, `success`, failed actions |

A signal for a workflow that no longer exists is dropped: that exchange has
concluded, so a late or repeated message is not an error. Any other failure
to signal fails the RPC, and the sender's activity retries.

| Query | On | Values |
|---|---|---|
| `sessionState` | Recovery | `RECOVERING`, `WAITING_RECOVER_UPDATE`, `SENDING_UPDATE_ACK`, `WAITING_RECOVER_SUCCESS`, `RECOVERED`, `TIMED_OUT` |
| `sessionState` | Responder | `SENDING_RECOVER_UPDATE`, `WAITING_RECOVER_UPDATE_ACK`, `SENDING_RECOVER_SUCCESS`, `RECOVERY_CONFIRMED`, `UPDATE_REJECTED`, `TIMED_OUT` |
| `rollbackState` | Rollback | `ROLLING_BACK`, `SENDING_ROLLBACK`, `WAITING_ROLLBACK_ACK`, `SENDING_ROLLBACK_ACK`, `ROLLED_BACK`, `LOCAL_ROLLBACK_INCOMPLETE`, `PEER_ROLLBACK_UNCONFIRMED`, `PEER_ROLLBACK_FAILED` |

The queries are for inspection, from the web UI or the `temporal` CLI. The
gateway does not call them.

## 6. Activities

| Activity | What it does | Timeout, attempts |
|---|---|---|
| `sendRecoverActivity` | Builds and signs RECOVER, stores its hash, sends it, verifies the receipt | 2 min, 3 |
| `pushRecoverUpdateActivity` | Reads this gateway's rows from the reported sequence number, sends them in RECOVER-UPDATE | 2 min, 3 |
| `sendRecoverUpdateAckActivity` | Sends RECOVER-UPDATE-ACK | 2 min, 3 |
| `pushRecoverSuccessActivity` | Sends RECOVER-SUCCESS with the hash of the RECOVER-UPDATE it sent | 2 min, 3 |
| `executeRollbackActivity` | Runs the rollback strategy on this gateway's ledger. Concludes the session as `REJECTED` when it completes | 10 min, 1 |
| `sendRollbackActivity` | Sends ROLLBACK with the outcome of the local rollback | 2 min, 3 |
| `sendRollbackAckActivity` | Sends ROLLBACK-ACK with the outcome and the hash of the ROLLBACK | 2 min, 3 |
| `holdSessionActivity` | Holds the session for an operator | 2 min, 3 |

`executeRollbackActivity` gets one attempt because it issues ledger
transactions. Each compensation is recorded in the local log, and a later
run of the workflow reads that record instead of repeating the transaction.

A send stores the hash of its message before sending, because the answer
can arrive before the receipt does.

An activity throws a failure that is not retried when retrying cannot
help:

| Failure type | Meaning |
|---|---|
| `SessionNotFoundError`, `SessionRoleUnspecified` | The session is not in memory, or has neither role |
| `NoCounterpartyChannel` | No `/crash` client for the counterparty's network |
| `InvalidServerSignature`, `NotAcknowledged` | The receipt did not verify, or said the message was not received |
| `PeerRolledBack` | RECOVER was refused with `Aborted` |
| `NoRecoverUpdateSent` | RECOVER-SUCCESS was asked for with no RECOVER-UPDATE on record |
| `ExecuteRollbackError` | The rollback strategy threw, for example because the ledger could not be read |

The worker installs `OtelActivityInboundInterceptor`, which restores an
OpenTelemetry trace context from the activity headers when they carry one.
Nothing in this package writes those headers yet.

## 7. Patterns in the workflow code

Wait for a signal with a deadline, and fail with a named type when it
passes:

```typescript
setHandler(recoverUpdateSignal, (payload) => {
  update = payload;
});

await sendRecoverActivity(sessionId);

if (!(await condition(() => update !== undefined, timeoutMs))) {
  throw ApplicationFailure.create({
    message: `RECOVER-UPDATE not received within ${timeoutMs}ms for session ${sessionId}`,
    type: "RecoverUpdateTimeout",
    nonRetryable: true,
  });
}
```

Handlers are registered before the first `await`, so a signal that arrives
early is not lost.

Separate options for activities with different failure behaviour:

```typescript
const { executeRollbackActivity } = proxyActivities<CrashRecoveryActivities>({
  startToCloseTimeout: "10 minutes",
  retry: { maximumAttempts: 1 },
});

const { sendRollbackActivity, sendRollbackAckActivity, holdSessionActivity } =
  proxyActivities<CrashRecoveryActivities>({
    startToCloseTimeout: "2 minutes",
    retry: { maximumAttempts: 3 },
  });
```

Rules the workflow code follows:

| In a workflow | Instead of |
|---|---|
| `condition(fn, timeout)`, `sleep(ms)` | `setTimeout`, polling loops |
| `proxyActivities` for anything that does I/O | Calling the repository, the ledger or the network |
| Type-only imports from activity modules | Importing gateway code into the sandbox |
| `ApplicationFailure` with a `type` | Custom error classes, which arrive on the other side as a plain failure |

`Date.now()` is safe in a workflow: the sandbox replaces `Date` with a
deterministic clock. `rollbackWorkflow` uses it for the deadline of each
wait.

## 8. What tests cover

| Suite | What runs | What it shows | What it does not show |
|---|---|---|---|
| Unit, `src/test/typescript/unit/crash-recovery/` | The real workflow functions and activities, on `in-process-temporal.ts`, which stands in for `@temporalio/workflow`. Two gateways joined by an in-memory ConnectRPC transport. A fake ledger. | The order of messages, and every decision the workflows and strategies take | Activity retries, durability across a process restart, determinism |
| Integration, `integration/crash-recovery/besu-besu-crash-recovery-transfer.test.ts` | Two `CrashManager`s with real workers, Besu in Docker, SQLite. The test writes the log rows of a session that stopped in stage 2 | Recovery of a session either gateway crashed in, and a rollback with an unlock on a ledger | A session whose rows the forward flow wrote |
| Integration, `integration/crash-recovery/besu-ethereum-gateway-crash-transfer.test.ts` | Two complete gateways, Besu and Ethereum in Docker, SQLite. The forward flow writes every row | A transfer that completes with crash recovery enabled. A signed control message accepted in strict mode, in both directions. A source gateway lost after the lock that comes back on its log: recovery, then rollback on both ledgers, checked by balance | A killed process: the lost gateway is shut down inside the test process. A lost destination gateway. Any crash point other than the one after the lock |

Both integration suites run on the time-skipping server of
`@temporalio/testing` by default. With `SATP_TEST_TEMPORAL_ADDRESS` set, and
optionally `SATP_TEST_TEMPORAL_NAMESPACE` (default `satp`), they run on the
server at that address, for example the one of `docker-compose-satp.yml`:

```bash
docker compose -f docker-compose-satp.yml up -d postgres temporal
SATP_TEST_TEMPORAL_ADDRESS=localhost:7233 yarn test:integration:crash-recovery
```

Neither suite uses Postgres for the gateway's own log.

There are no replay tests (`Worker.runReplayHistory`). A change to a
workflow's sequence of commands is therefore not checked against the
history of runs that are open at the time of an upgrade.

## 9. SDK calls in use

| Package | Call | Where |
|---|---|---|
| `@temporalio/workflow` | `proxyActivities`, `defineSignal`, `defineQuery`, `setHandler`, `condition`, `sleep`, `ApplicationFailure` | `temporal/workflows/` |
| `@temporalio/activity` | `ApplicationFailure` | `temporal/activities/crash-recovery-activities.ts` |
| `@temporalio/worker` | `NativeConnection.connect`, `Worker.create`, `worker.run`, `worker.shutdown`, `ActivityInboundCallsInterceptor` | `temporal/worker.ts`, `temporal/interceptors/` |
| `@temporalio/client` | `WorkflowClient.start`, `signalWithStart`, `getHandle`, `handle.signal`, `handle.result`, `WorkflowIdReusePolicy`, `WorkflowIdConflictPolicy`, `WorkflowExecutionAlreadyStartedError`, `WorkflowNotFoundError` | `temporal/workflow-launcher.ts` |
| `@temporalio/testing` | `TestWorkflowEnvironment.createTimeSkipping` | `TemporalTestServer` in `cactus-test-tooling` |

The registered code does not use Workflow Update, child workflows,
`continueAsNew`, schedules, activity heartbeats or search attributes.

## 10. In the source tree and not registered

| Code | State |
|---|---|
| `heartbeatMonitorWorkflow`, `makeMonitorActivities` | Not registered. Detection runs in `CrashManager`. |
| `backupGatewayWorkflow`, `makeBackupActivities` | Not registered. Primary-backup mode is not implemented. |
| `makeLogStorageActivities` | Not registered. |
