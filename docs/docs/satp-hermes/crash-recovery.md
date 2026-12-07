# SATP Gateway Crash Recovery — Operations Guide

Operator-facing reference for the SATP Hermes gateway crash-recovery and
rollback sub-protocols (IETF
`draft-belchior-satp-gateway-recovery`): what a gateway deployment needs at
startup, how a recovered transfer is continued, how control-message
authentication is configured, how Temporal resources are named, and how to
run the end-to-end regression suites.
Everything here reflects the current `crash-recovery` branch behavior and is
traceable to the sources named in each section.

## Startup contract: Temporal is required when crash recovery is enabled

`enableCrashRecovery: true` makes a reachable Temporal frontend a **hard
startup requirement**. The gateway configuration validator
(`validateSatpEnableCrashRecovery`,
`packages/cactus-plugin-satp-hermes/src/main/typescript/services/validation/config-validating-functions/validate-satp-enable-crash-recovery.ts`)
throws during configuration validation unless a Temporal frontend gRPC
address is available, so the gateway **refuses to start** rather than boot
without durable recovery orchestration.

Provide the address in either of two ways (the CLI checks the config field
first, then the environment variable):

```yaml
# gateway config (SATPGatewayConfig)
enableCrashRecovery: true
temporalAddress: "temporal:7233"   # Temporal frontend gRPC endpoint
```

```bash
# or via environment
export TEMPORAL_ADDRESS="temporal:7233"
```

If neither is set, startup fails with:

```
TEMPORAL_ADDRESS must be set when enableCrashRecovery is true.
Provide the Temporal frontend gRPC address (e.g. 'temporal:7233')
via the temporalAddress config field or the TEMPORAL_ADDRESS environment variable.
```

!!! warning "Deployment contract change"

    Gateways that enable crash recovery but previously relied on a
    `localhost:7233` implicit default will now fail validation at startup.
    Set `temporalAddress` (config) or `TEMPORAL_ADDRESS` (environment)
    explicitly. This was verified in a production-image boot smoke test: a
    container started with `enableCrashRecovery: true` and no Temporal
    address refused to start, deterministically, with exactly this error.

Related environment variables read by the crash-recovery machinery:

| Variable | Meaning | Default |
|---|---|---|
| `TEMPORAL_ADDRESS` | Temporal frontend gRPC address (`host:port`) | none — required when `enableCrashRecovery: true` |
| `TEMPORAL_NAMESPACE` | Temporal namespace for the worker and workflow client; the config field `temporalNamespace` takes precedence. The namespace must exist on the server | `satp` |
| `TEMPORAL_TASK_QUEUE` | Base task queue name; the gateway instance id is appended (see below) | `satp-crash-recovery-<instanceId>` |

## Timing: `crashRecoveryTimeoutMs` and `crashRecoveryMaxRetries`

Two optional gateway config fields set how patient crash recovery is. Both
apply to sessions that carry no `maxTimeout` / `maxRetries` of their own.

| Field | Meaning | Default |
|---|---|---|
| `crashRecoveryTimeoutMs` | How long the counterparty may stay silent before the session is rolled back, how long each recovery or rollback step waits for the counterparty's answer, and how long a client sends a request again while the server answers `Unavailable` | `60000` (60 s) |
| `crashRecoveryMaxRetries` | How many times a gateway that crashed tries to recover a session before rolling it back | `3` |

```yaml
enableCrashRecovery: true
crashRecoveryTimeoutMs: 60000
crashRecoveryMaxRetries: 3
```

Both must be positive integers; the gateway refuses to start otherwise. For
tests and experiments use small values. `crashRecoveryTimeoutMs` also sets
how long a client sends a request again when crash recovery is disabled
(see "Requests sent again" below).

Keep `crashRecoveryTimeoutMs` above the slowest step of a transfer on your
ledgers. A gateway that has sent its message and hears nothing for that
long takes its counterparty for lost and rolls the session back, even when
the counterparty is only waiting for a ledger transaction. The suites that
only run recovery use one second; the suite that runs whole transfers on
Besu and Ethereum uses twenty.

## Restarting a gateway: keep its wrapper contracts

A gateway that is configured without `wrapperContractAddress` and
`wrapperContractName` for a network deploys a new wrapper contract every
time it starts, and the address is kept in memory only. After a restart
such a gateway works against an empty contract: it cannot unlock, burn or
unwrap what the previous process left in the old one.

Until the gateway persists these addresses itself, set both fields in the
bridge configuration of every network (`ccConfig.bridgeConfig[]`) once the
first deployment has run, and keep them across restarts.

## Continuing a transfer after a crash

Recovery ends with the session in state `RECOVERED` on the gateway that
crashed. The gateway that answered the recovery leaves its session as it
was. The transfer does not continue by itself.

### Resuming a recovered session

The application that runs the gateway that recovered continues the session
with `SATPManager.resume`. There is no API endpoint and no RESUME message,
so the call is made in the gateway's process:

```typescript
const satpManager = gateway.BLODispatcherInstance?.satpManager;
await satpManager?.resume(sessionId);
```

`resume` accepts a session in state `RECOVERED` whose transfer is not
running. It refuses any other session with `SessionNotResumableError`
(status 409). It sets the session `ONGOING` and persists that, so a gateway
that restarts afterwards rebuilds the session as running. Then:

- a server gateway serves the client's requests for the session again;
- a client gateway sends its last stored request again, unchanged, and runs
  the transfer to its end.

Until it is resumed, a `RECOVERED` session:

- refuses every stage request with `Unavailable`, even one it answered;
- is left alone by crash detection;
- can still be rolled back: a ROLLBACK from the counterparty is accepted.

Call `resume` before the counterparty's crash detection rolls the session
back. The counterparty needs no call. Its session never became
`RECOVERED`, so `resume` refuses it.

### Requests sent again

A client gateway sends each request of the transfer again while the server
answers `Unavailable`: the server is down (a refused or timed-out
connection counts as `Unavailable`), is recovering the session, holds it
`RECOVERED`, or is still processing an earlier delivery of the request. It
waits `resendIntervalMs` between two sends (1 s, an `SATPManager` option)
and stops when:

- the server gives any other answer;
- the session is no longer `ONGOING`, for example because crash detection
  started to roll it back;
- the next send would fall after the window: the session's `maxTimeout`,
  else `crashRecoveryTimeoutMs`, counted from the first send.

A server answers a request it already answered with its stored response,
and refuses a different request for the same step with
`FailedPrecondition`. Sending the same request again is therefore safe.

### Steps that run again

A step that a crash cut short runs again when the request arrives again.
Six steps act on a ledger: the client's wrap, lock and burn, and the
server's wrap, mint and assign. Before such a step runs again, the gateway
decides whether the earlier run took effect:

- the log says the action is done: it is not called again;
- the action was started or failed: the bridge wrapper contract is read.
  Lock, mint and wrap put the asset into the bridge; burn and assign take it
  out;
- the bridge holds the asset and another open session of the gateway uses
  the same asset: the step fails before it changes anything, and the
  rollback holds the session for an operator.

An action that took effect is not called again. The step records a receipt
that says how the outcome was established, with the proof read from the
ledger again. The rollback strategies read the log and settle a shared
asset with the same functions (`core/crash-management/ledger-actions.ts`).

## Rollback: per-stage strategies and ledger checks

A session is rolled back by the strategy of the stage it stopped in
(`core/crash-management/rollback/stage{0..3}-rollback-strategy.ts`, chosen
by `RollbackStrategyFactory`). To change how sessions are rolled back, pass
your own factory as `rollbackStrategyFactory` to `CrashManager`.

What a strategy undoes is established from two sources:

- the gateway's own log of the ledger actions of the forward flow (wrap,
  lock, mint, burn, assign);
- the ledger: the bridge wrapper contract is read
  (`verifyLockAsset`, `verifyAssetExistence`) to settle an action whose
  outcome was not logged, and again before every compensation.

Once its compensations are done, a gateway also unwraps the asset, when
this session wrapped it, the bridge holds nothing under its id, and no other
open session uses it. Otherwise the asset is left wrapped; that never fails
a rollback.

Three outcomes leave the session to an operator (state `ERROR`, with the
reason in a `recovery:held` log row) instead of acting:

- an action whose outcome neither the log nor the ledger can settle. The
  wrapper keeps one balance per asset id, so what the bridge holds cannot be
  attributed to a session while another open session of the same gateway
  moves the same asset;
- a compensation that failed (it is not retried automatically);
- a transfer past the point of no return (the source asset was burned, or
  the destination received commit-final).

If the ledger cannot be read, nothing is changed and the rollback is tried
again later.

## Control-message authentication: `strictControlMessageAuth`

The gateway option `strictControlMessageAuth`
(`SATPGatewayConfig`, in
`packages/cactus-plugin-satp-hermes/src/main/typescript/plugin-satp-hermes-gateway.ts`)
controls how incoming SATP control messages (Reject, Error, SessionAbort)
are authenticated. It is threaded from the gateway config through the
dispatcher and `SATPManager` into the protocol message handler.

Semantics (enforced in
`core/stage-handlers/protocol-message-handler.ts`):

- **`false` / omitted (DEFAULT — lenient):** unsigned control messages are
  **accepted and processed** exactly as before, but every one produces a
  loud, banner-style warning:
  `*** UNSIGNED CONTROL MESSAGE ACCEPTED (lenient mode) *** ... Set gateway option strictControlMessageAuth=true to reject unsigned control messages.`
  This keeps every embedder deployment with unsigned control traffic
  working while making
  the exposure impossible to miss in the logs.
- **`true` (strict):** unsigned control messages are **rejected
  (fail-closed)**. Only enable this when every counterparty gateway signs
  its control messages — the in-tree senders (`rejectTransfer`,
  `errorTransfer`, `abortTransfer`) always sign.
- **Present-but-invalid signatures are rejected in BOTH modes.** Leniency
  tolerates *absent* signatures, never tampered or wrong-key ones.
- **Strict mode without signer/public keys configured rejects
  everything** — nothing can be verified, so all Reject/Error/Abort RPCs
  are refused. The handler logs a loud ERROR once at construction when it
  detects this wiring mistake.

### When to enable strict mode

Enable `strictControlMessageAuth: true` when:

- all counterparty gateways in the deployment run a build that signs control
  messages (see "How the signature travels" below);
- the deployment requires that Reject/Error/Abort RPCs cannot be forged by
  an unauthenticated network participant (Reject and Abort are destructive
  on receive: they roll back and/or delete the session).

### Embedder migration note

If your embedder or SDK sends control messages, migrate in this order:

1. Upgrade senders to a build that signs (`rejectTransfer` /
   `errorTransfer` / `abortTransfer` on `SATPManager` sign canonically).
2. Watch gateway logs in the default lenient mode: the
   `UNSIGNED CONTROL MESSAGE ACCEPTED` warning tells you exactly which
   traffic is still unauthenticated.
3. Flip `strictControlMessageAuth: true` once the warnings are gone.

### How the signature travels

Core's Reject, Error and Session Abort messages have no signature field.
Each is therefore sent as the `message` of its RPC's request
(`RejectSessionRequest`, `ErrorSessionRequest`, `AbortSessionRequest` in
`service/protocol_messages.proto`), beside a `sender_signature`. The
signature covers the canonical proto-JSON form of the request with the
signature field empty, the scheme of the crash-recovery messages, and the
receiver verifies it against the counterparty key of the session.

The signature is a field of the request, so it reaches the receiver over
any transport. Two gateways with `strictControlMessageAuth: true` accept
each other's Error message over their connection, in both directions; the
integration suite of two gateways checks this.

A gateway sends a control message to the gateway on the other side of the
session: the destination network for the source gateway, the source
network for the destination gateway.

## Workflow and task-queue naming (multi-instance safe)

Workflow ids for crash recovery are **namespaced per gateway instance**
(helpers in
`packages/cactus-plugin-satp-hermes/src/main/typescript/temporal/workflow-ids.ts`):

- crash recovery, on the gateway that crashed:
  `crash-recovery-<instanceId>-<sessionId>`
- answering a RECOVER, on the gateway that did not crash:
  `recovery-responder-<instanceId>-<sessionId>`
- rollback, on either gateway: `rollback-<instanceId>-<sessionId>`

Two gateway instances commonly share one Temporal namespace and may both
classify the same session as crashed (for example after a partition heals).
With the legacy session-only ids (`crash-recovery-<sessionId>`) both
instances attached to the same workflow and one observed a foreign outcome.
With instance-scoped ids each instance runs its own workflow against its own
local state, so execution is isolated by construction.

Task queues are isolated the same way (`services/gateway/crash-manager.ts`):
when `temporalTaskQueue` is not explicitly configured, the queue is derived
as `satp-crash-recovery-<instanceId>` (or `<TEMPORAL_TASK_QUEUE>-<instanceId>`
when the environment variable is set), so a shared namespace never lets one
gateway's worker execute another gateway's recovery workflows.

!!! note "For embedder integrations"

    Workflow ids are opaque strings by contract — never parse components
    back out of them, and never hardcode legacy id strings such as
    `crash-recovery-<sessionId>` in your own code. Always derive ids through
    the `crashRecoveryWorkflowId(instanceId, sessionId)` /
    `recoveryResponderWorkflowId(instanceId, sessionId)` /
    `rollbackWorkflowId(instanceId, sessionId)` helpers so start, signal and
    cancel sites agree. The legacy unscoped form is produced only when the
    instance id is unavailable (direct handler constructions in test meshes).

## Running the end-to-end crash-recovery suite

There are two suites.

`besu-besu-crash-recovery-transfer.test.ts` runs two crash managers, each
with its own Temporal worker and local log DB, on session logs the test
writes. It exercises both sub-protocols over connect-rpc: RECOVER,
RECOVER-UPDATE, RECOVER-UPDATE-ACK and RECOVER-SUCCESS for a session the
client gateway crashed in and for one the server gateway crashed in, and
ROLLBACK and ROLLBACK-ACK with a stage-2 ledger unlock asserted via
on-ledger balance.

`besu-ethereum-gateway-crash-transfer.test.ts` runs two complete gateways.
A transfer from Besu to Ethereum completes with crash recovery enabled.
Each gateway, refusing unsigned control messages, accepts an Error message
the other one signed. Then a source gateway is lost after it locked the asset and comes back on
the same log: it recovers the session, the destination gateway times out,
and both roll back, which the balances on both ledgers confirm. The lost
gateway is shut down inside the test process; it is not a killed process.

```bash
corepack yarn test:integration:crash-recovery
```

(in `packages/cactus-plugin-satp-hermes`). The suite **self-provisions every
dependency** — no manual setup:

- **Temporal:** `TemporalTestServer` from `cactus-test-tooling` wraps
  `@temporalio/testing`'s `TestWorkflowEnvironment` — an in-process server,
  no container and no external Temporal deployment needed. To run the
  suites on another server instead, set `SATP_TEST_TEMPORAL_ADDRESS` (and
  `SATP_TEST_TEMPORAL_NAMESPACE`, default `satp`); they pass on the server
  of `docker-compose-satp.yml` (`temporalio/auto-setup:1.27.0` on Postgres).
- **Ledgers:** `BesuTestEnvironment` and `EthereumTestEnvironment` start the
  `ghcr.io/hyperledger-cacti/besu-all-in-one` and `cactus-geth-all-in-one`
  Docker images with prefunded genesis accounts (requires a running Docker
  daemon; no faucet step).
- **Persistence:** per-side SQLite files under the OS temp directory, with
  migrations run in-test.

Off CI the container-cleanup helper is a no-op, so the suite is safe to run
locally and leaves no containers behind.

!!! note "Scope of the e2e"

    The suites validate the production *code path* in-process. They do not
    exercise the dockerized gateway image, and the gateway's own log is
    SQLite, not Postgres. Neither suite resumes a recovered session, sends
    a request again or runs a step again after a crash: those run in the
    unit suites only (`unit/crash-recovery/resume-transfer.test.ts`,
    `resend.test.ts`, `forward-ledger-actions.test.ts` and
    `unit/stage-handlers/request-replay.test.ts`), not between two
    gateways, on Temporal or against a real ledger.

## Source map

| Concern | Source |
|---|---|
| Startup validation | `services/validation/config-validating-functions/validate-satp-enable-crash-recovery.ts` |
| CLI validation call | `plugin-satp-hermes-gateway-cli.ts` (`validateSatpEnableCrashRecovery` site) |
| `strictControlMessageAuth` option | `plugin-satp-hermes-gateway.ts` (`SATPGatewayConfig`) |
| Control-message auth semantics | `core/stage-handlers/protocol-message-handler.ts` |
| Signing senders | `services/gateway/satp-manager.ts` (`rejectTransfer` / `errorTransfer` / `abortTransfer`) |
| Workflow-id helpers | `temporal/workflow-ids.ts` |
| Timing defaults | `core/crash-management/crash-detection.ts`, `temporal/workflow-ids.ts` |
| Rollback strategies | `core/crash-management/rollback/` |
| Ledger checks | `cross-chain-mechanisms/bridge/satp-bridge-execution-layer-implementation.ts` |
| Steps that run again | `core/crash-management/ledger-actions.ts` |
| Requests that arrive twice | `core/stage-handlers/handler-utils.ts` (`replayAnsweredRequest`) |
| Requests sent again | `core/crash-management/resend.ts`, `services/gateway/satp-manager.ts` (`sendRequest`) |
| Resuming a recovered session | `services/gateway/satp-manager.ts` (`resume`) |
| Task-queue isolation, Temporal env vars | `services/gateway/crash-manager.ts`, `temporal/worker.ts` |
| E2E suites | `src/test/typescript/integration/crash-recovery/` |

All paths are relative to `packages/cactus-plugin-satp-hermes/src/main/typescript/`
except the e2e suites (relative to `packages/cactus-plugin-satp-hermes/`).

For the design behind these operations, see
`packages/cactus-plugin-satp-hermes/docs/knowledge/integration-architecture.md`.
