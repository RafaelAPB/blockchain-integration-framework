# Crash recovery in SATP Hermes — architecture

How the gateway implements `draft-belchior-satp-gateway-recovery-06` on the
SATP v13 code base: wire version `v13`, proto package `cacti.satp.v13`,
following `draft-ietf-satp-core-16`.

Related:

- [ietf-crash-recovery.md](./ietf-crash-recovery.md): what the draft says,
  and where it leaves a choice.
- [temporal-ts.md](./temporal-ts.md): how Temporal is used.
- [Workflows and activities](../temporal/workflows-and-activities.md): the
  list of what the worker registers.
- [Operations guide](../../../../docs/docs/satp-hermes/crash-recovery.md):
  configuration.

Source paths are relative to
[`src/main/typescript/`](../../src/main/typescript/). References written
with a section sign, such as §5.3.1, are to the recovery draft.

## 1. What is there and what is not

Crash recovery is off unless `enableCrashRecovery` is `true`, and then the
gateway needs a Temporal service to start.

Implemented:

- detection of a session this gateway crashed in, and of a counterparty
  that went silent;
- the recovery exchange of self-healing mode, whichever gateway crashed;
- rollback with ledger checks, as the gateway that starts it or as the one
  that answers;
- what a transfer needs to continue after a crash: a gateway rebuilt from
  its log holds every message it built, unchanged; a server answers a
  request that arrives a second time with the response it gave the first
  time, or runs a step that a crash cut short again after checking the
  ledger; and a client sends a request again while the server answers
  `Unavailable` (see "Requests that arrive twice");
- continuing a recovered session when the application asks for it,
  in process, with `SATPManager.resume` (see "Resuming a recovered
  session").

Not implemented:

- **Continuing a recovered transfer without the application.** There is
  no RESUME message and no API endpoint. Unless the application of the
  gateway that recovered calls `resume` before the counterparty's crash
  timeout, the counterparty rolls the transfer back.
- **The forward transfer on Temporal.** Stages 0 to 3 are driven by
  `SATPManager` and the stage handlers. Temporal runs recovery and rollback
  only.
- **Primary-backup mode** (§6). A RECOVER from a backup gateway is refused.
- **The log storage API and the shared storage modes** (§3.3, §3.4). The
  log is a local database.

## 2. From the draft to the code

| Draft | In SATP Hermes | Source |
|---|---|---|
| Log, log entry (§3, §4) | `LocalLog` rows in a Knex database, SQLite or Postgres | `core/types.ts`, `database/repository/knex-local-log-repository.ts` |
| An entry before and after each operation (§3) | The forward flow writes `init`, `exec`, `done` or `fail` rows for each protocol step, typed by the SATP message name, and for each ledger action | `core/stage-services/`, `database/gateway-persistence.ts` |
| `getLogDiff` (§3) | `fetchLogsFromSequence(sessionId, n)` | `database/repository/interfaces/repository.ts` |
| A crashed gateway (§5.1) | A session that is in the log at startup and not in memory | `services/gateway/crash-manager.ts` |
| A counterparty that does not come back in time (§5.2.2) | The gateway's last own row is `done` and older than the timeout | `core/crash-management/crash-detection.ts` |
| Recovery and rollback messages (§5.3) | Six RPCs of `CrashRecoveryService`, served on `/crash` | `src/main/proto/cacti/satp/v13/service/crash_recovery.proto`, `core/crash-management/crash-handler.ts` |
| Sending a message, waiting for the answer | Temporal activities send, Temporal workflows wait | `temporal/` |
| Rollback list (§5.2.3) | Not a stored list. A strategy reads the rows of the ledger actions and checks the ledger | `core/crash-management/rollback/` |
| Actions performed (§5.3.4) | `UNLOCK_ASSET`, `BURN_MINTED_ASSET`, `UNWRAP_ASSET` | `core/crash-management/rollback/base-rollback-strategy.ts` |
| Timeout of the transfer (§5.2.2) | Session `maxTimeout`, else `crashRecoveryTimeoutMs`, capped by `lockAssertionExpiration` | `core/crash-management/crash-detection.ts` |
| Session resumption (§5.1) | `SATPManager.resume`, called by the application on the gateway that recovered; the client sends its last stored request again | `services/gateway/satp-manager.ts`, `core/crash-management/resend.ts` |
| Backup gateway (§6) | Not implemented | |

## 3. Components

```mermaid
graph TB
  subgraph G1["Gateway G1 (one process)"]
    direction TB
    G1_FWD["<b>Forward flow</b><br/>SATPManager, stage handlers<br/>not driven by Temporal"]
    G1_CM["<b>CrashManager</b><br/>detects, starts workflows"]
    G1_H["<b>CrashRecoveryHandler</b><br/>serves /crash"]
    G1_W["<b>Temporal worker</b><br/>workflows and activities"]
    G1_LOG[("<b>Local log</b><br/>SQLite or Postgres")]
  end

  subgraph G2["Gateway G2 (one process)"]
    direction TB
    G2_FWD["<b>Forward flow</b><br/>SATPManager, stage handlers<br/>not driven by Temporal"]
    G2_CM["<b>CrashManager</b><br/>detects, starts workflows"]
    G2_H["<b>CrashRecoveryHandler</b><br/>serves /crash"]
    G2_W["<b>Temporal worker</b><br/>workflows and activities"]
    G2_LOG[("<b>Local log</b><br/>SQLite or Postgres")]
  end

  subgraph TemporalService["Temporal (one service, or one per gateway)"]
    TQ1["<b>Task queue of G1</b><br/>satp-crash-recovery-G1"]
    TQ2["<b>Task queue of G2</b><br/>satp-crash-recovery-G2"]
  end

  subgraph Ledgers["Ledgers"]
    L1["<b>Source ledger</b><br/>through the bridge of G1"]
    L2["<b>Destination ledger</b><br/>through the bridge of G2"]
  end

  G1_FWD -->|"logs every step"| G1_LOG
  G1_FWD -->|"wrap, lock, burn"| L1
  G1_CM -->|"reads"| G1_LOG
  G1_CM -->|"start"| TQ1
  G1_H -->|"signal, start"| TQ1
  TQ1 -->|"tasks"| G1_W
  G1_W -->|"reads and writes rows"| G1_LOG
  G1_W -->|"read, unlock, unwrap"| L1

  G2_FWD -->|"logs every step"| G2_LOG
  G2_FWD -->|"wrap, mint, assign"| L2
  G2_CM -->|"reads"| G2_LOG
  G2_CM -->|"start"| TQ2
  G2_H -->|"signal, start"| TQ2
  TQ2 -->|"tasks"| G2_W
  G2_W -->|"reads and writes rows"| G2_LOG
  G2_W -->|"read, burn, unwrap"| L2

  G1_W -->|"signed recovery messages"| G2_H
  G2_W -->|"signed recovery messages"| G1_H

  classDef originNode fill:#22c55e,stroke:#16a34a,stroke-width:3px,color:#ffffff,rx:10,ry:10
  classDef destNode fill:#4ade80,stroke:#22c55e,stroke-width:3px,color:#065f46,rx:10,ry:10
  classDef temporalNode fill:#86efac,stroke:#4ade80,stroke-width:3px,color:#065f46,rx:10,ry:10
  classDef externalNode fill:#bbf7d0,stroke:#86efac,stroke-width:3px,color:#065f46,rx:10,ry:10

  class G1_FWD,G1_CM,G1_H,G1_W,G1_LOG originNode
  class G2_FWD,G2_CM,G2_H,G2_W,G2_LOG destNode
  class TQ1,TQ2 temporalNode
  class L1,L2 externalNode
```

Nothing passes from one gateway to the other through Temporal. Two gateways
may use one Temporal service or one each; either way a gateway's worker
only polls its own task queue, and the gateways talk over `/crash`.

| Component | What it does | Source |
|---|---|---|
| `CrashManager` | Rebuilds sessions at startup, checks every session on a timer, starts recovery and rollback workflows, backs off after a failure | `services/gateway/crash-manager.ts` |
| `classifySession` and timing helpers | The decision, as pure functions | `core/crash-management/crash-detection.ts` |
| `CrashRecoveryHandler` | ConnectRPC entry point. Validates through the server service, hands over to this gateway's workflow, then returns the receipt | `core/crash-management/crash-handler.ts` |
| `CrashRecoveryServerService` | The checks on each incoming message | `core/crash-management/server-service.ts` |
| `CrashRecoveryClientService` | Builds and signs each outgoing message | `core/crash-management/client-service.ts` |
| Message helpers | Signing, hashing, row conversion, holding and concluding a session | `core/crash-management/recovery-messages.ts` |
| `RollbackStrategyFactory`, `Stage0` to `Stage3RollbackStrategy` | Decide and run the compensations of one gateway | `core/crash-management/rollback/` |
| `RecoveryWorkflowLauncher` | Starts and signals workflows | `temporal/workflow-launcher.ts` |
| Workflows, activities, worker | See [temporal-ts.md](./temporal-ts.md) | `temporal/` |

## 4. Detection

At startup `CrashManager.startTemporalWorker()` connects the worker, then
rebuilds every session that is in the log and not in memory from its newest
snapshot row, and only then lets the worker take tasks and starts the
timer. A workflow left open by the previous process can therefore find its
session. If Temporal cannot be reached the gateway does not start.

A session rebuilt this way is one this gateway crashed in. A session that
was in memory all along is one of the running process.

On every pass, by default every two seconds, each session is classified:

| Session | Action |
|---|---|
| `COMPLETED`, `REJECTED`, `RECOVERED`, or held for an operator | none |
| Rebuilt after a restart and not recovered since | recovery |
| Waiting on an adapter decision, or without any log row | none |
| Last own log row is `init`, `exec` or `fail` | none: this gateway's own step is still running or failed on its own |
| Last own log row is `done` and older than the timeout | rollback: the counterparty went silent |
| Last own log row has an unreadable timestamp | none, and the error is reported |

Timing:

| Value | Taken from | Default |
|---|---|---|
| Silence after which the counterparty counts as gone | Session `maxTimeout`, else gateway `crashRecoveryTimeoutMs` | 60 s |
| Wait for the counterparty's answer, per step | The same, never past `lockAssertionExpiration`, at least 1 s | 60 s |
| Recovery attempts before rollback | Session `maxRetries`, else gateway `crashRecoveryMaxRetries` | 3 |
| Sends of ROLLBACK before the session is held | fixed | 3 |
| Pause after a failed resolution | fixed | 30 s, doubling up to 10 min |

When a session needs action, its state becomes `RECOVERING`. While it is,
the forward handlers refuse messages for it (`SessionRecoveringError`).
Recovery is tried up to the number of attempts; a refusal that says the
counterparty already rolled back ends the attempts at once. Then the
session is rolled back. Only one resolution runs per session at a time.

The recovery workflow never rolls back on its own. The decision stays with
`CrashManager`, so a retried recovery cannot race a rollback.

## 5. Recovery

```mermaid
sequenceDiagram
  participant CM as G1 CrashManager
  participant W1 as G1 crashRecoveryChildWorkflow
  participant H1 as G1 crash handler
  participant H2 as G2 crash handler
  participant W2 as G2 recoveryResponderWorkflow

  Note over CM: G1 restarts and rebuilds its sessions from the local log
  CM ->> W1: start (session set to RECOVERING)

  W1 ->> H2: RECOVER (sendRecoverActivity)
  H2 ->> W2: start, with the hash of RECOVER
  H2 -->> W1: signed receipt

  W2 ->> H1: RECOVER-UPDATE with the log diff (pushRecoverUpdateActivity)
  Note over H1: Entries validated, stored as counterparty rows
  H1 ->> W1: signal recoverUpdate (hashes only)
  H1 -->> W2: signed receipt

  W1 ->> H2: RECOVER-UPDATE-ACK (sendRecoverUpdateAckActivity)
  H2 ->> W2: signal recoverUpdateAck
  H2 -->> W1: signed receipt

  W2 ->> H1: RECOVER-SUCCESS (pushRecoverSuccessActivity)
  Note over H1: Session concluded as RECOVERED and persisted
  H1 ->> W1: signal recoverSuccess
  H1 -->> W2: signed receipt

  Note over CM,W2: The transfer continues when the application calls SATPManager.resume
```

| Message | Sent by | Checks on receipt | Effect on receipt |
|---|---|---|---|
| RECOVER | The crashed gateway. The hash of the message is stored before it is sent. | Signed by the counterparty of the session. Not from a backup gateway. Session not rolled back and not held. Sequence number is a non-negative safe integer. Last-entry timestamp not more than five minutes ahead. The reported phase is a stage name and within one stage of this gateway's own. | The responder workflow starts with the hash and the sequence number. |
| RECOVER-UPDATE | The counterparty. It carries its own rows from the reported sequence number on, at most the newest 1000, and never rows it received from the other gateway. | Signature. Session is `RECOVERING`. `hash_recover_message` is the hash of the RECOVER this gateway sent. At most 1000 entries. Each entry names this session, has a valid sequence number and a payload that matches its hash. | Entries are stored as `counterparty:` rows. Signal `recoverUpdate`. |
| RECOVER-UPDATE-ACK | The crashed gateway. | Signature. `hash_recover_update_message` is the hash of the RECOVER-UPDATE this gateway sent. | Signal `recoverUpdateAck`. |
| RECOVER-SUCCESS | The counterparty. | Signature. Session is `RECOVERING`. The hash is that of the RECOVER-UPDATE this gateway received. `success` is true. | The session becomes `RECOVERED` and that is persisted. Signal `recoverSuccess`. A repeat is acknowledged again and changes nothing. |

The validation of RECOVER-UPDATE is all or nothing: no entry is stored
unless every entry passes.

The counterparty's entries are kept apart from the gateway's own log and do
not change the session. Applying another gateway's view of the transfer is
only safe together with a rule for who sends what next, and that rule is
session resumption.

What can go wrong:

| Event | Result |
|---|---|
| No RECOVER-UPDATE, or no RECOVER-SUCCESS, within the wait | The workflow fails (`RecoverUpdateTimeout`, `RecoverSuccessTimeout`). `CrashManager` tries again, then rolls back. |
| RECOVER is refused because the counterparty rolled back or holds the session | The workflow fails with `PeerRolledBack`. `CrashManager` rolls back without further attempts. |
| The crashed gateway sends RECOVER again | The new exchange replaces the one in progress on the counterparty. |
| No RECOVER-UPDATE-ACK reaches the counterparty | Its responder workflow fails (`RecoverUpdateAckTimeout`). It does not roll back; its own detection decides. |

## 6. Rollback

```mermaid
sequenceDiagram
  participant CM as G1 CrashManager
  participant W1 as G1 rollbackWorkflow (initiator)
  participant L1 as Source ledger
  participant H1 as G1 crash handler
  participant H2 as G2 crash handler
  participant W2 as G2 rollbackWorkflow (responder)
  participant L2 as Destination ledger

  Note over CM: Counterparty silent past the timeout, or recovery exhausted
  CM ->> W1: start (session set to RECOVERING)

  W1 ->> L1: executeRollbackActivity reads the ledger, unlocks, unwraps
  Note over W1: Own compensations done, session REJECTED

  W1 ->> H2: ROLLBACK (sendRollbackActivity)
  H2 ->> W2: signalWithStart peerRollback, with the hash of ROLLBACK
  H2 -->> W1: signed receipt

  W2 ->> L2: executeRollbackActivity reads the ledger, burns the minted asset, unwraps
  Note over W2: Own compensations done, session REJECTED

  W2 ->> H1: ROLLBACK-ACK (sendRollbackAckActivity)
  H1 ->> W1: signal rollbackAck
  H1 -->> W2: signed receipt

  Note over W1: Without a ROLLBACK-ACK after three sends the session is held
```

A gateway rolls back as initiator, when `CrashManager` decides to, or as
responder, when it accepts a ROLLBACK. Both use the same workflow id, one
per gateway per session. If both gateways initiate, each receives the
other's ROLLBACK while its own workflow runs and answers it from there.

### 6.1 What one gateway undoes

The strategy is chosen by the stage the session stopped in. All four share
`BaseRollbackStrategy`; to change how sessions are rolled back, pass another
factory to `CrashManager`.

1. Read the rows of the forward flow's ledger actions (`wrap-token-client`,
   `wrap-token-server`, `lock-asset`, `burn-asset`, `mint-asset`,
   `assign-asset`). An action is done, not done, or unknown: started, with
   neither `done` nor `fail`.
2. Settle an unknown action by reading the bridge contract
   (`verifyLockAsset`, `verifyAssetExistence`).
3. Decide: compensate, refuse, or hold.
4. Before each compensation, read the ledger again. Record each in a
   `rollback:` row. A compensation runs at most once, across retries and
   restarts.
5. Last, unwrap the asset, if this session wrapped it, the bridge holds
   nothing under its id, and no other open session uses it. Otherwise the
   asset stays wrapped, which does not fail the rollback.

| Gateway | Forward action | Compensation |
|---|---|---|
| Source (client) | lock | `UNLOCK_ASSET` |
| Destination (server) | mint | `BURN_MINTED_ASSET` |
| Either | wrap | `UNWRAP_ASSET` |

The client compensates on the sender network and the server on the
recipient network.

Nothing is undone past the point of no return: once the source asset was
burned, or the destination received commit-final or assigned the asset
(core-16 §11.5). The rollback is then refused.

| Outcome | Meaning | What follows |
|---|---|---|
| `COMPLETED` | Every needed compensation is done | The session becomes `REJECTED` |
| `FAILED` | A compensation threw | Held. It is not retried automatically |
| `HELD` | Neither the log nor the ledger can tell what happened. The ledger cannot tell while another open session of this gateway moves the same asset | Held |
| `REFUSED` | Past the point of no return | Held |

If the ledger cannot be read at all, nothing is changed, the workflow fails,
and `CrashManager` tries again after its pause. There is no limit on these
attempts.

### 6.2 What the two gateways tell each other

- The initiator sends ROLLBACK only after its own rollback completed.
  Telling the counterparty to roll back while this side could not would
  leave the two ledgers disagreeing.
- ROLLBACK reports what was done: `success`, `actions_performed`, `proofs`.
  It is refused for a completed transfer and when `success` is false.
- The responder runs its own rollback and answers with ROLLBACK-ACK, which
  carries the hash of the ROLLBACK it answers and, when its rollback did not
  complete, `failed_actions`.
- A repeated ROLLBACK is answered again and undoes nothing twice.
- If no ROLLBACK-ACK arrives after three sends, the session is held with
  the reason "peer rollback unconfirmed". If the ack reports failure, it is
  held with the counterparty's failed actions.
- A gateway that comes back after its counterparty rolled back gets its
  RECOVER refused, rolls back, and sends ROLLBACK. That ROLLBACK releases
  the counterparty's "peer rollback unconfirmed" hold.

### 6.3 Held sessions

A held session has state `ERROR` and a `recovery:held` row with the reason.
Detection skips it and a RECOVER for it is refused. Nothing acts on it again
except the release described above. An operator has to resolve it.

## 7. Session states

```mermaid
stateDiagram-v2
  [*] --> ONGOING : Transfer started

  ONGOING --> COMPLETED : Transfer complete
  ONGOING --> RECOVERING : Crash manager acts on the session

  RECOVERING --> RECOVERED : RECOVER-SUCCESS accepted
  RECOVERED --> ONGOING : SATPManager.resume
  RECOVERING --> REJECTED : Own compensations done
  RECOVERING --> ERROR : Held for an operator

  ONGOING --> REJECTED : Counterparty sent ROLLBACK, own compensations done
  RECOVERED --> REJECTED : Counterparty sent ROLLBACK, own compensations done
  ONGOING --> ERROR : Counterparty sent ROLLBACK, own rollback incomplete

  REJECTED --> ERROR : Counterparty never confirmed its rollback
  ERROR --> REJECTED : Counterparty sent ROLLBACK after all, hold released

  COMPLETED --> [*]
  REJECTED --> [*]
```

| State | Set by crash recovery when |
|---|---|
| `RECOVERING` | `CrashManager` starts recovery or rollback for the session |
| `RECOVERED` | RECOVER-SUCCESS was accepted |
| `REJECTED` | This gateway's own compensations are done. For the initiator this is before the counterparty confirmed |
| `ERROR` | The session is held |
| `ONGOING` | `SATPManager.resume` continues a `RECOVERED` session |

`RECOVERED` and `REJECTED` are written as a `terminal-state` row, so a
gateway that restarts rebuilds the session as concluded. `resume`
overwrites that row with the session as `ONGOING`, so a gateway that
restarts after it rebuilds the session as running.

## 8. Messages on the wire

- **Transport.** ConnectRPC over gRPC-web, HTTP/1.1, under `/crash` on the
  gateway's server port. The client exists only when crash recovery is
  enabled.
- **Signature.** The sender signs each message with the gateway key, over
  the canonical proto-JSON form of the message with the signature field
  emptied. The receiver verifies it against the counterparty key in its
  session data. A missing, altered or foreign signature is refused.
- **Receipt.** Every RPC returns a signed receipt, and only after the
  message was handed to the receiving gateway's workflow. A sender that
  holds a receipt knows the message will be acted on. A receipt that does
  not verify ends the sender's step without a retry.
- **Binding.** A message that answers another carries its hash: SHA-256
  over the canonical proto-JSON form, signature included. The hashes are
  stored as `recovery:` rows, so the binding survives a restart between two
  messages.
- **No JWS.** Stages 1 to 3 wrap messages in a JWS envelope (core-16 §5.2).
  The `/crash` channel does not yet.

| Refusal | ConnectRPC code |
|---|---|
| Signature does not verify | `Unauthenticated` |
| Unknown session | `NotFound` |
| Message not expected in the session's state, invalid field, transfer already completed | `FailedPrecondition` |
| Hash of the answered message does not match, or a log entry fails validation | `InvalidArgument` |
| RECOVER from a backup gateway | `Unimplemented` |
| Session rolled back or held here | `Aborted` |
| The hand-over to Temporal failed | `Unavailable`. The sender's activity retries |

## 9. The local log

A row has `sessionId`, `type`, `key` (`<sessionId>-<type>-<operation>`),
`operation`, `timestamp` (epoch milliseconds, as a string), `data` and
`sequenceNumber`.

| Row type | Written by | `data` |
|---|---|---|
| SATP message name, for example `LOCK_ASSERT` | The forward flow, per step | Session snapshot |
| `lock-asset`, `mint-asset` and the other ledger actions | The forward flow, per ledger action | Session snapshot; the `done` row holds the proof |
| `terminal-state` | Conclusion of a session | Session snapshot |
| `counterparty:<phase>` | Intake of RECOVER-UPDATE | The counterparty's row |
| `recovery:<step>` | Sending or accepting a recovery message | Hash of that message |
| `recovery:held` | A hold | The reason; empty once released |
| `rollback:<ACTION>` | The rollback strategy | Record of one compensation |

Session reconstruction and detection read only rows that hold a snapshot.
The three prefixed families are skipped.

A snapshot is `safeStableStringify(sessionData)`. It is read back with
`parseSessionSnapshot` (`core/crash-management/session-snapshot.ts`), which
keeps 64-bit values above 2^53 exact; a plain `JSON.parse` rounds them. For
a non-fungible asset that value is the token id.

The `done` row of a step that builds a message holds that message. A
gateway rebuilt from its log can therefore send it again, with the same
bytes and the same hash.

In RECOVER-UPDATE a row travels as the proto `LogEntry`
(`cacti/satp/v13/common/crash_recovery_log.proto`), which has the 26 fields
of §4:

| Filled | From |
|---|---|
| `version`, `context_id`, `origin_gateway_pubkey`, `dest_gateway_pubkey` | The session |
| `session_id`, `sequence_number`, `timestamp`, `operation` | The row |
| `satp_phase` | The row type |
| `payload`, `payload_hash` | The row data and its SHA-256 |

Left empty: `resource_url`, `developer_urn`, `action_response`,
`credential_profile`, `credential_block`, `payload_profile`,
`application_profile`, both gateway system ids, `logging_profile`,
`message_signature`, `last_entry_hash`, `access_control_profile`,
`recovery_message` and `recovery_payload`. Rows are therefore neither
signed nor chained.

## 10. Requests that arrive twice

Core has no rule for a request that reaches a server a second time. Its
§5.4.1 only says that messages change the state of the protocol and are
not idempotent. The stage handlers therefore decide at the entry of each of
the eight server RPCs, before any processing
(`replayAnsweredRequest` in `core/stage-handlers/handler-utils.ts`):

| Request | What the server does |
|---|---|
| Not received before in this session | Processes it |
| Any request, session `RECOVERING` | Refuses with `Unavailable`: send again later |
| Any request, session `RECOVERED` | Refuses with `Unavailable`: send again once the session is resumed |
| Different from the one it received for that step | Refuses with `FailedPrecondition` |
| The same as one it answered, session `ONGOING` or `COMPLETED` | Returns the stored response. No check, no ledger action, no log row, no new sequence number |
| The same as one it answered, session `REJECTED` or `ERROR` | Refuses with `FailedPrecondition`. The response no longer stands |
| The same as one it received and has not answered, while it processes the first delivery | Refuses with `Unavailable`: send again later |
| The same as one it received and has not answered, no delivery in process, session `ONGOING` | Runs the step again (see below) |
| The same as one it received and has not answered, session `REJECTED`, `ERROR` or `COMPLETED` | Refuses with `FailedPrecondition` |

"The same" means the same hash as the one stored when the request was first
checked: SHA-256 over the message as received. "In process" is kept in
memory by each stage handler (`StepsInFlight`), so a gateway rebuilt after
a crash starts with none: an unanswered request that it finds in its log
was received by the process that stopped.

A refusal leaves the session as it was. Without this entry check the
handler's own error path would mark the session as failed, and a request
sent again during a recovery would stop that recovery from concluding.

A step runs a second time only when a crash cut it short. Six steps act on
a ledger: on the client the wrap in stage 0, the lock in stage 2 and the
burn in stage 3; on the server the wrap in stage 0, and the mint and the
assignment in stage 3. Before such a step writes its `init` row,
`checkEarlierRun` (`core/crash-management/ledger-actions.ts`) decides
whether the earlier run's action took effect. A `done` row says it did.
Otherwise the bridge is read: lock, mint and wrap put the asset into the
bridge, burn and assign take it out. An asset the bridge holds counts only
when no other open session uses the same asset; if one does, the step
fails before it writes anything, and the rollback holds the session for an
operator. An action that took effect is not called again, and the step
records a receipt that says so, with the proof read from the ledger again.

Two server steps keep what their first run decided: pre-SATP keeps the
token id it minted for the receiver's asset when the request is the same,
and transfer complete sets `COMPLETED` only when it builds its response.

### Sending again

The client sends each of its eight requests through `sendWhileUnavailable`
(`core/crash-management/resend.ts`). When the server answers
`Unavailable` (ConnectRPC also maps a refused or timed-out connection to
it), the client waits `resendIntervalMs` (1 s, an `SATPManager` option)
and sends the same request again. It stops when the session is no longer
`ONGOING`, and when the next attempt would fall after the window: the
session's `maxTimeout`, else `crashRecoveryTimeoutMs`, from the first
attempt. That is the silence after which crash detection treats a session
as stale. Any other answer ends the step as before.

### Resuming a recovered session

`SATPManager.resume(sessionId)` continues a session in state `RECOVERED`.
An application reaches it through
`gateway.BLODispatcherInstance?.satpManager`. It refuses, with
`SessionNotResumableError` (409), a session in any other state, and one
whose transfer is still running. Otherwise it sets the session `ONGOING`
and persists it. On a server that is all: the client's requests are
served again. On a client it then runs the transfer from the response to
its last stored request (`resumeEntryStage`), so it sends that request
again, unchanged, and continues to the end.

Only the gateway that crashed has a `RECOVERED` session. The counterparty
answered the recovery without changing its session, so it needs no call,
and `resume` refuses it.

Only `RECOVERED` is accepted. A client whose window ran out stays
`ONGOING` until its own detection rolls the session back; resuming it
then would race that rollback.

What this does not do yet:

- There is no RESUME message and no `/crash/resume` endpoint. The
  application of the gateway that recovered calls `resume`, before the
  counterparty's crash timeout. Until a recovered server is resumed it
  answers `Unavailable`, and the client keeps sending within its window.
- Resuming has run only in unit tests, against fake stage clients. It has
  not run between two gateways, on Temporal or against a ledger.

## 11. Workflows

```mermaid
graph TD
  subgraph Starters["Who starts a workflow"]
    CM["<b>CrashManager</b><br/>detection pass"]
    H["<b>CrashRecoveryHandler</b><br/>accepted RECOVER or ROLLBACK"]
  end

  subgraph Workflows["Workflows (one run per gateway per session)"]
    REC["<b>crashRecoveryChildWorkflow</b><br/>on the gateway that crashed"]
    RESP["<b>recoveryResponderWorkflow</b><br/>on the gateway that did not crash"]
    RB["<b>rollbackWorkflow</b><br/>initiator or responder"]
  end

  subgraph Activities["Activities (makeCrashRecoveryActivities)"]
    A_REC["sendRecoverActivity"]
    A_ACK["sendRecoverUpdateAckActivity"]
    A_UPD["pushRecoverUpdateActivity"]
    A_SUC["pushRecoverSuccessActivity"]
    A_EXE["executeRollbackActivity"]
    A_RB["sendRollbackActivity"]
    A_RBA["sendRollbackAckActivity"]
    A_HOLD["holdSessionActivity"]
  end

  CM -->|"session rebuilt after a restart"| REC
  CM -->|"recovery exhausted, or counterparty silent"| RB
  H -->|"RECOVER accepted"| RESP
  H -->|"ROLLBACK accepted"| RB

  REC --> A_REC
  REC --> A_ACK
  RESP --> A_UPD
  RESP --> A_SUC
  RB --> A_EXE
  RB --> A_RB
  RB --> A_RBA
  RB --> A_HOLD

  classDef parentNode fill:#22c55e,stroke:#16a34a,stroke-width:4px,color:#ffffff,rx:10,ry:10
  classDef recoveryNode fill:#fbbf24,stroke:#f59e0b,stroke-width:3px,color:#1a1a1a,rx:10,ry:10
  classDef activityNode fill:#bbf7d0,stroke:#86efac,stroke-width:3px,color:#065f46,rx:10,ry:10

  class CM,H parentNode
  class REC,RESP,RB recoveryNode
  class A_REC,A_ACK,A_UPD,A_SUC,A_EXE,A_RB,A_RBA,A_HOLD activityNode
```

There is no parent workflow. The three types are started independently and
identified by gateway instance and session. See
[temporal-ts.md](./temporal-ts.md) for ids, queues and policies.

## 12. Decisions and their reasons

| Decision | Reason |
|---|---|
| `CrashManager` decides to roll back; the recovery workflow only fails | A retried recovery must not race a rollback it started. |
| Log entries do not pass through Temporal. The handler stores them and signals hashes | The workflow history would otherwise hold a second copy of the counterparty's log. |
| The counterparty's entries are stored apart | See "Recovery". |
| The local rollback is never retried by Temporal | It issues ledger transactions. A second run reads the `rollback:` rows instead. |
| An outcome that cannot be settled holds the session | The wrapper contract keeps one balance per asset id, so compensating blindly could move funds of another session. |
| The receipt is returned after the hand-over | The sender can rely on it. |
| Workflow ids and task queues are per gateway instance | Two gateways that share a namespace must not attach to each other's workflows or run each other's activities. |
| Detection is an in-process timer | It only reads the local log and starts workflows. A heartbeat workflow exists in the source tree and is not registered. |
| A `RECOVERED` session refuses every request with `Unavailable`, even one it answered | Until it is resumed the session may still be rolled back, so no response stands; the client sends again instead of giving up. |
| `resume` accepts only `RECOVERED` | A client that stopped sending is `ONGOING` until its own detection rolls the session back; resuming it would race that rollback. |
| The client resends for as long as detection waits | A server that is down for less than the crash timeout costs a delay, not a rollback. |

## 13. Known limits

- A recovered session continues only when the application of the gateway
  that recovered calls `SATPManager.resume` (see "Resuming a recovered
  session").
- The source gateway does not re-issue an asset it burned, even when the
  destination reports that it rolled back.
- An unreadable ledger is retried without limit.
- A gateway restarted without `wrapperContractAddress` in its bridge
  configuration deploys a new wrapper contract and cannot reach what the
  previous process locked or minted. The address of a deployed wrapper is
  kept in memory only. Recovery after a restart therefore depends on the
  operator configuring that address.
- Detection cannot tell a counterparty that is lost from one that is
  waiting for its ledger. With `crashRecoveryTimeoutMs` below the slowest
  step of a transfer, a healthy transfer is rolled back.
- The forward flow never unwraps. After a completed transfer the asset
  stays registered in the bridge contracts.
- Holds are resolved by hand. There is no API for it.
- Recovery reads only the local database. The optional remote log
  repository, which publishes a signed hash per entry, is not consulted.
- A fungible amount above 2^53 cannot be transferred: the forward flow
  refuses it before any ledger call, because the bridge layer handles
  amounts as JavaScript numbers.
