# v13 + Temporal crash-recovery regression sweep

Scope: what proves the SATP-Hermes crash-recovery feature (Temporal-based)
actually works end to end, and how to run those proofs locally and in CI.

## The two suites

Both suites run the production path. They write local log rows, set up
ledger state and start crash managers or gateways; they never start or
signal a workflow, and never inject a protocol message.

`src/test/typescript/integration/crash-recovery/besu-besu-crash-recovery-transfer.test.ts`
runs two `CrashManager`s, each with its own Temporal worker, local log DB
and HTTP server hosting the production `CrashRecoveryHandler` under
`/crash`. Every message travels over connect-rpc.

1. **Client crash** — the client gateway restarts with a session it crashed
   in. `recoverSessions()` rebuilds the session from the log, crash
   detection classifies it `IN_RECOVERY`, and `CrashManager` starts
   `crashRecoveryChildWorkflow` (`crash-recovery-<instanceId>-<sessionId>`).
   It runs `RECOVER` → `RECOVER-UPDATE` (log diff pushed by the
   counterparty) → `RECOVER-UPDATE-ACK` → `RECOVER-SUCCESS` with the server
   gateway.
2. **Silent counterparty** — the client gateway locked 100 tokens on Besu
   and the server gateway stays silent past the session timeout. The client
   unlocks the asset and runs `ROLLBACK` and `ROLLBACK-ACK` with the server.
   The test asserts that the tokens are back on the owner's balance, which
   is impossible unless the rollback strategy ran on the ledger.
3. **Server crash** — the server gateway restarts with a session it crashed
   in and runs the same recovery exchange: recovery does not depend on
   which side of the transfer crashed.

`src/test/typescript/integration/crash-recovery/besu-ethereum-gateway-crash-transfer.test.ts`
runs two complete gateways with crash recovery enabled:

1. A transfer from Besu to Ethereum completes.
2. Each gateway, refusing unsigned control messages, accepts an Error
   message the other one signed.
3. The source gateway is lost after it locked the asset and comes back on
   the same log. It recovers the session, the destination gateway times
   out, and both roll back: the owner has the locked amount on Besu again
   and nothing was minted on Ethereum. The lost gateway is shut down inside
   the test process; it is not a killed process.

Rollback outcomes are reported, not assumed. `ROLLBACK-ACK` carries the
counterparty's `success` and `failed_actions`. The rollback workflow holds
the session and fails with `LocalRollbackIncomplete`,
`PeerRollbackUnconfirmed` or `CounterpartyRollbackFailed` instead of
acknowledging blindly.

### Not covered by these suites

Neither suite resumes a recovered session, sends a request again because
the server answered `Unavailable`, or runs a step again after a crash.
Those run in unit suites only, not between two gateways, on Temporal or
against a real ledger:

- `src/test/typescript/unit/crash-recovery/resume-transfer.test.ts`
- `src/test/typescript/unit/crash-recovery/resend.test.ts`
- `src/test/typescript/unit/crash-recovery/forward-ledger-actions.test.ts`
- `src/test/typescript/unit/stage-handlers/request-replay.test.ts`

## Run locally

```bash
cd packages/cactus-plugin-satp-hermes
nvm use 20.20.0
yarn test:integration:crash-recovery
```

Requires Docker (Besu and Ethereum test environments). Temporal itself is
the embedded `TemporalTestServer` (time-skipping) from `cactus-test-tooling`
— no Temporal containers needed for tests. To run the same suites on the
server of the compose file instead, start it and set
`SATP_TEST_TEMPORAL_ADDRESS=localhost:7233`; `SATP_TEST_TEMPORAL_NAMESPACE`
picks the namespace and defaults to `satp`.

## Deployment smoke (docker compose)

`docker-compose-satp.yml` has the Temporal server register the `satp`
namespace at startup (`DEFAULT_NAMESPACE=satp`), which is the gateway's
default namespace:

```bash
cd packages/cactus-plugin-satp-hermes
docker compose -f docker-compose-satp.yml up
```

## CI

GitHub Actions job `run-satp-tests-integration-crash-recovery`
(`.github/workflows/satp-hermes-workflow.yaml`) runs the same jest pattern
with a Besu image.

## What earlier versions got wrong (regression guard rationale)

An adversarial review of the initial implementation found the feature was
broken end to end while tests passed: enabling crash recovery wiped all SATP
routes; no production code started a workflow; recovery "succeeded" without
reconstructing state; rollback results were reported as `received: true`
regardless of on-chain outcome; the integration test started workflows
directly and injected its own acks. The suite described here exists to make
every one of those failures visible again if they regress.
