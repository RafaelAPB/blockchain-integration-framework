# Temporal Workflows & Activities

Reference map of how SATP Hermes's Temporal layer is structured. Use this
when adding new activities, debugging recovery, or onboarding to the
codebase. Source of truth is the code under
[../../src/main/typescript/temporal/](../../src/main/typescript/temporal/).

> Companion docs: [deployment-guide.md](./deployment-guide.md) ·
> [../knowledge/integration-architecture.md](../knowledge/integration-architecture.md) ·
> [../knowledge/temporal-ts.md](../knowledge/temporal-ts.md)

---

## 1. Workflows

All workflows are registered via a single Worker entry point
([`temporal/worker.ts`](../../src/main/typescript/temporal/worker.ts))
which bundles the workflows exported from
`workflows/satp-transfer-workflow.ts`.

| Workflow | File | Purpose |
|---|---|---|
| (bundle root) | [satp-transfer-workflow.ts](../../src/main/typescript/temporal/workflows/satp-transfer-workflow.ts) | Re-exports the registered workflows; contains no logic. The forward transfer is driven by the SATP dispatcher, not by Temporal. |
| `crashRecoveryChildWorkflow` | [crash-recovery-workflow.ts](../../src/main/typescript/temporal/workflows/crash-recovery-workflow.ts) | On the gateway that crashed: sends `RECOVER`, waits for `RECOVER-UPDATE`, sends `RECOVER-UPDATE-ACK`, waits for `RECOVER-SUCCESS`. Does not roll back. |
| `recoveryResponderWorkflow` | [crash-recovery-workflow.ts](../../src/main/typescript/temporal/workflows/crash-recovery-workflow.ts) | On the gateway that did not crash: answers an accepted `RECOVER` with `RECOVER-UPDATE`, waits for the ack, sends `RECOVER-SUCCESS`. |
| `rollbackWorkflow` | [rollback-workflow.ts](../../src/main/typescript/temporal/workflows/rollback-workflow.ts) | Undoes this gateway's ledger actions from its log, then runs the `ROLLBACK` / `ROLLBACK-ACK` exchange as initiator or responder. Holds the session for an operator when an outcome is unknown. |
| `heartbeatMonitorWorkflow` | [heartbeat-monitor-workflow.ts](../../src/main/typescript/temporal/workflows/heartbeat-monitor-workflow.ts) | Not registered on the worker. Crash detection runs in `CrashManager`. |
| `backupGatewayWorkflow` | [backup-gateway-workflow.ts](../../src/main/typescript/temporal/workflows/backup-gateway-workflow.ts) | Not registered on the worker. Primary-backup mode is not implemented; a `RECOVER` with `is_backup` is refused. |

---

## 2. Activities

Activities are produced by `make*Activities(...)` factories so they can be
injected with gateway state (sessions, repositories, handlers). The worker
registers `makeCrashRecoveryActivities` only, on the gateway's own task
queue (`TEMPORAL_TASK_QUEUE` suffixed with the instance id). The other
factories exist in the source tree and are not registered.

| Factory | File | Activities |
|---|---|---|
| `makeLogStorageActivities` | [log-storage-activities.ts](../../src/main/typescript/temporal/activities/log-storage-activities.ts) | Persist local/remote SATP logs (proof of state for recovery). |
| `makeCrashRecoveryActivities` | [crash-recovery-activities.ts](../../src/main/typescript/temporal/activities/crash-recovery-activities.ts) | Build, sign and send the six recovery and rollback messages; run the stage's rollback strategy (`RollbackStrategyFactory`); conclude or hold the session. |
| `makeMonitorActivities` | [monitor-activities.ts](../../src/main/typescript/temporal/activities/monitor-activities.ts) | Stale-session detection; signals running workflows via the Temporal `Client`. |
| `makeBackupActivities` | [backup-activities.ts](../../src/main/typescript/temporal/activities/backup-activities.ts) | Backup-gateway promotion; honors `insecure` for local testing. |

All inbound calls go through `OtelActivityInboundInterceptor` for tracing.

---

## 3. SATP ↔ Temporal Mapping

| Concern | Driven by | Activities |
|---|---|---|
| Stages 0–3 | SATP dispatcher and stage handlers (not Temporal) | none |
| Recovery | `crashRecoveryChildWorkflow` and `recoveryResponderWorkflow`, started by `CrashManager` and the crash handler | `makeCrashRecoveryActivities` |
| Rollback | `rollbackWorkflow` | `makeCrashRecoveryActivities` + ledger reverts |
| Liveness | `CrashManager` timer (in-process, reads the local log) | none |

For the message-by-message view of recovery and rollback see "Recovery"
and "Rollback" in
[../knowledge/integration-architecture.md](../knowledge/integration-architecture.md).

---

## 4. Diagrams

Mermaid sources in [../diagrams/](../diagrams/):

- [temporal-component-architecture.mmd](../diagrams/temporal-component-architecture.mmd)
- [temporal-satp-component-architecture.mmd](../diagrams/temporal-satp-component-architecture.mmd)
- [temporal-satp-workflow-hierarchy.mmd](../diagrams/temporal-satp-workflow-hierarchy.mmd)
- [temporal-satp-recovery-protocol.mmd](../diagrams/temporal-satp-recovery-protocol.mmd)
- [temporal-satp-recovery-state-machine.mmd](../diagrams/temporal-satp-recovery-state-machine.mmd)
- [temporal-satp-rollback-flow.mmd](../diagrams/temporal-satp-rollback-flow.mmd)
- [temporal-satp-self-healing-flow.mmd](../diagrams/temporal-satp-self-healing-flow.mmd)
- [temporal-satp-primary-backup-flow.mmd](../diagrams/temporal-satp-primary-backup-flow.mmd)
  (the draft's primary-backup mode; not implemented)
- [temporal-satp-backup-activation.mmd](../diagrams/temporal-satp-backup-activation.mmd)
  (the draft's primary-backup mode; not implemented)
- [temporal-satp-session-state-machine.mmd](../diagrams/temporal-satp-session-state-machine.mmd)
- [temporal-satp-core-recovery-relationship.mmd](../diagrams/temporal-satp-core-recovery-relationship.mmd)

Render via `yarn workspace @hyperledger/cactus-plugin-satp-hermes run docs:diagrams`.

The files in [../knowledge/](../knowledge/) embed ten of these diagrams as
text. When a diagram changes, change both.

---

## 5. Adding a New Activity

1. Create the implementation in a new or existing
   `temporal/activities/*-activities.ts` factory.
2. Add the factory's return to the `activities` object in
   [`temporal/worker.ts`](../../src/main/typescript/temporal/worker.ts).
3. Call the activity from a workflow via `proxyActivities<...>` with
   appropriate `startToCloseTimeout` / `retry` policy.
4. Keep the activity **idempotent** — Temporal will retry it.
5. Cover with a unit test under
   `src/test/typescript/unit/crash-recovery/` and (if it touches a real
   ledger) an integration test under
   `src/test/typescript/integration/crash-recovery/`.

See [../knowledge/temporal-ts.md](../knowledge/temporal-ts.md) for the
SDK conventions this package follows (signals, queries, retry options,
rules for workflow code).
