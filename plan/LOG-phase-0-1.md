# Implementation Log — Crash-Recovery Rebuild on SATP v13 Feature Line
Date: 2026-09-10
Worktree: `.worktrees/crash-recovery`
Plan: `plan/crash-recovery-rebuild-on-satp-v13-feature.md`

## Phase 0 — Safety & prep (DONE)

- `git fetch --all --prune` executed.
- **Deviation from plan (approved by Rafael):** plan pinned base to
  `53881d3c7`, but `feat/update-satp-v13-2810` had moved to `a6ed248f2`
  (3 new commits, 2026-09-10: sign/verify stage claims, persist claims in
  db, persist claims in audit log). Rafael chose the newest tip as base.
- Backup ref created: `backup/crash-recovery-pre-rebase` @ `53881d3c7`.
- `git reset --hard feat/update-satp-v13-2810` → branch `crash-recovery`
  now at `a6ed248f2`. Worktree was clean before the reset (only untracked
  `plan/`).

## Phase 1 — protos + Temporal deps (DONE, uncommitted)

### Ported (allowlist `git checkout 6bb36ff08 -- <files>`)

New protos (4, all under `packages/cactus-plugin-satp-hermes/src/main/proto/cacti/satp/v13/`):
- `common/crash_recovery_log.proto`
- `service/crash_recovery_subprotocol.proto`
- `service/rollback_subprotocol.proto`
- `service/protocol_messages.proto`

Note: plan said "checkout from 6bb36ff08"; the 4 protos exist there
(under the package-prefixed path), all imports verified against the
feature's evolved `message.proto` — referenced types `LogDiff`,
`ErrorMessage`, `RejectMessage`, `SessionAbortMessage` all exist.
The `bungee.proto → proof/common.proto` rename does not affect them.

### Merged manually (feature wins)

- `service/crash_recovery.proto`: added donor's CON-003 preservation note
  + `@deprecated` comments on service and 3 RPCs. No message/rpc changes.
- `buf.yaml`: added lint exceptions `RPC_REQUEST_STANDARD_NAME`,
  `RPC_RESPONSE_STANDARD_NAME` (donor had a duplicate entry; kept one).
- `.cspell.json`: added words `temporalio`, `IJWS`, `behaviour`, `acked`,
  `belchior`, `synchronisation`, `PONR`, `ponr`. Skipped donor's deletions.
- `package.json` (satp-hermes): added `@temporalio/{activity,client,worker,workflow}`
  @ 1.15.0 (deps) + `@temporalio/testing` @ 1.15.0 (devDeps) +
  `test:integration:crash-recovery` script. **All other donor package.json
  changes rejected** (superseded renames `@hyperledger/*` @ 2.1.0, older
  opentelemetry/js-yaml/uuid pins, multi-arch docker removals, etc.).
- `package.json` (test-tooling): added `@temporalio/testing` @ 1.15.0
  (devDeps) only.
- `buf.gen.yaml`: **left at feature version**. Donor had removed the
  `protoc-gen-connect-es` plugin and switched to
  `./node_modules/.bin/protoc-gen-es`; adopting that with `clean: true`
  would delete all existing tracked `*_connect.ts` files. Feature's
  generator config works as-is (verified below).

### Generated + lockfile

- `yarn install` regenerated `yarn.lock`: +790/−4 lines, additions only
  (4 lines were descriptor merges, no version changes — reviewed).
- `yarn run codegen:proto` (buf) succeeded; produced new
  `crash_recovery_log_pb.ts`, `crash_recovery_subprotocol_{pb,connect}.ts`,
  `rollback_subprotocol_{pb,connect}.ts`, `protocol_messages_{pb,connect}.ts`
  and updated `crash_recovery_{pb,connect}.ts` (deprecation comments).
  Generated via buf, not ported, per plan.

### Known pre-existing issue (not ours)

- `yarn run lint:protobuf` reports 1 error:
  `v13/proof/common.proto` package `cacti.satp.v13.view` must be in
  directory `cacti/satp/v13/view` — present on the untouched feature tip
  too (consequence of the `bungee.proto → proof/common.proto` rename).
  Codegen is unaffected.

## Phase 1 verification

- `yarn run configure` (full install + `tsc` build of all workspaces): OK.
- `yarn run test:unit` (satp-hermes): **40/40 suites, 500/500 tests PASS.**
  (First attempt before `configure` failed on missing built workspace
  dists — environment issue, resolved by configure.)

## State

- Branch `crash-recovery` @ `a6ed248f2` + uncommitted Phase 1 changes.
- Nothing committed (AGENTS.md forbids agent commits — human commits).
- Rollback: `backup/crash-recovery-pre-rebase`.

## Next

- Phase 2: `temporal/**` runtime + gateway wiring (commit 2).
- Phase 3: tests, CI job, docs (commit 3).

---

# Addendum — Lint fix + Phase 2 (2026-09-10)

## Lint fix (pre-existing issue resolved)

- `v13/proof/common.proto`: package `cacti.satp.v13.view` →
  `cacti.satp.v13.proof` to match its directory. Nothing imported the
  file outside generated code; `yarn lint:protobuf` now passes and
  `codegen:proto` regenerated `proof/common_pb.ts`.

## Phase 2 — Temporal runtime + gateway wiring (DONE, uncommitted)

### Ported wholesale (from `6bb36ff08`)

- `packages/cactus-plugin-satp-hermes/src/main/typescript/temporal/**`
  (activities x5, workflows x5, worker, otel interceptor)
- `packages/cactus-test-tooling/src/main/typescript/temporal/temporal-test-server.ts`
- `docker-compose-satp.yml`: added `postgres`, `temporal`, `temporal-ui`
  services + `TEMPORAL_{ADDRESS,NAMESPACE,TASK_QUEUE}` env (donor file was
  purely additive vs feature — checked out whole)
- `core/crash-management/crash-handler.ts`: donor version (Temporal
  workflow signals on Recover/Rollback + connect v2 service cast)
- `core/stage-handlers/protocol-message-handler.ts`: new donor file

### Woven manually (feature = base, crash-recovery intent only)

- `satp-manager.ts`: register `ProtocolMessageHandler` after stage handlers
- `gateway-orchestrator.ts`: `transportProtocol` + `createProtocolServiceClient`
  + `clients.set("protocol", ...)` + import. **Skipped** donor's
  security/TLS (`ISATPSecurityOptions`) changes — not crash-recovery scope
- `plugin-satp-hermes-gateway.ts`: `temporalAddress?: string` config field,
  `enableCrashRecovery` no longer throws — constructs `CrashManager` via
  `ICrashRecoveryManagerOptions`
- `plugin-satp-hermes-gateway-cli.ts`: pass `temporalAddress` (config or
  `TEMPORAL_ADDRESS` env) to validator
- `validate-satp-enable-crash-recovery.ts`: true ⇒ requires Temporal address;
  kept feature's `TypeError` message style for invalid types
- `services/monitoring/monitor.ts`: added crash-recovery metrics block only
  (donor's otel 1.x downgrade rejected — feature wins)
- `core/crash-management/rollback/stage1-rollback-strategy.ts`: use
  `rollbackState.sessionId` in error-path log entries (donor bug fix)
- `public-api.ts`: **unchanged** — neither side exports temporal symbols;
  feature version kept (donor's removals rejected)

### API-drift fixes

- Import scope fixes (donor used superseded `@hyperledger/*` scope):
  `protocol-message-handler.ts`, `temporal-test-server.ts` →
  `@hyperledger-cacti/cactus-common`
- `validate-satp-enable-crash-recovery.test.ts`: replaced the
  "not yet supported" expectation with new contract (throws without
  Temporal address; passes with one) — the only unit test whose asserted
  behaviour intentionally changed

### Explicitly skipped (feature wins, per plan skip-list)

- donor security work (TLS/OAuth2/classified-keys/JWS flags) in gateway +
  orchestrator; audit/oracle repository removals; `@hyperledger/*` renames;
  otel 1.x API downgrade; shutdown-hook restructuring

## Phase 2 verification

- `lint:protobuf`: PASS (0 errors)
- `codegen:proto`: PASS (idempotent)
- satp-hermes `test:unit`: **40/40 suites, 501/501 tests PASS**
- Root `yarn tsc` (all workspaces incl. test-tooling): **0 errors**

## State

- Branch `crash-recovery` @ `a6ed248f2` + uncommitted Phase 1+2 changes
  (~37 files, +3200/−50). Nothing committed — human commits.
- Rollback: `backup/crash-recovery-pre-rebase`

## Next

- Phase 3: crash-recovery tests, CI job, docs (commit 3)

---

# Addendum 2 — follow-up fixes + Phase 3 (2026-09-11)

## Follow-up fixes (user-requested)

- **`as any` removals**: `crash-handler.ts` — dropped the `svc = CrashRecoveryService
  as any` cast + `as any` on the handlers object (generated `GenService` is
  directly accepted by connect v2 `router.service`, same as stage handlers).
  `gateway-orchestrator.ts` — dropped `as unknown as
  ConnectClient<SATPServiceInstance>` on the protocol client.
- **Rename**: `ProtocolMessageHandler` → `ProtocolErrorMessageHandler`
  (protocol-message-handler.ts, satp-manager.ts).
- **Proto lint convention**: removed `RPC_REQUEST_STANDARD_NAME` /
  `RPC_RESPONSE_STANDARD_NAME` exceptions from `buf.yaml`. Renamed RPCs to
  match their message names: `Recover`→`RecoverV2`, `RecoverSuccess`→
  `RecoverSuccessV2` (crash_recovery_subprotocol.proto), `Rollback`→
  `RollbackV2` (rollback_subprotocol.proto).
- **Removed deprecated v1 crash-recovery protobufs**: `CrashRecoveryService`
  + `Recover{Request,Response}`, `RecoverSuccess{Request,Response}`,
  `Rollback{Request,Response}` deleted from `crash_recovery.proto`
  (`PersistLogEntry`, `RollbackLogEntry`, `RollbackState` kept — used by the
  rollback strategies). NOTE: runtime callers (crash-handler, client-service,
  server-service, crash-manager) still reference the deleted V1 generated
  types — **this migration to the V2 sub-protocol messages is still open**;
  codegen was not run after this edit yet.
- **Temporal TLS key type**: added
  `GatewayKeyPurpose.SECURE_CONNECTION_TEMPORAL` to `core/types.ts`
  (mTLS client cert for the gateway↔Temporal gRPC connection).
  Gateway-wide TLS support (HTTPS GOL server, TLS transports) still open.
- **`temporalAddress` typing**: new `GrpcAddress = \`${string}:${number}\``
  type in `core/types.ts`; `SATPGatewayConfig.temporalAddress?: GrpcAddress`.
  (Not `Address` — that type is for gateway HTTP endpoints only.)
- **test-tooling**: `TemporalTestServer` exported from `public-api.ts`
  (class was ported in Phase 2).

## Phase 3 — crash-recovery integration tests (DONE for tests scope)

- `jest.config-integration-crash-recovery.ts` (donor config, adjusted paths).
- `src/test/typescript/integration/crash-recovery/besu-besu-crash-recovery-transfer.test.ts`
  — Besu→Besu transfer scenarios driven by the embedded `TemporalTestServer`
  (time-skipping, no Temporal Docker):
  1. Temporal server info obtainable + phase-1 (stage-0) crash → recovery
     workflow times out → rollback child workflow runs; Besu balance intact.
  2. Crash in stage 2 → rollback executes stage-2 compensation, ROLLBACK +
     ROLLBACK-ACK complete; balance intact.
  3. Crash in stage 3 → same, stage-3.
  4. Crash in stage 1 → rollback executes; no ack ⇒ non-retryable
     `RollbackAckTimeout` (PONR guard); balance intact.
- Recovery/rollback *workflows* run for real (production code); activities
  are jest doubles (gateway Temporal worker bootstrap not yet wired).

## Verification

- `tsc` (satp-hermes + test-tooling): 0 errors
- `test:integration:crash-recovery`: **4/4 PASS** (~59 s, Besu via Docker)
- `test:unit` (satp-hermes): 40/40 suites, 501/501 PASS

## Still open in Phase 3 (per plan)

- CI job (`run-satp-tests-integration-crash-recovery`) — requires approval to
  edit `.github/workflows/`
- Docs (crash-recovery-temporal.md, knowledge base, diagrams, ADR, QA trail)
- Unit tests from donor (crash-manager-init, otel interceptor, etc.)
- V1→V2 crash-recovery message migration (see note above)

---

# Addendum 3 — fully-real Phase 3 integration tests + V1→V2 migration (2026-09-11)

## V1→V2 crash-recovery protobuf migration (completed)

- Deprecated v1 messages removed from `crash_recovery.proto`; `codegen:proto`
  regenerated. Runtime migrated to the V2 sub-protocol types:
  - `client-service.ts`: builds `RecoverV2Request`, `RecoverSuccessV2Request`,
    `RollbackV2Request` (senderSignature, contextId from
    `transferContextId`, int64 fields as BigInt).
  - `server-service.ts`: rewritten — handles both sub-protocol services
    (`CrashRecoverySubProtocolService` + `RollbackSubProtocolService`) with
    session lookup + signature verification (incl. RECOVER-UPDATE persisting
    the received `LogDiff` to the local repository).
  - `crash-handler.ts`: routes both services; Temporal signals kept.
  - `crash-manager.ts`: uses `recoverV2`/`recoverSuccessV2` and a new
    "rollback" client (`rollbackV2`); log-diff reconstruction moved to the
    Temporal crash-recovery workflow; `verifySignature` extended to support
    the `senderSignature` field.
  - `gateway-orchestrator.ts`: "crash" client → CrashRecoverySubProtocolService;
    new "rollback" client → RollbackSubProtocolService (shared /crash route).

## Integration test — fully real (no jest mocks of Temporal/activities)

`besu-besu-crash-recovery-transfer.test.ts` now wires the REAL production
components: real embedded Temporal test server + real Worker with the
production workflow bundle, real activities (`makeCrashRecoveryActivities`,
`makeLogStorageActivities`) bound to a real `CrashRecoveryHandler`,
`CrashRecoveryServerService/ClientService`, real `RollbackStrategyFactory`
and real `BridgeManager` (deployed Besu leaf + wrapper contracts), real knex
local log repository, real signer. Scenarios perform real on-chain effects:

1. Phase-1 (stage-0) crash: recovery times out → rollback child runs
   (NO_ACTION_REQUIRED) — owner balance intact (100).
2. Stage-2 crash: wrap+lock 100 tokens on the real bridge; stage-2 rollback
   strategy UNLOCKS them back — owner balance restored (200 after +100 mint).
3. Stage-3 crash: lock+burn 100; stage-3 strategy MINTS back to the bridge —
   supply restored, owner balance unchanged.
4. Stage-1 crash: stage-1 rollback executes; no ROLLBACK-ACK ⇒ non-retryable
   `RollbackAckTimeout` (PONR guard); balance intact.

## Production bug fixes required to make the real flow work

- `stage{0,2,3}-rollback-strategy.ts`: network lookup used the network id
  string cast as `ledgerType` — added `resolveNetworkId()` resolving the id
  against `bridgeManager.getAvailableEndPoints()`.
- `stage{0,1,2,3}-rollback-strategy.ts`: rollback handler bodies were
  fire-and-forget (`context.with(ctx, async () => …)` without return) —
  rollback effects/entries happened after the method returned. Added
  `return` so strategies await their ledger operations.

## Verification (final)

- `test:integration:crash-recovery`: **4/4 PASS** (real Temporal + real Besu)
- `tsc` (satp-hermes): 0 errors
- `test:unit` (satp-hermes): 40/40 suites, 501/501 PASS

---

# Addendum 4 — Temporal bootstrap + Phase 3 leftovers (2026-09-11)

## Item 3 — Gateway Temporal worker bootstrap (DONE)

- `CrashManager`: new `startTemporalWorker()` / `shutdownTemporalWorker()`.
  `ICrashRecoveryManagerOptions` extended with `temporalAddress` and
  optional `stageHandlers`.
- `temporal/worker.ts`: stage handlers optional — protocol activities are
  only registered when all four stage handlers are provided.
- `SATPGateway` (enableCrashRecovery): resolves the four stage handlers from
  the SATPManager handler map, passes `temporalAddress` (config → env →
  localhost:7233), starts the worker (fire-and-forget run loop) and registers
  an `onShutdown` hook to gracefully stop it.
- Accessors added: `SATPManager#getHandlers()`, `BLODispatcher#satpManager`.

## Item 2 — Phase 3 leftovers (DONE)

### Unit tests (ported from donor, adapted)

- `unit/crash-recovery/`: crash-manager-init, crash-recovery-proto-structures,
  otel-activity-interceptor, stage-rollback-strategies,
  validate-satp-enable-crash-recovery-temporal
- `unit/protocol-message-service.test.ts`,
  `unit/stage-handlers/protocol-message-handler.test.ts`
- Adaptations: import scope fix (crash-manager-init), class rename
  (ProtocolErrorMessageHandler), proto-structures expectations updated to the
  renamed RPCs (recoverV2 / recoverSuccessV2 / rollbackV2).

### Docs (ported from donor, feature wins)

- `docs/adr/adr-0001-satp-v02-to-v13-upgrade-plan-audit.md`
- `packages/cactus-plugin-satp-hermes/docs/plans/crash-recovery/crash-recovery-temporal.md`
- `docs/knowledge/{ietf-crash-recovery,integration-architecture,temporal-ts}.md`
- `docs/temporal/{deployment-guide,workflows-and-activities}.md`
- `docs/testing/v13-temporal-regression.md`
- `docs/v13/{breaking-changes,migration-guide}.md`
- `docs/plans/update-v2-to-v13/*` (QA audit trail), `plan/process-satp-hermes-qa-review-1.md`
- 10 `docs/diagrams/temporal-*.mmd` diagrams
- README/ARCHITECTURE/CONTRIBUTING: temporal doc links + regression-sweep note
  merged manually (donor's full README restructure and security sections skipped)

### CI

- New `run-satp-tests-integration-crash-recovery` job in
  `.github/workflows/satp-hermes-workflow.yaml` (Besu image + jest-runner,
  JEST_TEST_PATTERN=integration/crash-recovery). YAML validated. (Approved by Rafael.)

## Verification

- `tsc` satp-hermes: 0 errors; root `tsc --build`: 0 errors
- `test:unit`: **46/46 suites, 557/557 tests PASS** (+56 donor tests)
- `test:integration:crash-recovery`: **4/4 PASS** (re-verified after bootstrap wiring)

## Next

- Phase 4: lint, codegen idempotency, gateway integration regression, topology proof
