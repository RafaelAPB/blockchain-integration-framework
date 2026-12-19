# Work Log — Adversarial-Review Remediation of crash-recovery (2026-09-15)

Branch: `crash-recovery` @ `3d4b933e9` (+ uncommitted remediation work).
Trigger: adversarial review of commit `3d4b933e9` "feat(satp-hermes): update
crash recovery" — verdict "not mergeable", 8 critical / 10 high / 7 medium /
6 low findings. All review claims were re-verified firsthand before fixing
(two corrections: no PONR guard exists to defeat — the real damage of the
stage misclassification is wrong rollback-strategy selection; and
`fetchLogsFromSequence` still exists, so server-side reconstruction was
restorable). Approved plan: Phase 0 guardrails → Phase 1 wire the Temporal
path → Phase 2 true e2e regression test → Phase 3 docs. Execution used three
parallel subagents on disjoint file sets plus direct work on the hub files.

## Phase 0 — Guardrails (COMPLETE, all unit tests green)

| Finding | Fix | Where |
|---|---|---|
| C1 route wipe | `addHandlers` merges instead of replacing; added `getHandlerKeys()` | `gateway-orchestrator.ts:254` |
| C4 empty sessions map | `sessions` option on `ICrashRecoveryManagerOptions`; plugin passes `satpManager.getSessions()` (accessor already existed) | `crash-manager.ts`, `plugin-satp-hermes-gateway.ts` |
| C8 stage misclassification | `getCrashedStage` stage-1 completeness no longer requires `transferProposalRejectMessageHash` (INIT-ACCEPT flow never sets it). Rejected sessions still classify STAGE_1 (no-ledger strategy) | `session-utils.ts:1084` |
| @temporalio skew | cactus-test-tooling `@temporalio/testing` 1.15.0 → 1.23.0 (+ yarn install) | `cactus-test-tooling/package.json` |
| lint | removed unused `MessageStagesHashes` import from old integration test | (file since rewritten) |
| compose dead on arrival | `temporal-namespace-setup` init container (`tctl ns create satp-recovery`); postgres host port 5432→55432; fixed `3012:4010` comment | `docker-compose-satp.yml` |

New tests: `unit/crash-recovery/get-crashed-stage.test.ts` (7 tests),
handler-merge + shared-sessions tests in `crash-manager-init.test.ts`.

## Phase 1 — Temporal path wired end to end (COMPLETE)

Executed as 3 parallel agents (disjoint files, pinned contracts) + hub work.

**Agent A (stage0 + control-RPC auth):**
- `sessionData.role` assigned at creation: CLIENT in `stage0-client-service`,
  SERVER in `stage0-server-service` (recreateSession requires role, so this
  also unblocks post-crash reconstruction).
- `senderGatewayNetworkId` no longer set to the approve/spender contract
  address; set to the sender asset's network id (what `resolveNetworkId` can
  actually resolve).
- Reject/Error/Abort control RPCs: optional `signer`/`pubkeys` handler
  options; strict mode verifies signatures (refuses unsigned), never touches
  sessions on failure; terminal-state sessions (COMPLETED/RECOVERED) can no
  longer be deleted remotely in any mode. 23/23 unit tests.

**Agent B (temporal layer):**
- `temporal/workflow-ids.ts` — single source of workflow-id conventions
  (`crash-recovery-<id>`, `rollback-<id>`).
- `crashRecoveryChildWorkflow` rewritten to the real §5.3 flow: send RECOVER
  (real transport, ack-checked) → wait `recoverUpdate` signal → apply diff
  (idempotent) → send RECOVER-UPDATE-ACK → wait `recoverSuccess` → RECOVERED;
  timeouts hand off to an ABANDON-policy rollback child with a deterministic
  workflow id (no more parent-kill of mid-ledger-op children, C6).
- `rollbackWorkflow` honest outcomes: local FAILED, missing ack, and
  counterparty failure are three distinct non-retryable failures; no more
  blind ack-wait.
- `satpTransferWorkflow` (the forward-driving duplicate of the dispatcher)
  deleted; bundle root is now a barrel exporting all workflows incl.
  heartbeat/backup (previously unresolvable by the worker). Deprecation of
  `protocol-activities.ts` → deleted.
- Activities really TRANSMIT via orchestrator channels; `SessionRoleUnspecified`
  fails loudly instead of silently no-op rollback (C5); rollback idempotence
  via session-state REJECTED guard; cleanup parity with legacy.
- `applyLogDiffActivity` + RECOVER-UPDATE persistence use new
  `ILocalLogRepository.upsert` (`onConflict("key").merge()`) — replay-safe (fixes
  PK-violation-on-retry).
- monitor activities signal the real workflow id (was `satp-transfer-${id}`,
  matchable by nothing); error-swallow fixed (`WorkflowNotFoundError` casing).
- `createSatpTemporalWorker` returns a handle (`run`/`shutdown`) that awaits
  the run loop and closes both connections; no `process.env` mutation.

**Agent C (crash sub-protocol services):**
- `CrashRecoveryHandler` requires a `WorkflowClient` (was omitted → dead
  signal bridge, C2); inbound RECOVER-UPDATE / RECOVER-SUCCESS / ROLLBACK-ACK
  are bridged as signals to the real per-session workflow ids.
- `handleRecover` restored (C3): verifies, acks, then fetches
  `fetchLogsFromSequence` and PUSHES a signed RECOVER-UPDATE to the crashed
  gateway; `handleRecoverUpdateAck` pushes RECOVER-SUCCESS; inbound
  RECOVER-SUCCESS marks the session RECOVERED.
- `handleRollback` truthful (C7): idempotent on retry, executes the local
  strategy, answers `success`/`failedActions` honestly, sets session REJECTED.
- `BigInt("")` guard for pre-message timestamps.

**Hub work (direct):**
- `crash-manager.ts` rewritten: real `WorkflowClient` (lazy `Connection`),
  detection starts/attaches the per-session workflows (no more dead direct
  senders), `recoverSessions` reconstructs ALL sessions from the DB (latest
  snapshot per session, `SessionData.fromJson`) and arms ONE scheduler that
  scans all sessions with per-session error isolation, `checkCrash` excludes
  terminal states and requires staleness, worker lifecycle via handle.
- `resolveNetworkId` throws with the registered-id list instead of returning
  `networkIdString as LedgerType` (silent garbage).
- Proto: `RollbackV2Response` gained `bool success` + `repeated string
  failed_actions`; **buf codegen pipeline repaired** (plugins must be the
  package's own protoc-gen-es@2.2.2 / protoc-gen-connect-es@1.6.1 — the pnpm
  store shims were broken; reconstructed real entry scripts; verified
  `buf generate` is byte-idempotent against committed generated code).

**Integration gate reached:** `yarn tsc` clean; **47/47 unit suites,
579/579 tests green** (one legacy assertion updated: services.test.ts
asserted the OLD approve-address pollution as expected behavior).

## Phase 2 — True e2e regression test (IN PROGRESS — machinery proven, 1 blocker left)

`besu-besu-crash-recovery-transfer.test.ts` fully rewritten: two gateway
sides, each hosting the production `CrashRecoveryHandler` on real
express+connect-rpc under `/crash`, each with its own SQLite log DB; the
client side is a real `CrashManager` (worker + reconstruction + detection).
Crash = rows in the DB only; recovery = production reconstruction →
detection scheduler → workflow → real RPCs. The test never starts/signals a
workflow. Scenario 1: forward recovery to RECOVERED with log-diff applied
(asserted in DB). Scenario 2: no counterparty diff → timeout → REAL stage-2
unlock on Besu asserted by owner-balance restoration.

Debug iterations (each fixed a real defect):
1. `beforeAll/afterAll` had been dropped in the rewrite → restored.
2. `worker.ts` dialed `localhost:7233` for its client connection even with a
   provided connection → reuse provided connection (also added
   bring-your-own connection seams to `CrashManager`/worker for tests).
3. `server-service` helpers hardcoded the server view — the SAME class
   answers inbound RPCs on the crashed CLIENT gateway too → role-aware
   `requireSessionDataView`/`counterpartyPubkey`; `getCrashClient` tries both
   network-id fields; `handleRollback` executes with the session's real role.
4. Test mesh had `connectedDLTs` swapped → getChannel never resolved.
5. Two scenarios shared one task queue → overlapping-worker rejection →
   unique queue per mesh.
6. **Production bug (beyond the review):** the logs table stores
   `Date.now().toString()` and `checkCrash` parsed it with
   `new Date("1726…")` → Invalid Date → staleness NEVER triggered; crash
   detection was dead on arrival even with sessions present. Fixed to parse
   numeric-first.
7. **Production bug (beyond the review):** `verifySignature` fails after a
   binary wire roundtrip for messages with nested messages/bytes (locally
   created vs deserialized instances stringify differently). Proven by a
   sandboxed repro test. Fix: canonical proto-JSON signing — new
   `signProtoMessage`/`verifyProtoMessage` in `gateway-utils` (toJson-based,
   signature field emptied, deterministic). client-service switched (4 sign
   sites). **server-service switch is the immediate next step** (requireVerifiedSender
   + 2 push sites + handleRollback inline verify), then rerun.

Current e2e status: reconstruction ✓, detection ✓, workflow start ✓, RECOVER
over real transport ✓, server log-diff push ✓, rollback handoff ✓, real
stage-2 ledger rollback reached ✓ (blocked in scenario 1 only by its
asset-less fabricated session — expected). Remaining: finish the canonical
signature switch, rerun to 2/2 green.

## Phase 3 — Docs (PARTIAL)

- `docs/testing/v13-temporal-regression.md` written (README link now
  resolves); describes the true e2e sweep, compose namespace setup, and the
  regression rationale.
- `plan/LOG-phase-0-1.md` addendum with corrections (1.23.0 not 1.15.0; docs
  were NOT ported; earlier test-authenticity claims overstated) — pending
  final e2e numbers.

## Still open / parked (documented, not silently dropped)

- heartbeat-monitor & backup-gateway workflows: wired ids/exports but not
  started in production (parked follow-up).
- OTel interceptor extract-only (no header injection); cert-chain validation
  is string comparison — parked.
- Server response signatures (`serverSignature`) not verified by clients yet.
- sendRollbackActivity reads task queue from env in monitor path (minor).

## File map (changed by this remediation)

- Production: gateway-orchestrator, crash-manager, plugin-satp-hermes-gateway,
  satp-manager (getSessions used), gateway-utils, session-utils,
  crash-handler, server-service, client-service, protocol-message-handler,
  stage0-client/server-service, temporal/{worker,workflow-ids}.ts,
  temporal/workflows/{satp-transfer,crash-recovery,rollback}-workflow.ts,
  temporal/activities/{crash-recovery,log-storage,monitor}-activities.ts,
  repository interface + knex impl, rollback_subprotocol.proto + generated,
  docker-compose-satp.yml.
- Deleted: temporal/activities/protocol-activities.ts.
- Tests: get-crashed-stage.test.ts (new), crash-manager-init.test.ts (+
  merge/shared-sessions), protocol-message-handler.test.ts (+10),
  services.test.ts (corrected assertion), repro-verify.test.ts (wire-signature
  regression repro), besu-besu-crash-recovery-transfer.test.ts (rewritten).
- Docs: docs/testing/v13-temporal-regression.md (new).

---

# Round 2 — second adversarial review of the remediation (2026-09-15)

Three fresh reviewer agents audited the remediated tree (core wiring /
temporal+protocol / tests+CI+docs), with executed repros. Verdict: the
core runtime wiring is real and verified (handler merge, canonical
sign/verify matrix, workflow ids/signals, session-map sharing, workflow
determinism, scheduler singleton, checkCrash timestamp parsing), BUT four
production-correctness gaps remain, and the e2e masked three of them by
fabricating crash state in a friendlier format than production writes.

## Confirmed CRITICAL (still open)

- **R2-C1 snapshot format mismatch**: production persists
  `safeStableStringify(sessionData)` (emits `$typeName`, numeric enums), 83
  call sites; `recoverSessions` reads with `fromJson(SessionDataSchema, ...)`
  which rejects the unknown `$typeName` key → 0 sessions reconstructed,
  detection never arms. The e2e writes `toJson(...)` format — a format no
  production code produces — masking this entirely. (Verified firsthand.)
- **R2-C2 client role assignment is dead code**: role=CLIENT assignment sits
  inside `if (sessionData.id != response.sessionId)` (stage0-client-service
  ~430-455) but the server echoes the client's session id, so the branch
  never runs → client sessions stay UNSPECIFIED → recreateSession throws
  "Invalid gateway type!" and the activity role-guard fails. Client-gateway
  crashes can neither recover nor roll back. (Verified firsthand.)
- **R2-C3 detection arming/bootstrap**: scheduler only armed when the DB had
  sessions at process start (live sessions created later are never covered);
  bootstrap is fire-and-forget with an unconditional "workflows are active"
  success log — Temporal down at boot = recovery silently disabled forever.
- **R2-C4 server half of the approve-address pollution**: stage0-server-service:677
  still sets `recipientGatewayNetworkId = bridge.getApproveAddress(...)`;
  the client copies it from the response → counterparty channel resolution
  and server-side rollbacks resolve to a contract address. Only the sender
  half was fixed in round 1. (Verified firsthand.)

## Confirmed HIGH

- **R2-H1 control-message auth is dead in production**: satp-manager builds
  ProtocolErrorMessageHandler without signer/pubkeys AND senders never sign
  Reject/Error/Abort — strict mode is unreachable; unauthenticated session
  deletion persists (terminal-state guard is the only protection).
- **R2-H2 terminal-state guard omits REJECTED** (protocol-message-handler
  isTerminalState) — REJECTED sessions deletable → retried ROLLBACK then
  fails "Session not found".
- **R2-H3 worker shutdown closed caller-provided connections** — FOUND
  INDEPENDENTLY BY THE E2E during this round ("Client already closed" in
  scenario 2) and FIXED (both closes now inside the `!config.connection`
  guard). Reviewer read the pre-fix tree; resolved in final tree.

## Confirmed MEDIUM (open, from temporal/protocol reviewer)

- Terminal state (REJECTED/RECOVERED) never persisted to the DB — every
  idempotence guard evaporates on restart (double-mint risk on stage-3).
- Scheduler retry loop can re-arm recovery while a timeout-triggered
  rollback child runs; failed rollbacks re-trigger every 2 s forever.
- `startRollbackChild` catch-all swallows genuine start failures (should
  catch only WorkflowExecutionAlreadyStartedError by name).
- Signal bridges are fire-and-forget: a wake-up landing before the workflow
  exists is lost (monitor's signalWithStart pattern is the fix).
- Activities resolve transport via recipientGatewayNetworkId only — wrong
  field for SERVER-role views (server-service got the candidate loop;
  activities didn't).
- handleRollback with UNSPECIFIED role answers success for a no-op (activity
  path fails loudly; RPC path doesn't).
- readLogsNotProofs never returns sequenceNumber (latest-pick is inert luck
  on SQLite bare-column-with-MAX); sessionID/sessionId casing is
  SQLite-only-lucky (breaks on Postgres repos).
- compose `depends_on` for temporal-namespace-setup needs
  `condition: service_completed_successfully` (currently start-order only).
- Heartbeat monitor (parked) compares ISO cutoff vs numeric timestamps —
  latent misfire when unparked.
- e2e scenario 1 races the time-skipping server's auto-advance (30 s
  condition vs real-HTTP signal travel) — passed twice, still a flake risk.
- e2e uses a fake ccManager where the real SATPCrossChainManager is cheap.

## Already fixed during this round (found via the e2e, pre-empting reviewers)

- Double hex-encoding: client-service wrapped the new hex-returning
  signProtoMessage in the legacy bufArray2HexStr → 128-byte garbage
  signatures ("Expected signature to be an Uint8Array with length 64").
  E2E run 12 caught it; fixed (all 4 sites).
- Worker shutdown closing the shared test-server connection (R2-H3, above).

## E2E status

- Run 14: **2/2 PASS** (forward recovery 3.5 s; stage-2 real rollback with
  balance restoration 42 s). But per R2-C1/C2/C4 the fixtures are friendlier
  than production; the suite must be re-based on production-format snapshots
  (and ideally a production-format write helper) before its regression
  claims hold.

## Next (priority order)

1. Fix R2-C1: parse production-format snapshots (strip `$typeName` /
   fromJson with ignoreUnknownFields, or better: change the writers to
   persist canonical toJson AND parse both shapes during transition).
2. Fix R2-C2: assign role=CLIENT unconditionally on the client stage-0 path
   (both session-creation branches).
3. Fix R2-C4: apply the same networkId fix to recipientGatewayNetworkId on
   the server stage-0 path; pin with a services.test assertion on the
   server response.
4. R2-C3: arm the scheduler unconditionally at worker start; retry/annotate
   bootstrap honestly.
5. Re-base the e2e fixtures on production-format snapshot writes (use the
   production serialization helper), re-run to 2/2.
6. Then the MEDIUM list (persist terminal state; retry-loop convergence;
   signalWithStart bridges; activities candidate loop; handleRollback role
   guard; compose depends_on condition; REJECTED in isTerminalState).

---

# Round 3 — third adversarial review of the remediated tree (2026-09-16)

Scope reviewed: `42c541591` ("fededback on crash recovery" — the commit that
landed Round 1/2 remediation) plus uncommitted fixes from this round. Every
prior-round claim was re-verified firsthand against the current tree before
acting; two findings that Round 2 had verified were CONFIRMED STILL OPEN in
the committed tree, and one (R2-C1) was re-proven with an executed repro
against the package's own @bufbuild/protobuf 2.2.2 + safe-stable-stringify
2.5.0. Four NEW findings were found this round (N1–N4 below).

## Status of Round 2 findings (verified this round)

| ID | Status in `42c541591` | Action this round |
|---|---|---|
| R2-C1 snapshot format mismatch | **STILL OPEN** — `recoverSessions` used plain `fromJson`; repro: `fromJson(SessionDataSchema, JSON.parse(safeStableStringify(sessionData)))` throws `key "$typeName" is unknown` → 0 sessions reconstructed after restart, detection silently dead. (Note: bigint fields DO survive safeStableStringify 2.5.0; the `$typeName` key is the sole blocker.) | **FIXED (F1)** — `fromJson(..., { ignoreUnknownFields: true })`; both production and canonical formats verified parsing with role/state/lastSequenceNumber intact. |
| R2-C2 client role dead code | **STILL OPEN** — server echoes the client's session id (`stage0-server-service:481`), so `sessionData.id != response.sessionId` never holds and the role=CLIENT assignment inside that branch (stage0-client-service:454) never ran. | **FIXED (F2)** — role=CLIENT assigned unconditionally after the branch. |
| R2-C4 recipient networkId pollution | **STILL OPEN** — `stage0-server-service:677` still set `recipientGatewayNetworkId = bridge.getApproveAddress(...)`; client copies it at `stage1-client-service:356`. | **FIXED (F3)** — set to `receiverAsset.networkId.id` (mirror of the round-1 sender-side invariant); bridge-endpoint resolution kept as an early validation. |
| R2-C3 detection arming/bootstrap | **STILL OPEN** — scheduler armed only when `recoverSessions` found DB sessions; fresh gateway = live sessions never monitored; plugin logged "workflows are active" unconditionally on a fire-and-forget bootstrap. | **FIXED (F8)** — `initializeCrashDetection()` (idempotent) now runs unconditionally in `startTemporalWorker`; plugin wording made honest ("bootstrapping … (async)"), failure log says recovery is NOT active. |
| R2-H1 control-message auth dead | **STILL OPEN (parked, unchanged)** — satp-manager:252 builds ProtocolErrorMessageHandler without signer/pubkeys; no production sender of Reject/Error/Abort exists (only public-api re-export), so enabling strict receive-side auth was kept parked to avoid breaking SDK-driven flows without a sender-side signing story. | Recorded; see Remaining risks. |
| R2-H2 REJECTED not terminal | **STILL OPEN** — `isTerminalState` = COMPLETED ∥ RECOVERED; REJECTED sessions remained remotely deletable → retried ROLLBACK fails "Session not found" forever. | **FIXED (F4)** — REJECTED added; tested in auth + legacy modes (reject + abort). |
| R2 mediums (terminal persistence, signal bridges, activities transport candidate loop, readLogsNotProofs casing/Postgres, compose depends_on, heartbeat ISO-vs-numeric) | open | partially addressed / re-assessed — see Remaining risks. |

## New findings this round (all verified firsthand)

| ID | Sev | Where | Issue | Action |
|---|---|---|---|---|
| N1 | P1 | server-service.ts `handleRecoverUpdate` | Entries were persisted with NO validation: any entry naming a DIFFERENT session (cross-session log injection) or any sequenceNumber landed in the log table via upsert — and the log table is the source of truth for post-restart reconstruction, so a crafted snapshot row can flip another session's reconstructed state (e.g. fake COMPLETED → recovery never triggers, assets stuck). Works even though the request is correctly signed. | **FIXED (F5)** — entry.sessionId must equal req.sessionId; sequenceNumber must be a non-negative safe integer; violations abort the request before any persistence. |
| N2 | P1 | crash-manager.ts `runRecoveryWorkflow`/`runRollbackWorkflow` | Default `WorkflowIdReusePolicy` (ALLOW_DUPLICATE_FAILED_ONLY) means `start()` throws AlreadyStarted for a CLOSED prior run too; the fallback then attaches via `getHandle().result()` which resolves immediately with the stale outcome — a session that re-crashes after a successful recovery is "recovered" again without any new workflow running. | **FIXED (F7a)** — explicit `WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE` on both starts; AlreadyStarted can now only mean an OPEN run, for which attaching is correct. |
| N3 | P1 | crash-manager/worker/compose defaults | Task queue `satp-crash-recovery` shared by all gateways in a single-Temporal deployment: gateway B's worker can execute gateway A's recovery workflow against B's session map/repositories/ledger bridges ("Session not found" non-retryable failure, or compensations resolved from the wrong side). | **FIXED (F6)** — env/default queue is suffixed with the instance id (`<queue>-<instanceId>`); explicit constructor option honored verbatim (test meshes); plugin no longer pins the shared env queue; monitor-activities receives the worker's actual queue instead of re-reading env (removes a parked-monitor footgun). |
| N4 | P1 | crash-recovery-workflow.ts `startRollbackChild` | Catch-all `catch {}` swallowed EVERYTHING (per R2 medium, re-verified): a rollback handoff that failed to start (queue with no worker, namespace gone) silently turned a timeout into a phantom "handed off". | **FIXED (F7b)** — only `ApplicationFailure` with type `WorkflowExecutionAlreadyStartedError` is tolerated; everything else propagates. Plus ALLOW_DUPLICATE on the child start (same closed-run hazard as N2). |
| N5 | P2 | crash-manager.ts tick loop | A permanently failing rollback re-triggered every 2 s forever — repeated ledger compensations (stage-2 `unlockAsset` is not verified idempotent) with no backoff. | **FIXED (F10)** — per-session exponential backoff (30 s × 2^n, cap 10 min) recorded on failed recovery-exhaustion/rollback, cleared on success; backed-off sessions skip ticks. In-memory only (resets on restart — acceptable: the restart path re-detects honestly). |
| N6 | P2 | server-service.ts `handleRollback` | UNSPECIFIED-role session view: strategies no-op (role dispatch matches nothing) and the response reported the outcome — R2 medium said "answers success for a no-op"; re-verification showed stage-2 returns IN_PROGRESS → success=false (honest), but the failure reason was invisible. | **FIXED (F9)** — explicit early answer `success=false` + failedActions "role is UNSPECIFIED" so the counterparty sees the real cause. |
| N7 | P3 | crash-manager.ts `checkCrash` | Unused `span` binding (lint error under `--quiet`); span never ended (pre-existing). | **FIXED** — dropped the unused binding (behavior unchanged). |

## Tests added/updated (all passing)

- `unit/crash-recovery/crash-manager-init.test.ts` (+4): reconstruction from a
  PRODUCTION-format snapshot (`$typeName` present — the F1 pin), from canonical
  toJson format, graceful skip of UNSPECIFIED-role snapshots, live-session
  precedence over DB snapshots; task-queue isolation (default, env-suffixed,
  explicit verbatim); backoff record/clear unit coverage.
- `unit/crash-recovery/recover-update-validation.test.ts` (new, 4 tests):
  valid signed RECOVER-UPDATE persists both entries (readById on composite
  keys); cross-session injection refused with nothing persisted; negative
  sequenceNumber refused; UNSPECIFIED-role rollback answers success=false with
  a truthful failedActions entry. Real signers, real SQLite repo, canonical
  signProtoMessage on both ends.
- `unit/stage-handlers/protocol-message-handler.test.ts` (+3): REJECTED
  (rolled-back) sessions survive Reject and Abort in strict mode with a VALID
  signature, and Reject in legacy mode.
- `unit/services.test.ts` (+2 pins): client session role === CLIENT after
  checkNewSessionResponse (F2 — the server-echo dead branch is now proven
  dead); server response and server session data carry `recipientGatewayNetworkId === "FABRIC"`,
  not the approve address (F3, mock bridge still returns MOCK_APPROVE_ADDRESS
  so the pin can only pass with the fix in place).

## Gate results (this round)

- `yarn tsc` (package): PASS (run before and after prettier fixes).
- `eslint --config eslint.config.mjs` on all changed files: 0 errors
  (1 pre-existing `no-explicit-any` warning in server-service.ts:173,
  unchanged from the committed tree).
- `jest ./src/test/typescript/unit --runInBand --forceExit --config=jest.config-unit.ts`:
  see final tally appended below (was 8/8 crash-recovery suites, 71/71 tests;
  protocol-message-handler 26/26; services 34/34 at time of writing; full
  run result recorded in the final report).
- Integration/e2e (`test:integration:crash-recovery`, Besu + Temporal):
  NOT run — requires docker + Temporal server + funded Besu nodes; the Round 2
  caveat stands: the e2e must be re-based on production-format snapshot writes
  (its fixtures pre-date this round's F1 fix, which is exactly what makes
  production-format snapshots parseable now).

## Remaining risks (ordered; status refreshed after Round 5 — see below)

1. **Terminal states not persisted to the DB** (R2 medium, root cause
   survives): RECOVERED/REJECTED live only in memory. After a restart, a
   recovered session re-enters the §5.3 flow (now at least it CAN: F7a removed
   the stale-run mask, and the counterparty's REJECTED/RECOVERED guards make
   the replay converge to no-op acks). Double-rollback across restart remains
   possible until state transitions persist a snapshot row.
   **→ ADDRESSED in Round 4 — see the Round 4 section below: every
   crash-sub-protocol terminal transition now persists a snapshot row through
   `ILocalLogRepository.upsert`, and restart reconstruction pins it terminal
   (`terminal-state-persistence.test.ts`).** **Round 5 extension: the forward
   flow's final stage-3 CLIENT COMPLETED assignment was found to be
   in-memory-only and now persists a TERMINAL_STATE row too (see Round 5,
   item 4).**
2. **R2-H1**: control RPCs (Reject/Error/Abort) unauthenticated unless the
   embedder wires signer+pubkeys into satp-manager AND a sender signs them;
   the terminal-state guard (now incl. REJECTED) is the only remote-deletion
   protection. **→ Round 5: deferred with the exact wiring gap documented
   (see Round 5, item 6) — no production sender of control messages exists,
   so flipping the receive side to strict mode alone would break unsigned
   embedder/SDK traffic without any in-tree way to send valid signed
   messages.**
3. `signServerSignature` responses are not verified by clients (parked since
   round 1). **→ ADDRESSED in Round 5 (item 1): every crash-sub-protocol
   response is now signed canonically (`signProtoMessage`, `serverSignature`
   field) and verified on all client receive paths — the three Temporal
   activities (RECOVER, RECOVER-UPDATE-ACK, ROLLBACK) fail closed with a
   non-retryable `InvalidServerSignature` failure, and the server-service
   push paths (RECOVER-UPDATE, RECOVER-SUCCESS) treat an unverified response
   as a failed push. The forward-flow stage-0/stage-1 client checks already
   verified `serverSignature` via `signatureVerifier`/verifiers (v13 removed
   per-message signatures from stage 1-3 messages); stages 2-3 messages carry
   none. `server-signature-verification.test.ts`, 13 tests.**
4. Shared-Temporal-namespace workflow-id collisions remain possible across
   gateways (both may start `crash-recovery-<id>` for the same session);
   with F6 queues are per-gateway so execution stays local, and the loser
   attaches to the winner's run — convergent but worth namespacing ids per
   instance someday. **→ ADDRESSED in Round 5 (item 2): all workflow ids are
   instance-scoped (`crash-recovery-<instanceId>-<sessionId>`,
   `rollback-<instanceId>-<sessionId>`) at every consumer — crash-manager
   start/attach, crash-handler signal bridges, the rollback child start, and
   the monitor's signalWithStart. Two instances now run their OWN workflows
   for the same session instead of colliding.
   `workflow-id-namespacing.test.ts`, 9 tests.**
5. `readLogsNotProofs` uses SQLite-only bare-column-with-MAX luck, no
   sequenceNumber, and `sessionID` raw select (verified empirically: the
   node-sqlite3 driver returns `sessionId` keys, so reconstruction is safe
   on SQLite; all of this breaks on a Postgres repo). **→ PARTIALLY
   ADDRESSED in Round 5 (item 3): the query is now a standard-SQL
   `ROW_NUMBER() OVER (PARTITION BY sessionId ORDER BY timestamp DESC,
   sequenceNumber DESC, key DESC)` window — one row per session by
   construction, `sequenceNumber` included, documented total-order tiebreak,
   Postgres-compatible shape. The Postgres half is downgraded to "query shape
   now portable; needs a Postgres run to verify" (infra, not a rewrite). The
   `sessionID` casing in `readLastestLog`/`deleteBySessionId` where-clauses
   is unchanged (SQLite is case-insensitive; kept intact per scope).**
6. Heartbeat monitor still parked; when unparked, `readLogsMoreRecentThanTimestamp`
   compares an ISO cutoff against numeric-ms timestamps (always "stale") —
   its task-queue wiring was fixed this round, its timestamp math was not.
   **→ ADDRESSED in Round 5 (item 3b): the reader now normalizes BOTH
   encodings (numeric-ms and ISO) to epoch ms before comparing — numeric-first
   parsing shared with `checkCrash` via `parseLogTimestampMs`; the cutoff is
   epoch ms (number). `local-log-repository-queries.test.ts` covers recent/
   old × numeric/ISO, proof exclusion and unparseable rows. The monitor
   remains parked as a FEATURE, but its timestamp math is now correct.**
7. Client sessions that crash before stage-0 completes persist snapshots with
   UNSPECIFIED role → skipped by reconstruction (documented by test) — those
   transfers are pre-role and arguably unrecoverable anyway.

## Nothing committed

All Round 3 changes are uncommitted working-tree changes on `crash-recovery`.
Nothing was pushed; no sibling worktree, the main checkout, remotes, or shared
git config were touched.

### Final gate tally (Round 3, post-fix)

- Full unit suite: **49/49 suites, 598/598 tests PASS** (`jest ./src/test/typescript/unit --runInBand --forceExit --config=jest.config-unit.ts`).
- `yarn tsc`: PASS (exit 0) after the eslint --fix reformatting.

---

# Round 4 — persist terminal states across restart (2026-09-17)

Target: Remaining risk #1 (R2 medium) — RECOVERED/REJECTED lived only in
memory, so after a gateway restart a recovered session re-entered the §5.3
flow and a double-rollback across restart remained possible.

## Mechanism

One canonical row writer, shared by all terminal transitions:
`buildTerminalStateLogEntry(sessionData)` (exported from
`core/crash-management/server-service.ts`, consumed by the Temporal activity
path as well), persisted via the EXISTING `ILocalLogRepository.upsert`
(idempotent on `key`) — no repository interface change was needed.

Row shape — engineered to be the exact reconstruction contract of
`CrashManager#recoverSessions` (latest snapshot per session via
`readLogsNotProofs()` → `fromJson(SessionDataSchema, …,
{ ignoreUnknownFields: true })` → `SATPSession.recreateSession`):

- `type = "TERMINAL_STATE"` — not "proof", so `readLogsNotProofs` returns it;
- `key = <sessionId>-TERMINAL_STATE-done` — deterministic, so retried
  terminal transitions upsert onto the SAME row (no PK violations, no
  duplicates);
- `timestamp = Date.now().toString()` — numeric-ms like every production
  writer; the row is the newest for the session, so it wins the
  latest-per-session pick and parses in `checkCrash`'s numeric-first
  timestamp logic;
- `data = safeStableStringify(sessionData)` — the production snapshot format
  ($typeName, numeric enums), serialized AFTER the in-memory assignment so it
  carries `state = RECOVERED/REJECTED` and a concrete `role`;
- `sequenceNumber = Number(sessionData.lastSequenceNumber)` (guarded ≥ 0).

Persisted at every crash-sub-protocol terminal assignment:

1. `server-service.ts#handleRecoverSuccess` — RECOVERED (crashed gateway,
   §5.3.3 conclusion);
2. `server-service.ts#handleRollback` success branch — REJECTED
   (counterparty that executed its local rollback, §5.3.4);
3. `temporal/activities/crash-recovery-activities.ts#executeRollbackActivity`
   — REJECTED (crashed gateway's own rollback workflow). This required one
   new factory parameter (`localRepository`) and a one-line wiring change in
   `temporal/worker.ts`.

Deliberate exclusions (justified):

- `crash-manager.ts#updateSessionState(…, RECOVERED)` after
  `runRecoveryWorkflow` does NOT persist again: the workflow can only
  complete after the RECOVER-SUCCESS RPC that `handleRecoverSuccess` served —
  the snapshot is already durable by then; a second write would be redundant.
- Workflow files stay I/O-free: the workflow-level `state = "RECOVERED"` /
  `"ROLLED_BACK"` strings remain observability-only (sessionStateQuery).
  Persistence lives in the activity (Temporal determinism) — one writer per
  transition, no workflow/activity double-persist.
- Protocol-level stage-1 REJECTED assignments (stage1-server-service.ts:397,
  stage1-client-service.ts:416) are NOT touched: they belong to the forward
  flow, where every step persists its own snapshot rows around the message
  exchange ("init"/"exec"/"done"/"fail" via GatewayPersistence.persistLogEntry
  with the already-mutated sessionData). The named gap was exclusively the
  crash-sub-protocol transitions, which had no snapshot writer at all.

## Failure semantics (decided: loud best-effort, transition stands)

Persistence failure is logged at ERROR with full context and the transition
stands; the caller proceeds. NOT a swallow (prior finding), and failing the
transition would be actively harmful at both sites:

- handleRollback: the ledger compensations ALREADY executed — answering
  failure would make the counterparty retry ROLLBACK and re-execute them
  (the exact double-rollback this persistence exists to prevent);
- handleRecoverSuccess: throwing would withhold the workflow signal, timing
  the recovery workflow out into a rollback handoff — the counterparty
  considers the transfer recovered while this gateway rolls it back
  (cross-gateway divergence).

Degradation path: post-restart the session re-enters crash detection
honestly (pre-fix behavior), which converges via the counterparty's
terminal-state guards; the ERROR log is the observable record.

## Tests (new file: `unit/crash-recovery/terminal-state-persistence.test.ts`, 9 tests)

Real SQLite repo (migrated), real signers, real canonical proto signing, real
strategy selection (STAGE_1 no-ledger strategy — zero bridge dependency);
"restart" = a NEW CrashManager with a fresh session map reconstructing over
the SAME repository (the production `recoverSessions` path).

- (a) RECOVERED: row persisted on RECOVER-SUCCESS (type/key/sequenceNumber/
  state asserted) → restart reconstructs role CLIENT + state RECOVERED →
  `checkCrash` = IDLE (no recovery/rollback re-execution); retried
  RECOVER-SUCCESS upserts idempotently (1 row).
- (b) REJECTED: row persisted after a successful local rollback → restart
  reconstructs state REJECTED → `checkCrash` = IDLE; re-delivered ROLLBACK
  answered from the REJECTED guard without duplicating rows.
- (c) Failure observable: with `upsert` rejecting, handleRecoverSuccess still
  acks (no signal-withholding divergence) and handleRollback still answers
  success=true (no duplicate-rollback trap), the in-memory transition stands,
  the ERROR log fires ("FAILED to persist terminal-state snapshot"), and no
  row is persisted.
- (d) Regression: a pre-existing ONGOING production-format snapshot still
  reconstructs ONGOING and still classifies IN_RECOVERY when stale, alongside
  a terminal session reconstructed IDLE from the same DB.

## Gate results (Round 4)

- crash-recovery unit suites: **9/9 suites, 80/80 tests PASS** (was 8/71 →
  +1 suite, +9 tests).
- Full unit suite: **50/50 suites, 607/607 tests PASS** (Round 3 bar: 598).
- `yarn tsc` (package): PASS (exit 0).
- eslint (check-only, `--quiet`) on the four changed files: 0 errors.
- Scoped eslint on working-tree files missed branch-committed lint debt; the gate's full `lint:ci` is the real bar (24 errors in 6 committed files closed with lint-only fixes: unused imports, prefer-const, prettier formatting).

## Residual risks (honest, post-Round-4)

- COMPLETED-state persistence was not changed: the forward stage flow already
  persists per-step snapshots through `GatewayPersistence.persistLogEntry`,
  but whether the final stage-3 COMPLETED assignment always precedes a "done"
  write was NOT re-verified this round.
- Same-millisecond timestamp ties: the terminal row wins the
  latest-per-session pick via SQLite's bare-column-with-MAX behavior; a
  hypothetical row written in the same ms could tie (pick unspecified).
  Theoretical (the terminal transition happens well after prior protocol
  writes) and subsumed by remaining risk #5 (SQLite-only luck; breaks on a
  Postgres repo).
- The terminal row is written only by the transitioning gateway's local DB;
  the counterparty still learns terminality through protocol messages only
  (unchanged design; per-instance durability only).
- Legacy snapshots with UNSPECIFIED role remain unreconstructible (skipped by
  `recreateSession`) — a terminal row for such a session would be skipped
  too; unchanged from remaining risk #7.
- Cross-instance/cross-DB reconciliation (two gateways disagreeing about a
  session's terminality after a partition) is out of scope; the wire guards
  (REJECTED/RECOVERED idempotence in handleRollback + isTerminalState) remain
  the convergence mechanism.

## Nothing committed

All Round 4 changes are uncommitted working-tree changes on `crash-recovery`.
Nothing was pushed; no sibling worktree, the main checkout, remotes, or shared
git config were touched.

---

# Round 5 — remaining-risks batch: client response verification, timestamp
math, workflow-id namespacing, COMPLETED persistence, deterministic
latest-pick (2026-09-18)

Target: the unit-testable remaining risks, in priority order. Baseline:
50/50 suites, 607/607 tests; `yarn tsc` exit 0; full `lint:ci` 0.

## Item 1 (Risk #3) — clients now verify `serverSignature` (ADDRESSED)

`signServerSignature` signed responses, but no client ever checked them:
the three Temporal activities (`sendRecoverActivity`,
`sendRecoverUpdateAckActivity`, `sendRollbackActivity`) trusted
`ack.received`/`ack.success` unconditionally, and the server-service push
paths (`pushRecoverUpdate`, `pushRecoverSuccess`) logged any response as
delivered.

Changes:

- **Signing migrated to the canonical proto-JSON scheme.**
  `signServerSignature(schema, msg)` now delegates to `signProtoMessage(...,
  "serverSignature")` — the exact inverse of how the server side already
  verifies counterparty REQUESTS (`verifyProtoMessage` via
  `requireVerifiedSender`). All seven response-signing call sites
  (RecoverV2, RecoverUpdate, RecoverUpdateAck, RecoverSuccessV2, RollbackV2
  ×3, RollbackAck) pass their schema. Nobody verified responses before, so
  the format switch breaks no verifier; both ends now use one scheme.
- **Client verification helper.** New exported
  `verifyServerSignature(signer, schema, msg, pubKey)` (wraps
  `verifyProtoMessage` with `signatureField="serverSignature"`, catches
  crypto errors → false) and `counterpartyPubkey(sessionData)` (role-based
  key derivation, previously a private method) — both in
  `core/crash-management/server-service.ts`, so activities and handlers use
  the same derivation as the server side.
- **Activities fail closed, non-retryable.** `makeCrashRecoveryActivities`
  gained a `signer` parameter; `requireVerifiedServerResponse` rejects
  unsigned/tampered/wrong-key responses with `ApplicationFailure` type
  `InvalidServerSignature`, nonRetryable: true (retrying against an
  untrusted peer is pointless; a forged `success` ack must never conclude a
  rollback). Wired via new `ISatpWorkerDeps.signer` in `temporal/worker.ts`
  (CrashManager passes its signer).
- **Push paths treat an unverified response as a failed push.** Same check
  before the success log; the throw lands in the push's own catch (warn
  log), preserving the fire-and-forget ack semantics.

Forward-flow note: stage-0 (`checkNewSessionResponse`) and stage-1
(`verifyPreSATPTransferResponse`) client checks already verify
`serverSignature` through `signatureVerifier`/the verifiers; v13 removed
per-message signatures from stage 1-3 messages entirely. The gap was exactly
the crash sub-protocol.

Tests: `unit/crash-recovery/server-signature-verification.test.ts` (13):
valid signature accepted (incl. after a proto wire roundtrip); tampered
payload rejected; wrong-key (forged) rejected; unsigned rejected; push
accept/reject semantics; activities accept valid acks and reject
tampered/unsigned/forged acks (`MockActivityEnvironment` for the Temporal
activity context). Real signers throughout.

## Item 2 (Risk #4) — workflow ids namespaced per gateway instance (ADDRESSED)

`crashRecoveryWorkflowId(sessionId)`/`rollbackWorkflowId(sessionId)` produced
identical ids on two gateways sharing a namespace. Now
`crashRecoveryWorkflowId(instanceId, sessionId)` →
`crash-recovery-<instanceId>-<sessionId>` (rollback analogue). Every consumer
updated consistently:

- `crash-manager.ts`: start + attach-fallback for both workflows
  (`this.instanceId`); `args` now `[instanceId, sessionId]`.
- `crash-recovery-workflow.ts`: signature `(instanceId, sessionId,
  timeoutMs)`; the ABANDON-policy rollback child derives
  `rollbackWorkflowId(instanceId, sessionId)` from the same instance id.
- `crash-recovery-activities` signal bridges → `crash-handler.ts` gained an
  optional `instanceId` constructor parameter (CrashManager passes it);
  optional ONLY for direct test-mesh constructions, which keep the legacy
  unscoped id (pinned by test).
- `monitor-activities.ts`: `makeMonitorActivities` gained `instanceId`;
  signalWithStart targets the instance-scoped id with
  `args: [scopedInstanceId, sessionId]` (empty string = legacy fallback).
- `worker.ts`: `ISatpWorkerDeps.instanceId?: string`, passed through.

Ids are opaque by contract — no site parses components back out; all sites
derive through the helpers. Tests:
`unit/crash-recovery/workflow-id-namespacing.test.ts` (9): two instances →
distinct ids for the same session (mocked Temporal `WorkflowClient` on the
CrashManager seam), same instance → same id (restart determinism), rollback
starts scoped, signal bridges scoped, legacy fallback pinned.

## Item 3 (Risks #5 + #6) — local log repository query semantics

**#6 timestamp math (ADDRESSED).** `readLogsMoreRecentThanTimestamp` compared
`timestamp > <ISO cutoff>` as raw strings; numeric-ms rows (`"1797…"`) always
sort below ISO (`"2026-…"`) → EVERY session stale. Chosen semantics: cutoff
is epoch ms (`number | string` accepted; interface updated), row timestamps
normalized via new exported `parseLogTimestampMs` (numeric-first, ISO
fallback — the same convention `checkCrash` uses; `checkCrash` now calls the
shared helper instead of its inline copy). Unparseable rows are excluded
(cannot be proven recent). Normalization is JS-side: portable by
construction (no SQLite-only SQL), and the heartbeat monitor already
full-scans the table via `readLogsNotProofs` in the same tick. Caller
updated: `findStaleSessionsActivity` passes `Date.now() - staleThresholdMs`.

**#5 latest-pick (ADDRESSED on SQLite; Postgres half = infra).**
`readLogsNotProofs` used `GROUP BY sessionID` + bare-columns-with-`MAX` and
never returned `sequenceNumber`. Now a standard window query:
`ROW_NUMBER() OVER (PARTITION BY sessionId ORDER BY timestamp DESC,
sequenceNumber DESC, key DESC)` filtered to rank 1, explicit column list
(schema `sessionId`/`sequenceNumber` casing preserved for the node-sqlite3
driver). Documented tiebreak: latest timestamp → highest sequenceNumber →
lexicographically greatest key (total order, one row per session by
construction). Standard SQL:2003 — Postgres correctness is a config swap;
the remaining Postgres work is a runtime verification, not a rewrite.

Tests: `unit/crash-recovery/local-log-repository-queries.test.ts` (15):
recent/old × numeric/ISO, ISO-cutoff parity, proof exclusion, unparseable
exclusion, epoch-ms cutoff; `parseLogTimestampMs` pins; one-row-per-session
latest pick, same-ms tie → highest sequenceNumber, multi-session
independence, proof rows never win the pick, determinism across calls.

## Item 4 (Round-4 residual) — stage-3 CLIENT COMPLETED now persists (FIXED)

Reading the forward flow confirmed the residual suspicion — and the gap was
real, on the CLIENT side:

- SERVER: `checkTransferCompleteRequest` assigns COMPLETED, then
  `transferCompleteResponse` persists init/exec/**done** rows whose
  `safeStableStringify(sessionData)` already carries COMPLETED. Safe.
- CLIENT: `checkTransferCompleteResponse` assigned COMPLETED and persisted
  NOTHING — `CheckTransferCompleteResponse` (handler) only records metrics,
  and the client's `burnAsset` ran earlier (inside
  `CommitFinalAssertionRequest`). The latest persisted snapshot after a
  successful transfer still read pre-COMPLETED: on restart, crash detection
  re-classified the healthy finished transfer as crashed (last op "done" +
  stale → IN_ROLLBACK) — a spurious rollback of a COMPLETED transfer.

Fix: `stage3-client-service.ts#checkTransferCompleteResponse` now persists a
terminal snapshot after the assignment, reusing the Round-4 mechanism —
`type = TERMINAL_STATE`, `operation = "done"`, data = the already-mutated
sessionData, key `<sessionId>-TERMINAL_STATE-done` (via `persistLogEntry`'s
`getSatpLogKey`, byte-identical to `buildTerminalStateLogEntry`'s row shape).
The TERMINAL_STATE type is deliberate: it is not "proof" (visible to
reconstruction), and it cannot collide with the client's existing
`...-COMMIT_TRANSFER_COMPLETE_RESPONSE-done` row written earlier by
`transferComplete` (request creation) — a collision that a naive reuse of the
message-type key would have hit (found and avoided during this round).
Failure semantics mirror Round 4: best-effort + LOUD ERROR log, transition
stands (the protocol step is concluded; failing the check would invite
exactly the spurious rollback this prevents).

Regression test: `services.test.ts#Service3Client
checkTransferCompleteResponse` extended — the persisted TERMINAL_STATE row is
read back and `fromJson`-parsed to `state = COMPLETED` (34/34 in that suite).

## Item 5 (Risk #2, STRETCH) — control-RPC auth (DEFERRED, wiring gap documented)

Time-boxed and deferred as a code change; the exact gap and the proposed fix,
so a future round can land it in one sitting:

- Gap: `satp-manager.ts` (~line 252) constructs `ProtocolErrorMessageHandler`
  with `{sessions, logLevel, monitorService}` only. `this.signer` and
  `this.gatewaysPubKeys` are ALREADY fields on SATPManager (used by the stage
  handlers two lines above) — the receive-side wiring itself is two lines:
  add `signer: this.signer, pubkeys: this.gatewaysPubKeys`.
- Why deferring is the coherent choice: with signer+pubkeys configured, the
  handler's strict mode REFUSES unsigned Reject/Error/Abort. There is NO
  production sender of control messages anywhere in `src/main`
  (grep-verified: no RejectV2Request/AbortV2Request construction sites; the
  RPCs exist as receive-only public API). Flipping strict mode on today
  would break every unsigned embedder/SDK-driven control call with no
  in-tree way to send a validly signed one.
- Proposed API for the follow-up (small, contained): (a) the two-line wiring
  above; (b) a production sender path (e.g. `satpManager.rejectTransfer /
  abortTransfer(sessionId, reason)`) that builds the control request and
  signs it with `signProtoMessage(..., "senderSignature")` — symmetric with
  the crash sub-protocol's client side; (c) an embedder-visible opt-out
  (e.g. `controlMessageAuth?: boolean` gateway option, default ON for new
  deployments) so the strict-mode flip is configurable rather than a hard
  behavior break. Receiving side strict-mode tests already exist
  (protocol-message-handler.test.ts, 26/26) and need no change.

## Gate results (Round 5)

- Full unit suite: **53/53 suites, 644/644 tests PASS** (baseline 50/607 →
  +3 suites, +37 tests; all new tests use real crypto/SQLite, no
  Temporal server, no docker).
- `yarn tsc` (package): PASS (exit 0).
- FULL package `yarn lint:ci`: PASS (exit 0).
- Integration/e2e: NOT run (docker + Temporal + funded Besu required, per
  prior rounds).

## Residual risks (honest, post-Round 5)

- Risk #2 (control-RPC auth) is unchanged in behavior — deferred with the
  wiring documented above.
- Postgres verification of the new `readLogsNotProofs` window query is
  pending infra (the query is standard SQL; the previous bare-MAX version
  was NOT standard-correct on Postgres either, so this is a strict
  improvement, not a regression).
- The instance-scoped workflow ids change what ids NEW workflow runs get;
  any embedder that hardcoded the legacy `crash-recovery-<sessionId>` string
  (not derivable through the helpers) would need to switch to the helper.
  All in-tree consumers were updated; the legacy format remains derivable
  (documented fallback) for direct handler constructions.
- In-flight Temporal workflow executions started before this change replay
  on the NEW code only for their own deterministic history; new starts use
  the new id scheme (ALLOW_DUPLICATE policies make a stale-id re-start a
  fresh run rather than an error).
- COMPLETED persistence on the CLIENT is one-way best-effort: if the
  terminal snapshot insert fails, the ERROR log is the only record and the
  pre-fix restart behavior applies (same accepted trade-off as Round 4).

## Nothing committed

All Round 5 changes are uncommitted working-tree changes on `crash-recovery`.
Nothing was pushed; no sibling worktree, the main checkout, remotes, or
shared git config were touched.

---

# Round 6 — risk #2 closure: authenticated control RPCs with a lenient
guardrail default, swallowed-error sweep, e2e fixture re-base (2026-09-18)

Target: Remaining risk #2 (R2-H1), per the Round-5 deferral note's documented
proposal — with ONE deliberate deviation from that proposal: strict mode is
OPT-IN (the guardrail), not the default. Baseline: 53/53 suites, 644/644
tests; `yarn tsc` exit 0; full `lint:ci` 0.

## Item 1 (Risk #2) — control-RPC (Reject/Error/Abort) authentication (ADDRESSED)

**Receive-side wiring (the Round-5 two-liner, landed).**
`satp-manager.ts` now constructs `ProtocolErrorMessageHandler` with
`signer: this.signer, pubkeys: this.gatewaysPubKeys` (both fields verified to
already exist on SATPManager) plus `strictControlMessageAuth`.

**STRICT MODE IS OPT-IN — the guardrail (deviation from the Round-5 note).**
The Round-5 proposal suggested `controlMessageAuth` default ON; this round
reverses the default deliberately: with signer+pubkeys now wired by default,
defaulting to strict would instantly break every embedder/SDK sending
unsigned control traffic. Semantics (all pinned by tests):

- LENIENT (default, `strictControlMessageAuth` omitted/false): UNSIGNED
  control messages are ACCEPTED and processed exactly as before, with a LOUD
  banner warning on every one (`*** UNSIGNED CONTROL MESSAGE ACCEPTED (lenient
  mode) *** ... Set gateway option strictControlMessageAuth=true ...`) — the
  exposure is now observable, not silent. A signature that IS present but
  invalid (tampered/wrong-key) is REJECTED in both modes — leniency tolerates
  absent signatures, never invalid ones.
- STRICT (`strictControlMessageAuth: true`, opt-in): unsigned control
  messages are REJECTED fail-closed by the existing protocol-message-handler
  strict-mode logic. With strict enabled but signer/pubkeys missing, ALL
  control messages are rejected (nothing can be verified — loud ERROR logged
  at construction).
- Flag location (existing options pattern, one field threaded through the
  whole chain): `SATPGatewayConfig.strictControlMessageAuth` →
  `BLODispatcherOptions.strictControlMessageAuth` →
  `ISATPManagerOptions.strictControlMessageAuth` →
  `IProtocolErrorMessageHandlerOptions.strictControlMessageAuth`.

**Canonical verification on the receive side.** The handler previously
verified with `verifySignature` (instance stringification) — the exact scheme
proven NOT wire-stable in Round 1 for messages with nested sub-messages, and
every control message carries a `common` sub-message. Verification now uses
the canonical proto-JSON form. New private
`verifyCanonicalControlMessageSignature` (toJson form, signature field
emptied, `signer.verify`) — byte-for-byte the inverse of `signProtoMessage`.
It deliberately does NOT reuse `verifyProtoMessage`, because of the discovery
below.

**Proto discovery / wire caveat (honest, documented residual).** RejectMessage,
ErrorMessage and SessionAbortMessage carry NO proto `senderSignature` field
(the crash sub-protocol messages DO). The signature therefore travels as the
out-of-band `senderSignature` property the handler already read — which is
why `verifyProtoMessage` (which reads the signature out of the toJson form)
could never see it. Consequence: signatures survive in-process invocation
(unit round-trips prove this) but are dropped by binary wire serialization;
over a real gRPC connection control messages arrive unsigned (accepted with
the loud warning in lenient mode; refused in strict mode). Fixing the wire
case = add `string sender_signature` to the three messages + `buf generate` —
BOTH out of scope this round (`generated/` is a protected path; src/main/proto
is outside the write scope). Lenient-by-default is therefore also the
coherent wire behavior today.

**Production signing senders (the Round-5 "(b)" item, landed).**
`SATPManager` gained three public methods — `rejectTransfer(sessionId,
reasonCode)`, `errorTransfer(sessionId, {errorMsgType, errorType,
errorSeverity})`, `abortTransfer(sessionId)` — each: builds the v13 control
message (CommonSatp envelope with version/sessionId/transferContextId),
signs it canonically via `attachSenderSignature`→`signProtoMessage`, resolves
the counterparty `/protocol` client through the orchestrator channel with the
same candidate-network loop as the crash push paths
(`recipientGatewayNetworkId` → `senderGatewayNetworkId`), transmits, and
logs/refuses honestly on `accepted=false`. Reject/Abort have NO automatic
in-tree trigger ON PURPOSE: they are destructive on receive (remote session
deletion; §11.4 effectiveness), so they are operator/embedder-level calls.
Error has one automatic trigger — the protocol flow's error path:
`SATPManager#transfer()`'s catch now sends a best-effort signed §10.6 Error
notification to the counterparty (`notifyCounterpartyOfError`); the Error RPC
is non-destructive on receive (logs + acks), so this cannot harm convergence,
and every failure in that path is logged and swallowed BY DESIGN so the
original TransactError is never masked. (The crash flow's rollback/recovery
notification keeps using its own signed ROLLBACK/RECOVER RPCs from earlier
rounds.)

## Item 2 — swallowed-error guardrail sweep (inventory)

Method: script-scanned every `catch` block, `.catch()` handler and `void`
promise in `core/crash-management`, `core/stage-services`, `temporal/`,
`services/gateway/`, `database/` (+ `core/stage-handlers`,
`core/crash-management/rollback`, `core/session-utils`), flagging blocks with
no log/throw/span/rethrow. Every flag was read in context.

FIXED (2):

| file:line | finding | action |
|---|---|---|
| `database/repository/ipfs-remote-log-repository.ts:117` (readById) | `.catch(() => { throw new Error("...error when logging to ipfs") })` discarded the underlying cause — retrieval failure indistinguishable from unparseable payload | rethrow includes `String(error)` and the operation kind |
| `database/repository/ipfs-remote-log-repository.ts:144` (create) | same cause-discard on store | rethrow includes `String(error)` and the object key |
| `services/gateway/gateway-orchestrator.ts:378` (connectToCounterPartyGateways) | catch-and-continue logged a GENERIC "Failed to connect to gateway" — impossible to tell WHICH counterparty's channel is missing | log now names the gateway ids (still continues connecting to the rest; retried later by startupGatewayOrchestrator/resolveAndAddGateways) |

JUSTIFIED / documented in place (no behavior change):

| file:line | finding | why acceptable |
|---|---|---|
| `core/crash-management/server-service.ts:166` | `verifyServerSignature` `catch { return false }` | documented fail-closed: crypto errors → false → callers produce their own failure type |
| `core/stage-services/protocol-message-service.ts:98` | `catch {}` around getMessageHash | commented semantic fallback: reject before any messages → empty prev-hash is correct |
| `core/stage-handlers/handler-utils.ts:238,245` | `catch { // ignore }` in getContextIdSafe | "Safe" is the contract; JSDoc documents undefined return |
| `database/oracle-persistence.ts:47` | safeStringify failure returns marker JSON | error surfaced IN-BAND (`serializationError` field), not swallowed |
| `temporal/activities/monitor-activities.ts:118` | WorkflowNotFoundError ignored | documented convergence (session already completed); everything else propagates |
| `services/gateway/satp-manager.ts:692` | initializeHandlerOptions inner catch logs+continues | logs with context; a short options array fails LOUDLY moments later in initializeHandlers (count-mismatch throw) |
| `core/stage-services/{server/stage0,server/stage3,client/stage0}-*-service.ts` (~835/746/843/728 et al) | debug-level log before rethrow | cause PRESERVED via `FailedToProcessError` + "fail" log row persisted; debug-vs-error log level is cosmetic, left untouched |
| `temporal/worker.ts:199-214` | console.error catches on run-loop/connection close | observability present; worker runs outside the SATP logger context |

Count: 3 files fixed (2 cause-discard sites + 1 unattributable log), 8
finding-groups reviewed and justified, 0 silent swallows left in the swept
surface beyond the documented-by-design ones above. Prior-round fixes
(rollback-start catch-all N4/F7b, terminal-persistence loudness) re-verified
intact.

## Item 3 — e2e fixture re-base (unit-tier only, NOT run)

`besu-besu-crash-recovery-transfer.test.ts` fixtures pre-dated the F1 fix and
wrote the canonical `JSON.stringify(toJson(...))` format — a format NO
production writer emits (the R2-C1 masking). Re-based on production-format
rows, mirroring the unit fixtures:

- `writeDbLog` now takes the `SessionData` object and persists
  `data = safeStableStringify(snapshot)` (the `$typeName`-bearing production
  format), `key = getSatpLogKey(sessionId, "transfer-initiation", operation)`
  (the production `<sessionId>-<type>-<operation>` convention, replacing the
  fixture-only `sessionId:seq` keys), timestamp unchanged numeric-ms.
- The counterparty's log-diff row is an opaque payload row, not a snapshot —
  moved to a new `writeRawDbLog` so the snapshot helper stays
  production-shape-only.
- NOT run (docker + Temporal + funded Besu), per scope. The suites are
  correct-by-construction whenever someone runs them: reconstruction (F1)
  parses both shapes, and the fixtures now exercise the one production writes.

## Tests (all passing)

- `unit/stage-handlers/protocol-message-handler.test.ts` 26 → **30**:
  signing helper migrated to canonical `signProtoMessage` (required by the
  receive-side canonical switch — same migration the crash sub-protocol made
  in Round 1); the two pre-existing "unsigned in strict mode" tests now opt
  in explicitly (`strictControlMessageAuth: true`) — under the new default
  they would otherwise hit the lenient guardrail, which is precisely the
  semantic change; NEW: lenient default accepts unsigned Reject WITH the loud
  warning asserted (logger spy) and still deletes; lenient accepts a validly
  signed Reject (verified, not just tolerated); lenient still REJECTS a
  present-but-invalid (wrong-key) signature; strict without signer/pubkeys
  rejects everything with the misconfiguration reason.
- `unit/stage-handlers/control-message-sender.test.ts` (NEW, **8**): the
  satp-manager wiring pins (signer/pubkeys/strict actually land on the
  registered protocol handler; lenient default pin); sender round-trips
  through the REAL receiving handler — rejectTransfer (lenient receiver,
  session deleted, sender session untouched), errorTransfer (accepted,
  receiver keeps the session), abortTransfer (strict receiver, effective),
  wrong-key rejectTransfer refused by the strict receiver (session survives),
  unknown session fails fast sender-side; canonical-scheme pin (attached
  signature verifies over the reconstructed toJson form with the sender's
  key).

## Gate results (Round 6)

- Full unit suite: **54/54 suites, 656/656 tests PASS** (baseline 53/644 →
  +1 suite, +12 tests).
- FULL package `yarn lint:ci`: **PASS (exit 0)**.
- `yarn tsc` (package): **PASS (exit 0)**.
- Integration/e2e: NOT run (docker + Temporal + funded Besu), per scope.

## Remaining risks (status after Round 6)

1. Terminal-state persistence — ADDRESSED (Round 4/5). Unchanged.
2. **R2-H1 control-RPC auth — ADDRESSED with two explicit caveats**: (a)
   strict mode is OPT-IN; a deployment that enables it while its counterparties
   (or SDK tooling) still send unsigned control messages will have those
   messages refused — the lenient default + loud warning is the migration
   path; (b) the WIRE gap: control messages carry no proto senderSignature
   field, so signatures do not survive binary transport — over real gRPC,
   traffic is unsigned today (lenient: accepted + warned; strict: refused).
   Closing (b) needs one proto field + `buf generate` (generated/ protected
   this round); the in-process signing/verification machinery is complete and
   pinned by tests.
3. serverSignature verification — ADDRESSED (Round 5). Unchanged.
4. Workflow-id namespacing — ADDRESSED (Round 5). Unchanged.
5. Postgres runtime verification of the `readLogsNotProofs` window query —
   pending infra (query shape is standard SQL). Unchanged.
6. Heartbeat monitor remains parked as a FEATURE (timestamp math fixed in
   Round 5). Unchanged.
7. Pre-role (UNSPECIFIED) snapshots remain unreconstructible by design.
   Unchanged.
8. NEW (minor, observed in the sweep, not fixed): 
   `GatewayOrchestrator#startupGatewayOrchestrator` tests emptiness via
   `counterPartyGateways.values.length` (function arity — always 1), so its
   "no gateways" short-circuit is dead code; the fallthrough
   `connectToCounterPartyGateways()` handles the empty case correctly and
   logs, so behavior is benign. Cosmetic cleanup for a future round.

## Nothing committed

All Round 6 changes are uncommitted working-tree changes on `crash-recovery`.
Nothing was pushed; no sibling worktree, the main checkout, remotes, or
shared git config were touched.

# Round 7 — deployment verification: production image build, boot smoke,
# and e2e feasibility (2026-09-19, agent T3/crash-image round 4 Wave 1b)

Scope: prove the production gateway image builds and boots with ALL of this
branch's changes, and assess honestly whether the fixed e2e can run on a
laptop. No repo source files were touched by this round; the only write is
this worklog section (plus gitignored `reports/` + `cache/` test artifacts).

## 1. Image build — PASS (the deliverable)

Pipeline (all from the worktree, node v20.20.2 / yarn 4.13.0):

1. `corepack yarn tsc` (root, `tsc --build`) — **PASS**; hermes project
   reported up to date with newest input
   `services/gateway/satp-manager.ts` (a round-1..3 modified file), 3.2s.
2. `corepack yarn build:bundle` (ncc 0.38.1,
   `plugin-satp-hermes-gateway-cli.js` entry) — **PASS**, ncc 21.8s,
   `dist/bundle/ncc/` = 193MB (index.js 56.6MB unminified).
3. `docker build --file packages/cactus-plugin-satp-hermes/satp-hermes-gateway.Dockerfile
   -t hyperledger/cacti-satp-hermes-gateway:crash-recovery-20260919
   ./packages/cactus-plugin-satp-hermes` — **PASS**, exit 0, **82.6s wall**
   (apt/docker-ce stages served by local build cache; COPY of the fresh
   bundle, `npm install fabric-common bufferutil sqlite3 --build-from-source`,
   and export ran for real).
   - Image ID `e9dc243076b9` (manifest list
     `sha256:e9dc2430…bcea3f7f`), **size 1.73GB**, arm64.

Marker grep — round-1..3 changes are in the compiled `dist/lib` AND in the
ncc bundle AND inside the built image (`/opt/cacti/satp-hermes/index.js`;
counts identical to the local bundle, so the image is NOT a stale layer):

| Marker (round) | ncc bundle index.js |
|---|---|
| `crash-recovery-` namespaced workflow-id prefix (R5) | 7 |
| `strictControlMessageAuth` (R6) | 15 |
| `serverSignature` verification (R5) | 35 |
| `"is in terminal state"` guard (R4/5) | 3 |
| `ROW_NUMBER() OVER (PARTITION BY sessionId` deterministic `readLogsNotProofs` (R5) | 1 |
| `buildTerminalStateLogEntry` (R4) | 6 |

## 2. Boot smoke — PASS (with one deployment-contract finding)

Config/ontologies generated in `/tmp` mirroring
`src/test/typescript/test-utils.ts#setupGatewayDockerFiles` (secp256k1
keypair via `Secp256k1Keys`, `gid` with Core v13 / Architecture v09 /
Crash v06, ports 3010/3011/4010, `src/test/ontologies` copied, mounts
`config:ro` + `logs:rw` + `ontologies:rw`, `--privileged` — same shape as
`SATPGatewayRunner`).

- Attempt 1, `enableCrashRecovery: true` (no Temporal): gateway **refused to
  start, deterministically**, with this branch's NEW validation:
  `TEMPORAL_ADDRESS must be set when enableCrashRecovery is true`
  (`validateSatpEnableCrashRecovery`,
  `src/main/typescript/services/validation/config-validating-functions/validate-satp-enable-crash-recovery.ts`;
  CLI resolves `config.temporalAddress ?? TEMPORAL_ADDRESS` env,
  `plugin-satp-hermes-gateway-cli.ts:384`). Supervisor restart-looped the
  program (container RestartCount stays 0 because supervisord, not Docker,
  does the restarting). **This is correct behavior and a real deployment
  contract change: from this branch on, a production gateway with crash
  recovery enabled requires a reachable Temporal frontend gRPC address.**
- Attempt 2, `enableCrashRecovery: false` (production default boot path):
  container `t3-crash-gw-smoke` from image
  `hyperledger/cacti-satp-hermes-gateway:crash-recovery-20260919`:
  - supervisord up 03:05:17Z → `SATP Gateway started successfully`
    03:05:22Z → **~5s to healthy start** (requirement: ~30s).
  - Docker health: **healthy**, **RestartCount = 0**, and **0 supervisor
    `exited` events** in the boot log.
  - In-container healthcheck:
    `{"status":"AVAILABLE"}` → "Healthcheck passed."
  - Pre-existing (not branch) caveat: the gateway binds its servers to
    container-local loopback (`GOL server started and listening on
    localhost:3010`), so host-side `curl localhost:4010` is connection-reset
    via the published port. Docker's HEALTHCHECK runs in-container, hence
    healthy. Same in previously published images; noted for the docker-tests
    branch (tests must exec the healthcheck or run on a shared network with
    the loopback caveat in mind — actually `SATPGatewayRunner` uses
    `Containers.getPublicPort`, which historically implies the binding
    differs there; worth one look before wiring this image into CI).

## 3. E2E feasibility — verdict: RUNS ON A LAPTOP TODAY (and ran here)

`src/test/typescript/integration/crash-recovery/besu-besu-crash-recovery-transfer.test.ts`
self-provisions every dependency; **no manual pre-provisioning gap exists**:

- Temporal: `TemporalTestServer` (cactus-test-tooling) wraps
  `@temporalio/testing` `TestWorkflowEnvironment` — **in-process**, no
  container, no external server. (Note: test-tooling does NOT ship a real
  Temporal *docker* server provisioner.)
- Besu: `BesuTestEnvironment` → `BesuTestLedger` Docker image
  `ghcr.io/hyperledger-cacti/besu-all-in-one:v2.2.0-rc.2` (was already
  cached locally here; 819MB pull on a cold machine).
- Funding: prefunded dev-genesis alloc accounts (no faucet); log evidence:
  "Bridge account funded: New Balance: 11000000000 wei".
- Counterparty gateway: in-process express + connect-rpc
  `CrashRecoveryHandler` on ephemeral ports.
- Persistence: per-side SQLite files under `os.tmpdir()`, migrations run
  in-test. `pruneDockerContainersIfGithubAction` no-ops off CI, so it is
  safe on a laptop.

Actual run (`corepack yarn test:integration:crash-recovery`, hard budget
45 min): **1 suite, 2/2 tests PASS, 87.1s wall, exit 0** (jest heap
~1.8GB). Both scenarios exercised the production path: forward recovery to
`State.RECOVERED` over real transport with log-diff application, and the
rollback scenario with a REAL stage-2 unlock asserted via on-ledger balance.
Cleanup left zero containers behind.

Honest scope note for merge: this e2e validates the branch's production
*code path* in-process; it does NOT exercise the dockerized gateway image
together with a real Temporal deployment. Given the new
`TEMPORAL_ADDRESS`-required contract, the still-untested combination is
"image from section 1 + external Temporal frontend". Nothing in
cactus-test-tooling provisions that today.

## 4. What this means for merge

- The branch ships a working production image: build reproducible (~83s
  warm), all remediation markers inside the artifact, boots healthy in ~5s
  with 0 restarts.
- Deployment docs/docker-tests alignment needed for two contract changes:
  (a) `enableCrashRecovery: true` ⇒ `TEMPORAL_ADDRESS` (or
  `config.temporalAddress`) must be set or the gateway refuses to start;
  (b) loopback-bound ports inside the image (pre-existing).
- The fixed e2e is laptop-runnable and cheap (87s), so the docker-tests
  branch's split + drift-guards can rely on it as a merge gate; recommend
  they pin the image reference (`SATP_DOCKER_IMAGE_NAME`/`_VERSION` in
  `src/test/typescript/constants.ts` still points at
  `ghcr.io/...:3.0.1-dev.d68c9ae`, not a locally built tag).

## Nothing committed

No commit, no push, no rebase, no `--no-verify`. Working tree remains the
rounds-1..3 baseline (36 dirty entries, unchanged — verified before and
after this round). Docker state left behind: only the final image tag
`hyperledger/cacti-satp-hermes-gateway:crash-recovery-20260919`; smoke
container and /tmp fixtures removed after this section was written.

# Round 8 — operator docs + upstream issue drafts (2026-09-18, agent U3 round 5): docs-only round — crash-recovery operations guide at `docs/docs/satp-hermes/crash-recovery.md` (TEMPORAL_ADDRESS startup contract, strictControlMessageAuth semantics/migration, workflow-id namespacing, laptop e2e; nav added in `docs/mkdocs.yml`) and six ready-to-file upstream issues at `plan/ISSUE-DRAFTS.md` (proto senderSignature field, Postgres verification, dockerized-gateway+real-Temporal e2e, embedder deprecation window, same-ms tiebreak collation, shellcheck/actionlint hygiene); no source changes, nothing committed.
