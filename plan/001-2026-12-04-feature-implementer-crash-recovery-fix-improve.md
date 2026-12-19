# Plan 001: Crash recovery — fix and improve current code

- **Date:** 2026-12-04
- **Agent:** feature-implementer
- **Status:** In progress
- **Notes:** Rafael ruled on 2026-12-04: Temporal-only recovery engine; port
  the remediation from `9f2c4782b`; ROLLBACK-ACK as a separate message; rebase
  onto `upstream/main` before implementation starts; commits with
  `--no-verify`. All six phases are implemented and committed on
  `crash-recovery` on top of `upstream/main` `e9affbc8f`; not pushed, no PR.
  A third round on 2026-12-04 closed the gaps a per-finding check found
  (see "Third round"), and a fourth rewrote the knowledge files for
  recovery -06 and fixed two defects found on the way (see "Fourth
  round"). A fifth round closed the protobuf lint gate and fixed a
  defect in how a session is rebuilt from its log (see "Fifth round").
  Every finding is closed in code. One gate of "Verification" is still
  open and cannot be closed from the agent session: the integration suite
  has never run. The plan therefore stays "In progress" until Rafael runs
  it and until the branch is in main. Verified by unit suites only:
  nothing ran against a real Temporal server or a real ledger. See
  "Implementation status" for deviations and what is not verified.
  Companion plan:
  [002](./002-2026-12-04-feature-implementer-crash-recovery-completeness-pr-readiness.md).
- **Executive summary:** The staged tree cannot complete a recovery: the
  remediated `crash-manager.ts` and `server-service.ts` were dropped from the
  branch and survive only in an unreferenced commit, what replaced them mixes
  three signing schemes, and the top commit also removes upstream's
  secure-channel code from the orchestrator. This plan rebases, restores both,
  then fixes the asset-safety defects in rollback that no version of the code
  addresses.

Status is one of: `Proposed | Ready | In progress | Implemented | Cancelled`.

## Context

### What was reviewed

- Branch `crash-recovery` at `401e186d6` plus the staged proto reorganisation
  (18 files, not committed).
- [draft-belchior-satp-gateway-recovery-06](https://www.ietf.org/archive/id/draft-belchior-satp-gateway-recovery-06.txt)
  (28 July 2026) and
  [draft-ietf-satp-core-16](https://www.ietf.org/archive/id/draft-ietf-satp-core-16.txt)
  (13 August 2026), both read in full for the sections cited below.
- Prior records in this directory: `WORKLOG-adversarial-review-remediation.md`
  (rounds 1–8), `REBASE-REPORT-2026-10-08.md`, `ISSUE-DRAFTS.md`.

Paths below are relative to
`packages/cactus-plugin-satp-hermes/src/main/typescript/` unless they start
with `packages/` or `src/test/`.

### How findings were checked

| Label | Meaning |
|-------|---------|
| Executed | A command or script was run and its output observed. |
| Searched | Proven by exhaustive search of `src/main` (for example, "no caller exists"). |
| Read | Concluded from reading the code path; not executed. |
| Unverified | Plausible from reading; needs a test before acting. |

Limits of the first pass: no test suite was run, and type-checking used the
declarations of a sibling checkout. Both limits were lifted later the same
day; see "Baseline" below.

### State of the branch

1. **The remediation of `crash-manager.ts` and `server-service.ts` is not on
   the branch.** HEAD's commit `401e186d6` ("remediate crash recovery
   adversarial review") is the earlier commit `9f2c4782b` minus:
   - `services/gateway/crash-manager.ts` (+157 lines of remediation),
   - `core/crash-management/server-service.ts` (+267 lines),
   - five unit suites: `crash-manager-init` (remediated version),
     `recover-update-validation`, `server-signature-verification`,
     `terminal-state-persistence`, `workflow-id-namespacing`.

   `9f2c4782b` is reachable only through the reflog entry
   `crash-recovery@{6}` and two dropped stashes with the same tree. The loss
   predates the 2026-10-08 rebase: `f730e3513` already has the old files. The
   commit message of `401e186d6` still describes the tests it no longer
   contains. (Executed: `git fsck`, `git show --stat`, `git ls-tree`.)
2. **The staged work re-implements part of what was lost** on top of the
   pre-remediation files: it adds `handleRecoverUpdate`,
   `handleRecoverUpdateAck`, `handleRollbackAck`, `startTemporalWorker` and
   `shutdownTemporalWorker`, and folds the two sub-protocol protos into
   `crash_recovery.proto`. The older handlers and the older `CrashManager`
   recovery loop are unchanged.
3. **Type-check:** 7 errors, down from the 48 in the rebase report. Two are
   artefacts of checking against the sibling checkout. Five are real and all
   in tests (finding F21); two of those five are caused by F26. (Executed.)
4. **The e2e test documents a flow the source does not contain.** The header
   of `src/test/.../integration/crash-recovery/besu-besu-crash-recovery-transfer.test.ts`
   says CrashManager starts the recovery workflow and the counterparty pushes
   RECOVER-UPDATE. Neither exists in HEAD or the staged tree; both exist in
   `9f2c4782b`. The 2/2 pass recorded in the worklog (round 7) was against the
   uncommitted tree that became `9f2c4782b`.
5. **The top commit removes upstream code from the orchestrator.** Compared
   with the merge base, `401e186d6` deletes 167 lines from
   `services/gateway/gateway-orchestrator.ts` and the two call sites in
   `plugin-satp-hermes-gateway.ts` (finding F26). The first version of this
   plan read the failing `orchestrator-secure-channel` test as a test for a
   feature that was never written. That was wrong: the test and the feature
   are upstream's, and the branch removed the feature. (Executed:
   `git diff 8f5fb331c`.)
6. **What upstream ships today.** (Executed: `git show upstream/main:…`.)
   - `enableCrashRecovery: true` throws at startup with "Crash recovery and
     rollback are not yet supported".
   - `CrashManager` still contains a direct-RPC recovery path
     (`handleRecovery`, `initiateRollback` and helpers) with three suites and
     a two-gateway harness: `unit/crash-management/crash-manager-v13.test.ts`,
     `recovery-services-v13.test.ts`,
     `unit/recovery/two-gateway-convergence-v13.test.ts`,
     `two-gateway-connect-harness.ts`. I did not run them.
   - `crash_recovery.proto` has three RPCs, with logs in `RecoverResponse`
     and the rollback result in `RollbackResponse`.
   - `node-schedule` is already a dependency; no `@temporalio/*` package is.

### Baseline

Measured on 2026-12-04 on the working area (HEAD `401e186d6` plus the staged
files), before any rebase or source change. Node 20.20.2 from nvm; the
sandbox has no network.

| Check | Result |
|-------|--------|
| Workspace dependencies | The 13 packages SATP Hermes depends on build offline with `tsc --build`, 0 errors. |
| `tsc --noEmit` on SATP Hermes | 5 errors, all in tests: three imports of the deleted sub-protocol modules (F21) and two from the removed orchestrator code (F26). |
| Unit suite | Incomplete. 10 of 63 suites ran: 6 passed, 4 failed (15 tests). 14 of the 15 are in upstream's three crash-recovery suites and fail with "message signature verification failed" in `handleRecover`, `handleRecoverSuccess` and `handleRollback`, or with the recovery that follows from it. That moves F3 from a payload comparison to an observed failure. The 15th is `services.test.ts` › "Service3Client checkTransferCompleteResponse" (expected `true`, got `false`), cause not yet identified. The run then hung after `crash-manager-v13.test.ts`; I stopped it after six minutes and have not identified the hanging suite. |
| Proto codegen | `buf generate` into a scratch directory reproduces the staged `generated/proto` tree exactly, so the staged generated files are real codegen output (Plan 002 P6). |
| `buf lint` | Fails with 6 findings, all RPC naming rules in `protocol_messages.proto` (control-message track). `crash_recovery.proto` and `crash_recovery_log.proto` are clean. |
| `git fetch upstream` | Not possible here; GitHub and the npm registry are unreachable. |

### Conformance to recovery draft -06

| Draft item | Status in staged tree | Finding |
|------------|----------------------|---------|
| §5.3.1 RECOVER | Sent and signed; receiver's signature check cannot pass; `satp_phase`, `last_entry_timestamp`, `is_backup` ignored | F3, F11 |
| §5.3.2 RECOVER-UPDATE | Receiver implemented; nothing sends it | F2 |
| RECOVER-UPDATE-ACK (§5.1, §5.4 figures) | Sent only by a workflow that is never started | F2 |
| §5.3.3 RECOVER-SUCCESS | Two senders; hash and `entries_changed` always empty | F11, F13 |
| §5.3.4 ROLLBACK | Executes compensations chosen by stage only; not idempotent; `proofs` always empty | F5, F6 |
| §5.3.5 ROLLBACK-ACK | Synchronous `RollbackResponse` acts as the ack; `RollbackAck` RPC has no caller | F13 |
| §5.1 "resumes the normal execution of SATP" | Missing | Plan 002 G1 |
| §5.2.3 rollback list | Missing | F5 |
| §5.1 self-healing detection | One session per restart | F7 |
| §3–§4 log model, §3.3 storage modes, §6 primary-backup | Partial or stub | Plan 002 |

### What changed in core since this work started

The crash-recovery code was designed against an early core draft. These
points in core-16 bear on it:

1. **§10.8** still places recovery and resumption outside core and points to
   the recovery draft. Crash recovery therefore stays a separately versioned
   extension service. The proto header says this but cites "v13".
2. **Figure 2 step numbers** are the reference for rollback rules: lock 2.1,
   mint 3.2, burn 3.4, commit-final 3.5, assign 3.6, transfer-complete 3.9.
   The recovery draft's own labels in §5.2.3 (2.1A, 3.4A, 3.6A) do not match.
3. **§11.5** defines when an abort is effective. Before commit-ready, G1 can
   always unlock. Between commit-prepare and commit-ready, G2 can reverse its
   mint. After commit-final an abort "will not be effective". This is the
   point of no return and rollback must respect it (F5).
4. **§11.2**: a connection error that times the session out MUST terminate
   it, and gateways SHOULD release asset locks.
5. **§5.2**: all messages MUST be signed with JWS, ECDSA P-256/SHA-256 at
   minimum. Stage 1–3 channels already carry the JWS signing interceptor; the
   crash channel has a `TODO(crash-recovery)` in `gateway-orchestrator.ts`
   (Plan 002 G10).
6. **Core has no sequence numbers.** The recovery draft's sequence number is
   implementation-defined (F14). `lockAssertionExpiration` (§9.1) is the
   natural recovery deadline (F17).
7. **§11.3–§11.4**: errors are RFC 9457 problem details typed
   `urn:ietf:params:satp:core:error:<code>`; the registry includes
   "unsupported gatewayLoggingProfile" (`err_1.1.35`).

## Findings

Severity follows the repository code-review skill: Blocking, Required, Nit.
"In 9f2c" says whether the unreferenced commit already fixes the item.

### Blocking

| ID | Where | Issue | Check | In 9f2c | Fix |
|----|-------|-------|-------|---------|-----|
| F1 | git history | Remediated `crash-manager.ts`, `server-service.ts` and five suites exist only in `9f2c4782b`, held by a reflog entry that `git gc` may expire. | Executed | — | Pin it with a branch before anything else (step 0.1), then port (phase 1). |
| F2 | `core/crash-management/server-service.ts`, `services/gateway/crash-manager.ts` | Forward recovery cannot complete. No code calls the `RecoverUpdate` RPC. No code starts `crashRecoveryChildWorkflow` except the heartbeat activity, and nothing starts or schedules the heartbeat workflow. The gateway refuses to boot without `TEMPORAL_ADDRESS`, starts a worker, and runs no workflow. | Searched | Yes | Restore `pushRecoverUpdate`, `runRecoveryWorkflow`, `runRollbackWorkflow`. |
| F3 | `client-service.ts`, `server-service.ts`, `temporal/activities/crash-recovery-activities.ts`, `utils/gateway-utils.ts` | Three signing schemes. Requests are signed over canonical proto-JSON (`signProtoMessage`) but `handleRecover`, `handleRecoverSuccess`, `handleRollback` verify over the stringified message instance (`verifySignature`). Responses are signed over the instance form but the activities verify canonical proto-JSON. The two byte strings differ (for example `$typeName` and default-valued fields), so these checks cannot pass. | Executed (upstream's suites fail with signature verification errors; see Baseline) | Mostly | One scheme for all six messages and their responses (phase 2). |
| F4 | `crash-manager.ts` `checkAndResolveCrash` | `pauseScheduler()` is called, then `handleRecovery()` throws on any failure. Nothing resumes the scheduler and the retry counter never advances, so detection stops for good and rollback is never reached. | Read | Yes | `try/finally` around every paused section; count the attempt in `catch`. |
| F5 | `core/crash-management/rollback/stage2-rollback-strategy.ts`, `stage3-rollback-strategy.ts`, `rollback-strategy-factory.ts` | Compensation is chosen by stage, not by what was done. Stage 3 client always mints on the source: before the burn (3.1–3.3) the original is still locked, so the mint duplicates it; after commit-final (3.5) core-16 §11.5 says the transfer can no longer be undone, so a re-mint is a double spend. Stage 3 server always burns the receiver asset, whether or not it was minted or already assigned. Stage 2 client always unlocks, whether or not the lock happened. | Read | No | State-aware rollback with an explicit point of no return (phase 4). |
| F6 | `server-service.ts` `handleRollback`, `rollback-workflow.ts`, `crash_recovery.proto` | Rollback can run more than once. The staged `handleRollback` runs the strategy for every signed ROLLBACK with no terminal-state check. Activities retry up to three times after partial execution. Fungible compensations are amount-based, so a repeat moves funds belonging to other sessions. No message binds to its predecessor (both hash fields are always `""`), so a captured signed ROLLBACK is replayable. | Read | Partly (REJECTED guard and terminal snapshot only) | Durable per-action rollback log consulted before each action; hash binding; replay rejection (phases 3–4). |
| F7 | `crash-manager.ts` `recoverSessions`, `initializeCrashDetection` | After a restart only the session of `allLogs[0]` is reconstructed and monitored. The single cron job is bound to that one session id. `JSON.parse` into `SessionData` does not revive int64 or enum fields. | Read | Yes | Latest snapshot per session, `fromJson(SessionDataSchema, …, { ignoreUnknownFields: true })`, one job scanning all sessions. |
| F8 | `crash-manager.ts` `checkCrash`, `checkAndResolveCrash` | Crash classification is wrong in three ways. (a) No terminal-state check. (b) `new Date("<epoch-ms string>")` is `NaN`, so the timeout branch never fires for rows written by the forward path, while ISO-stamped terminal rows do fire it. (c) `Number(sessionData.maxRetries)` is `0` when unset, which skips the loop and falls straight into "all attempts exhausted, initiating rollback". | (b) Executed; (a), (c) Read | Yes | Port `checkCrash` with terminal guard, `parseLogTimestampMs`, and defaulted `maxRetries`. |
| F26 | `services/gateway/gateway-orchestrator.ts`, `plugin-satp-hermes-gateway.ts` | The branch removes upstream security code. Gone from the orchestrator: `assertCounterpartyTransportSecurity` and the `tls` option (secure-channel check, core-16 §5.4.2), the response-signing and response-verification interceptors on stages 1–3, `resolveLocalSigningKeys`, and the keep-alive agents. Gone from the gateway: `tls: this.tls` and the startup call to `resolveLocalSigningKeys()`. The supporting modules (`core/cryptography/*`, `validate-tls-config.ts`, `SecureChannelRequiredError`) are still present, so this is a stale copy of one file, not a design choice. A rebase replays the same deletion and will not repair it. | Executed | No (older base) | Take upstream's version of both files and reapply only the crash-recovery changes (phase 1 step 1). |

### Required

| ID | Where | Issue | Check | In 9f2c | Fix |
|----|-------|-------|-------|---------|-----|
| F9 | `server-service.ts`, `crash-manager.ts`, `crash-recovery-activities.ts` | Only the "source gateway crashed" direction works. Older handlers read `getServerSessionData()` and `clientGatewayPubkey`; senders resolve the channel from `recipientGatewayNetworkId` only. On the client view that field is first set in stage 1, so a stage-0 crash has no channel to recover over. | Read | Server side yes; senders no | Role-based session view, counterparty key and counterparty network in every path; resolve the channel the way `SATPManager.transfer` does (`receiverAsset.networkId.id`). |
| F10 | `server-service.ts` `handleRecover` | An empty diff is an error ("No logs Found"). In `9f2c` the RECOVER-UPDATE push is skipped instead, so the workflow times out and rolls back. Draft §5.4.1 (crash before sending anything) expects a RECOVER-UPDATE and then continuation. | Read | No | Always send RECOVER-UPDATE, possibly with zero entries. |
| F11 | `client-service.ts`, `server-service.ts` | Draft-required fields are unimplemented: `hash_recover_message`, `hash_recover_update_message` (one carries `// TODO: implement`), `entries_changed`, `proofs`. `satp_phase` and `last_entry_timestamp` are sent and never checked. The pushed RECOVER-SUCCESS omits `context_id`. `is_backup` and `new_identity_public_key` are accepted and ignored. | Read | No | Compute and verify the hashes; fill `entries_changed`; reject `is_backup = true` until primary-backup exists. |
| F12 | `server-service.ts` `handleRecoverUpdate`; `crash-manager.ts` `processRecoverRequest` | Log intake is weakly validated. RECOVER-UPDATE is accepted for any known session in any state, with no outstanding RECOVER required and no bound on entry count. `payload_hash`, `message_signature`, `last_entry_hash` are unused. Entries are stored under key `<sessionId>:<seq>` with `type = satpPhase`, a scheme neither the forward flow nor `recoverSessions` reads, so applying them does not change session state. The older path copies the counterparty's `hashes`, `signatures`, `processedTimestamps` into local session data unchecked and uses `create`, which fails on retry. | Read | Partly | Accept only while RECOVERING and when the hash matches; cap entries; verify per-entry integrity; store under the forward-flow key scheme. |
| F13 | `crash_recovery.proto` | Two wire shapes per step. Logs travel in `RecoverResponse.recovered_logs` (`PersistLogEntry`) and in `RecoverUpdateRequest` (`LogDiff`). `RollbackResponse` carries the peer's rollback result and the URN `rollback-ack-msg` while a `RollbackAck` RPC also exists. The orchestrator registers a `"rollback"` client that is a second client of the same service. | Read | n/a | One shape per message; ROLLBACK-ACK becomes its own message (phase 3, decision 3). |
| F14 | `database/repository/knex-local-log-repository.ts` `fetchLogsFromSequence`; stage services | The diff assumes both gateways share one sequence space. Each gateway increments its own `lastSequenceNumber` per message and writes several entries under the same number; the query uses strict `>`, so the counterparty's entries at the crash sequence are never sent. | Unverified | No | Write a test that pins the diff for draft §5.4.2, then fix the boundary or key the diff differently. |
| F15 | `crash-manager.ts` | Detection is armed only if sessions exist at boot. The pause is global and the loop awaits each session, so one slow recovery blocks all others. Nothing prevents the forward stage handler and a rollback from acting on the same session at once; `State.RECOVERING` exists and is never set. | Read | No | Arm unconditionally; per-session in-flight guard; set RECOVERING and make stage handlers refuse a session in that state. |
| F16 | `crash-manager.ts` `checkCrash` | Staleness defaults to 30 s. Adapter approval gates wait up to 300 s and ledger finality can exceed 30 s, so a live transfer can be classified as crashed. | Read | No | Use the session's own timeout and skip sessions with a pending adapter gate. |
| F17 | `temporal/workflows/crash-recovery-workflow.ts` | Each wait is a fixed 30 s, unrelated to the session timeout or `lockAssertionExpiration`. Draft §5.2.2 ties the choice between recovery and rollback to the transfer timeout. | Read | No | Derive the deadline from session data. |
| F18 | `server-service.ts` `handleRollback` | `failedActions` filters on `status !== "COMPLETED"`, but entries use `SUCCESS`/`FAILED`, so every successful action is reported as failed. | Read | Yes | Filter on `FAILED`; type the status as an enum. |
| F19 | `rollback/stage0-rollback-strategy.ts` | Network ids look swapped: the client unwraps `senderAsset` through the recipient network, the server unwraps `receiverAsset` through the sender network. Same on `upstream/main`. With the branch's fail-closed `resolveNetworkId` this fails on a two-gateway deployment. No test asserts the network. | Unverified | No | Add the test first; fix if confirmed. |
| F20 | `temporal/activities/monitor-activities.ts`, `crash-recovery-activities.ts` | The parked heartbeat path treats every session without recent logs as stale, including completed ones, and `executeRollbackActivity` only guards against `REJECTED`. Enabling the heartbeat as written could roll back completed transfers. | Read | No | Exclude terminal sessions; guard COMPLETED and RECOVERED; keep it unscheduled until then. |
| F21 | `src/test/typescript/unit/crash-recovery/crash-recovery-proto-structures.test.ts`, `repro-verify.test.ts`, `unit/orchestrator-secure-channel.test.ts` | Compile errors: three imports of the deleted sub-protocol modules; an upstream test importing `assertCounterpartyTransportSecurity` and passing a `tls` option, both removed by the branch (F26). | Executed | n/a | Rewrite the first two against the unified proto. The third passes again once F26 is fixed; do not touch the test. |
| F22 | `server-service.ts`, `crash-manager.ts` | Errors are generic `Error`s (one message is just `Error: <sessionId>`). Failures in fire-and-forget pushes are only logged, so the peer waits for a timeout. | Read | Partly | Typed errors from `core/errors/`; map to ConnectRPC codes. |
| F27 | `plugin-satp-hermes-gateway.ts` | The Temporal worker bootstrap is not awaited (`void …startTemporalWorker().catch(log)`). If Temporal is unreachable the gateway starts, reports healthy, and has no recovery; the only trace is one error log. With Temporal as the only engine this is a silent loss of the feature. | Read | No | Await the bootstrap and fail startup, with a bounded retry for slow Temporal starts. |
| F28 | `core/crash-management/crash-handler.ts`, `temporal/workflows/crash-recovery-workflow.ts` | Log entries travel through Temporal. `handleRecoverUpdate` persists the diff, then the handler sends the same entries (including serialized session data) in the `recoverUpdate` signal, and the workflow writes them again through `applyLogDiffActivity`. The entries end up in Temporal workflow history, outside the gateway's log store and its access control (draft §7), and are written twice. | Read | No | Signal only `{ sessionId, updateHash, entryCount }`; the workflow reads from the local log. |

### Nit

| ID | Where | Issue | Fix |
|----|-------|-------|-----|
| F23 | proto, `temporal/`, docs | 13 references to recovery draft -04, 4 to core-12/-13; `SATP_CRASH_VERSION` already says `v06`. | Update to -06 and core-16. |
| F24 | `knex-local-log-repository.ts` | Timestamps are stored as strings in two encodings and ordered lexicographically. `where({ sessionID })` does not match the column `sessionId` on a case-sensitive database (inherited). | One encoding; fix the column name; covered by the Postgres run in Plan 002 T6. |
| F25 | `temporal/worker.ts` and others | `console.error` in shutdown; `SATPStage[3]` style magic indexes; `GenMessage<any>`; `send…Request` methods that only build a message; four `cleanup()` bodies that are TODO stubs; `sequence_number` is `int32` in `RecoverRequest` and `int64` elsewhere. | Tidy alongside the phase that touches each file. |

## Plan

### Phase 0 — Protect, rebase, baseline

Nothing in phases 1–6 starts until this phase is done.

1. **Pin the lost work.** `git branch rescue/crash-recovery-remediation
   9f2c4782b`. Creating a ref is outside the read-only git commands I may run
   unasked, so this needs your go-ahead or you run it.
2. **Make the tree clean.** 21 files are staged and uncommitted, including
   the proto reorganisation that phase 1 builds on. A rebase needs them out
   of the way. Either you commit them as one work-in-progress commit (history
   is rebuilt in Plan 002 anyway), or you approve `git rebase --autostash`.
   The first is safer: I have not verified that autostash restores the
   staged/unstaged split.
3. **Fetch and rebase.** `git fetch upstream`, then `git rebase
   upstream/main`.
   - Fetch failed twice in this sandbox today (`Could not resolve host:
     github.com`), so the figures below use the local ref
     `upstream/main` = `e9affbc8f` (2026-12-01), which may be behind.
   - Against that ref the branch is 3 ahead and 6 behind. Upstream changed 58
     files; the only one the branch also changes is `docs/mkdocs.yml` (each
     side adds one nav line). None of the staged files changed upstream, and
     `yarn.lock` did not change upstream.
   - A trial merge of the two tips (`git merge-tree --write-tree`) produced
     no conflicts. That is a merge of tips, not a replay of each commit, so
     treat "no conflicts" as likely, not certain.
4. **Check what the rebase does not fix.**
   - F26 survives: the replayed commit deletes the same orchestrator code.
     Confirm with `git diff upstream/main -- <orchestrator>` and fix in
     phase 1.
   - Re-run `ci-config-drift.test.ts`; the previous rebase reintroduced a
     stale Besu image pin in the workflow file.
5. **Read the new upstream rules.** The six commits change `PULL.md`:
   single-commit pull requests are preferred, and the `Triage_Ready` link is
   now enforced by a bot. Plan 002 part C is written against them.
6. **Baseline.** `nvm use 20.20.0`, `yarn configure`, then record `yarn tsc`
   and `test:unit` results for this worktree. This replaces the approximate
   type-check in "How findings were checked".
7. Explain or discard the uncommitted 371-line `yarn.lock` change.

Exit: rescue ref exists; branch sits on current `upstream/main`; tree state
is known; baseline numbers are recorded in this file.

### Phase 1 — Restore the remediated core on the unified proto

1. Fix F26 first. Take `gateway-orchestrator.ts` and
   `plugin-satp-hermes-gateway.ts` from `upstream/main` and reapply only the
   crash-recovery changes: the crash client on each channel, the shared
   session map, the `CrashManager` wiring, and removal of upstream's "not yet
   supported" startup error.
2. Take `crash-manager.ts` and `server-service.ts` from `9f2c4782b`. Rename
   the 15 `…V2…` identifiers to the unified names and adjust signature field
   names (`client_signature` on RECOVER, RECOVER-SUCCESS, ROLLBACK).
3. Keep the staged proto, `crash-handler.ts`, `client-service.ts`, activities.
4. Restore the five suites and port them the same way.
5. Delete upstream's direct-RPC recovery path from `CrashManager`:
   `handleRecovery`, `processRecoverRequest`, `initiateRollback`,
   `executeRollback`, `sendRollbackMessage`, `processRollbackResponse`,
   `performCleanup` (decision 1).
6. Upstream's suites for that path are not simply deleted. Keep
   `two-gateway-connect-harness.ts` and re-point the convergence scenarios
   at the Temporal path using `TemporalTestServer`; they become the wire
   tests of phase 2. Drop only the cases that assert behaviour of the
   deleted methods, and list each dropped case in the pull request.
7. Await the worker bootstrap at startup. (F27)
8. Fix F21.

Closes F1, F2, F4, F7, F8, F26, F27 and the server half of F9.
Exit: `yarn tsc` clean; restored suites and `orchestrator-secure-channel`
pass; the e2e header matches the code; `git diff upstream/main` on the
orchestrator shows only crash-recovery additions.

### Phase 2 — One signing scheme

1. Sign and verify every crash-recovery request and response with the
   canonical proto-JSON helpers; remove instance-form signing from these
   paths.
2. Add one wire-level test per message: sign, send through a real ConnectRPC
   transport, verify on the far side. A tampered field must fail.

Closes F3. Exit: the six request/response pairs verify over the wire.

### Phase 3 — Wire contract

1. One shape per message (F13).
   - `RecoverResponse` becomes a receipt; logs travel only in RECOVER-UPDATE.
   - `RollbackResponse` becomes a receipt; the result travels in ROLLBACK-ACK
     (design below).
   - Both messages exist upstream with other fields, so the removed field
     numbers are marked `reserved`, not reused. A gateway on upstream's proto
     and one on this proto cannot recover with each other; upstream refuses
     to enable crash recovery, so no deployment is affected.
   - Drop the `"rollback"` client alias; one `crash` client per channel.
2. Compute `hash_recover_message` and `hash_recover_update_message`; the
   receiver rejects a mismatch. Fill `entries_changed`. (F11)
3. Always answer RECOVER with RECOVER-UPDATE, including the empty case. (F10)
4. Validate intake (F12) and reject `is_backup = true` with a clear error.
5. Stop sending log entries through Temporal. (F28)
6. Pin and fix the diff boundary (F14).
7. Regenerate with `codegen:proto`; never hand-edit `generated/`.

Closes F10–F14, F28 and the replay half of F6.

#### ROLLBACK and ROLLBACK-ACK as two messages (decision 3)

Terms: the *initiator* is the gateway that decides to roll back; the
*responder* is its counterparty. Either role (client or server) can be
either.

| Step | Who | What |
|------|-----|------|
| 1 | Initiator workflow | Runs its local rollback (phase 4 rules; idempotent through the rollback log). |
| 2 | Initiator workflow | Sends `Rollback`. The request carries what the initiator did (`success`, `actions_performed`, `proofs`), as in draft §5.3.4. |
| 3 | Responder handler | Verifies signature, session and state. Refuses with a typed error if the session is past the point of no return. Records the request hash in the log, starts its own rollback workflow, and returns a signed receipt at once. No ledger work happens inside the RPC. |
| 4 | Responder workflow | Runs its local rollback, then sends `RollbackAck` with `success`, `actions_performed`, `proofs`, `failed_actions` and `hash_rollback_message`. Retries the send with backoff. |
| 5 | Initiator handler | Verifies the signature and that the hash matches the ROLLBACK it sent, then signals its workflow with the outcome (today the signal carries only the session id). |
| 6 | Initiator workflow | Ack with success: done. Ack with failure, or no ack by the deadline: the local rollback stands, the session goes to `ERROR` with reason "peer rollback unconfirmed", and a metric fires. While waiting it re-sends ROLLBACK with backoff; the responder treats a repeat as a no-op and re-sends its ack. |

Rules that follow from this:

- One rollback workflow per gateway per session, with the existing id
  `rollbackWorkflowId(instanceId, sessionId)`, covers both roles. If both
  gateways time out and both initiate, each receives the other's ROLLBACK
  while its own workflow runs; the handler signals that workflow, which sends
  the ack once its local rollback is done.
- `RollbackAckRequest` gains two fields the draft does not have:
  `hash_rollback_message` and `failed_actions`. This is recorded as a
  deviation (Plan 002 appendix item 3).
- Draft §5.4.3 has a gateway send ROLLBACK-ACK without having received
  ROLLBACK, after learning of the rollback from the log. The same send
  activity serves that case, with an empty hash (Plan 002 G3).
- The responder must run Temporal too. If its crash service is absent, the
  initiator gets an RPC error on step 2 and ends at step 6's deadline branch.
- `rollback-workflow.ts` currently documents the opposite ("completion does
  NOT depend on the signal"); that comment and the `RollbackAckResult` type
  go.

### Phase 4 — Asset-safe rollback

1. Record each ledger action in the log as it happens (the draft's rollback
   list, §5.2.3) and record each compensation as init/exec/done.
2. Replace stage-keyed strategies with one decision function over
   (role, recorded actions, ledger state):
   - lock done, burn not done: unlock;
   - mint done, assign not done: burn the minted asset;
   - burn done (commit-final sent): no rollback; roll forward or hold for an
     operator;
   - nothing done: no ledger action.
3. Check ledger state before acting (`verifyLockAsset`,
   `verifyAssetExistence` already exist on the execution layer).
4. Before each compensation consult the rollback log; skip what is done.
5. Guard COMPLETED and RECOVERED as well as REJECTED. (F20)
6. Fix F18; test and settle F19.

Closes F5, F6, F18–F20.
Exit: a table-driven unit test covers every step of core-16 Figure 2 for both
roles against a fake bridge that tracks balances, and asserts that total
supply is conserved and that a repeated rollback is a no-op.

### Phase 5 — Detection and concurrency

1. Arm detection unconditionally; one scan over all sessions; no global
   pause. (F15)
2. Per-session in-flight guard; set `State.RECOVERING`; stage handlers refuse
   a session in that state. (F15)
3. Session-derived staleness and workflow deadlines. (F16, F17)
4. Send recovery from either role. (sender half of F9)

### Phase 6 — Hygiene

F22–F25, each alongside the phase that already touches the file.

## Verification

- Per phase: the unit suites named in its exit criteria.
- After phase 3: a two-gateway test of the six-step rollback exchange,
  including a repeated ROLLBACK, a lost ack, and both gateways initiating.
- After phase 5: `test:integration:crash-recovery` (Docker and Besu), plus a
  second scenario where the destination gateway is the one that crashed.
- Lint gates: `yarn lint`, `lint:protobuf`, `yarn tsc`.

## Implementation status

Recorded 2026-12-04, after implementation.

### Checks run

| Check | Result |
|---|---|
| `tsc --noEmit` on the hermes package | 0 errors (baseline: 5) |
| Hermes unit suite, 66 suites | 62 pass, 923 tests. The 4 failing suites (14 tests: `shutdown-state`, `free-port`, `docker-cleanup`, `satp-v16-compliance`) fail on `listen EPERM`: the sandbox forbids listening sockets. None touches crash recovery. |
| Crash-recovery unit suites, 13 suites | 281 tests pass |
| eslint on changed files | 0 errors; 4 `no-explicit-any` warnings, all in upstream lines |
| prettier, cspell on changed files | clean |
| `buf lint` | `crash_recovery.proto` clean; 6 findings remain in `protocol_messages.proto` (Plan 002 C1) |
| `buf generate` | generated files match the proto |
| Integration suites | not run: no Docker, no Temporal test server, no network in the sandbox |

Mutation checks: removing the point-of-no-return rule fails 5 tests;
disabling the backoff, and removing the conclusion tie-break, each fail 1.

### Deviations from the plan

1. **The five suites of `9f2c4782b` were not restored verbatim** (phase 1
   step 4). The API they targeted no longer exists; their cases are
   re-expressed in `crash-manager-v13`, `recovery-services-v13`,
   `two-gateway-convergence-v13`, `rollback-plan`, `rollback-executor`,
   `recovery-messages`, `crash-detection` and `workflow-launcher`.
2. **Rollback does not check ledger state** (phase 4 step 3).
   `verifyLockAsset` and `verifyAssetExistence` on the bridge are stubs that
   throw. The decision is taken from the forward flow's ledger-action log
   rows instead; an action with `exec` and neither `done` nor `fail` is
   unknown and the session is held for an operator.
3. **The recovery workflow does not hand off to rollback.** `CrashManager`
   retries recovery up to `maxRetries` and then starts rollback, so a retry
   cannot race a rollback.
4. **A recovered session can still be rolled back.** Without session
   resumption (Plan 002 G1) a RECOVERED session does not continue; the
   counterparty times out and sends ROLLBACK, which the recovered gateway
   honours. Since Plan 002 step 3 (`f2e2db60b`, 2026-12-06) a RECOVERED
   session continues only when the application calls
   `SATPManager.resume` on it; until then it refuses every request with
   `Unavailable`, and ROLLBACK is still honoured.
5. **The `/protocol` client transport carries the signing interceptors.**
   Without them the server's JWS verification rejects every control message.
   This is Plan 002 C1 scope, done here because the orchestrator was being
   restored.
6. **Per-stage rollback strategies are deleted**, replaced by
   `rollback-plan.ts` (pure decision) and `rollback-executor.ts`.

### Findings made during implementation

- **F29.** Session reconstruction read the newest row of a session, which
  can be a ledger-action `done` row holding a proof, not a snapshot. Fixed:
  the newest row that parses as a snapshot is used.
- **F30.** A gateway that came back after its counterparty had already
  rolled back completed the recovery exchange and ended RECOVERED with its
  asset still locked, while the counterparty had burned its own. Fixed:
  RECOVER for a session that was rolled back or is held is refused
  (`Aborted`); the sender rolls back at once, and its ROLLBACK releases the
  counterparty's "peer rollback unconfirmed" hold.
- **F31.** Two concurrent checks of one session could both start a
  resolution, because the in-flight entry was registered after an await.
  Fixed.
- **F32.** A conclusion logged in the same millisecond as another snapshot
  could lose the tie and the session was rebuilt as unfinished. Fixed: the
  terminal row wins ties.
- **F33.** `services.test.ts` expected the terminal row under a key the code
  never wrote; the suite failed on the branch before this work. The test now
  derives the key from the constant.
- The responder workflow id prefix was an extension of the recovery prefix,
  so two gateways with related instance ids could collide. It is now
  `recovery-responder-`.

### Second round, after Rafael's review of the implementation

Ruled 2026-12-04: keep the strategy pattern; rollback must check ledger
state; consolidate the tests; 60 s and 3 attempts as defaults; delete the
duplicate test. Implemented in a further `fixup!` commit.

1. **Strategy pattern restored.** `RollbackStrategy`,
   `RollbackStrategyFactory` and `Stage{0..3}RollbackStrategy` are back
   under their upstream names. Each stage's strategy decides which
   compensations its stage needs; a shared base class
   (`base-rollback-strategy.ts`) reads the log, checks the ledger and runs
   each compensation at most once. `CrashManager` takes a
   `rollbackStrategyFactory` option to swap the implementation. Deviation 6
   above no longer applies. Upstream's `cleanup()` method, a no-op in all
   four strategies, is not restored.
2. **Why they had been removed.** Upstream's strategies chose what to undo
   from the stage alone: they compensated actions that had not happened,
   could run twice, and upstream's stage-3 client strategy re-minted. The
   first implementation replaced them with one log-driven executor. That
   removed the swappable seam along with the defects, which was not asked
   for.
3. **A stage that does not fit the log is held.** Choosing by stage alone
   could close a session with a ledger action still in place. If the log
   records an action the stage cannot have performed, the session is held.
4. **Rollback checks ledger state.** `verifyLockAsset(asset)` and
   `verifyAssetExistence(asset)` are implemented in
   `SATPBridgeExecutionLayerImpl` over the leaves' existing `getAsset` and
   `getAssets`, which are now declared on `BridgeLeafFungible` and
   `BridgeLeafNonFungible`. Their signatures changed from
   `(assetId, invocationType)`; both threw "Not implemented" before.
   Deviation 2 above no longer applies:
   - an action with no logged outcome is settled by what the bridge holds;
   - before every compensation the ledger is read again, and an asset the
     bridge no longer holds is not compensated;
   - a compensation that an earlier run started and did not log is settled
     the same way;
   - an unreadable ledger changes nothing and the rollback is retried.
5. **Limit of the ledger check.** The wrapper contract keeps one balance
   per asset id. What the bridge holds is attributed to a session only when
   no other open session of the same gateway moves the same asset;
   otherwise the session is held. A transaction that was submitted and is
   still pending when the ledger is read is not seen.
6. **Timing.** `crashRecoveryTimeoutMs` (60 s) and `crashRecoveryMaxRetries`
   (3) are gateway config fields, validated by the CLI. A session's own
   `maxTimeout` and `maxRetries` still win. The negotiated lock duration is
   no longer used as the silence threshold. The test gateways use one
   second.
7. **Tests consolidated** into `unit/crash-recovery/`. Cases that repeated
   each other across suites were merged: refusals live in the server-service
   suite, the wire error codes in one table, the pure classification in
   `crash-detection`. `integration/recovery/recovery-crash-v13.test.ts` and
   the `test:integration:recovery` script are deleted.
8. **Not done here: `/resume`.** It is resumption (Plan 002 G1, B4). Its
   design, and why the endpoint cannot be generated in the sandbox, are in
   Plan 002.

9. **Unwrap at the end of every rollback** (ruled in the question round,
   Q8). Every stage's strategy undoes the wrap after its compensations,
   when this session wrapped the asset, the bridge holds nothing under its
   id, and no other open session uses it. A wrap that is left in place, or
   that cannot be attributed, no longer holds a session. Entries that undid
   nothing carry the new status `NOT_NEEDED` and are not reported to the
   counterparty as performed.
10. **CI job `run-satp-tests-recovery` removed** from
    `.github/workflows/satp-hermes-workflow.yaml`, with Rafael's approval
    (Q15); its test folder is empty.

Checks after items 9 and 10: `tsc --noEmit` 0 errors; crash-recovery unit
suites 12 suites, 301 tests; eslint, prettier, cspell clean.

Checks after the second round: `tsc --noEmit` 0 errors; crash-recovery unit
suites 14 suites, 312 tests; eslint 0 errors; prettier, cspell clean. The
ledger checks ran against a fake leaf only.

### Third round — closing the plan

Rafael asked on 2026-12-04 for this plan to be implemented fully. Each
finding and each line of "Verification" was checked against the code. What
that found, and what was done:

1. **F25, last item.** `RecoverRequest.sequence_number` was `int32` while
   the log's sequence number is 64-bit. It is `int64` now; the handler
   refuses a negative value or one past JavaScript's safe integer range.
2. **F27 had no test.** The number of tries and the pause are now options
   of the crash manager (`temporalConnectAttempts`, `temporalConnectRetryMs`;
   defaults 5 and 2 s, unchanged). Two tests: startup fails after the
   configured tries and rebuilds nothing; startup succeeds after a failed
   try and then rebuilds the sessions.
3. **F19 had no test.** `rollback-strategies.test.ts` records the network
   of every bridge a rollback asks for: the client compensates on the
   sender network and the server on the recipient network, also when only
   the stage-0 wrap is undone.
4. **Upstream cases that had lost coverage** are back (see the table
   below): a message signed by a gateway that is not the counterparty is
   refused for all six message types; RECOVER-SUCCESS is refused when the
   session is not recovering; the factory picks the strategy of the stage.
5. **Destination-crash scenario** added to the Besu suite ("recovers a
   session the server gateway crashed in"). It compiles. It has never run.
6. **F23 leftovers.** The diagram says -06. The Temporal deployment guide
   names the versions in use (SDK 1.23.0, server 1.27.0 from the compose
   file), says that startup fails without Temporal, and its three links to
   the architecture note resolve. The three files in `docs/knowledge/`
   (2,440 lines, written against recovery -04 and core-13) were not
   rewritten; each now opens with a note saying so.

Mutation checks on the new tests: compensating on the wrong network fails
2; a wrong factory mapping fails 1; skipping the signature check fails 6;
dropping the RECOVERING guard fails 2; ignoring the tries option, and
swallowing the startup failure, each fail 1.

Checks after the third round: `tsc --noEmit` 0 errors; crash-recovery unit
suites 12 suites, 314 tests; whole hermes unit suite 63 of 67 suites and
969 tests pass, and the 4 failing suites are the `listen EPERM` ones named
above; eslint, prettier and cspell clean on the changed source files;
`buf lint` clean for `crash_recovery.proto`; `buf generate` leaves no
drift.

#### State of each finding

| Finding | State | Evidence |
|---|---|---|
| F1 | Closed | Branch `rescue/crash-recovery-remediation` holds `9f2c4782b`. |
| F2–F11, F13–F18, F20, F22, F28–F32 | Closed | Unit suites in `unit/crash-recovery/`. |
| F12 | Closed, with a deviation | See below. |
| F19 | Closed | Test added in this round. |
| F21, F33 | Closed | `tsc` reports 0 errors; `services.test.ts` passes. |
| F23 | Closed | Item 6 above, and the rewrite in the fourth round. |
| F24 | Closed | Every log writer stores numeric milliseconds; the column name is fixed. Run on SQLite only. |
| F25 | Closed | No `console.*`, `SATPStage[n]` or `any` in crash-recovery code; item 1 above. |
| F26 | Closed | The orchestrator differs from upstream by 54 added lines and one changed line. |
| F27 | Closed | Tests added in this round. |
| F34, F35 | Closed | Fourth round. F35 is a test fix that compiles and has not run. |
| F36 | Closed | Fifth round. |

#### Deviation on F12

The plan said to validate the counterparty's entries and apply them to the
session. They are validated and stored as `counterparty:<phase>` rows,
apart from the gateway's own log, and the session state is not changed
from them. Applying another gateway's view of the transfer to one's own
session is only safe together with the resume rule (who re-sends what),
which is Plan 002.

#### Upstream test cases

Upstream has 31 crash-recovery unit cases in three suites. 27 are kept,
under the same or a more specific name. The other four changed meaning
(first four rows). The last two rows are changes outside those suites.

| Upstream case | Here |
|---|---|
| detects a crash from an incomplete operation, recovers, and reaches RECOVERED | Dropped on purpose. A session of the running process with an operation in flight is not a crash. Recovery of a rebuilt session is covered by "recovers each rebuilt session through its own workflow" and the convergence suite. |
| contains rollback-start failure when no strategy applies | The factory always returns a strategy; the stage-3 one refuses a finished transfer. Covered by the factory table and "a server that saw commit-final refuses". |
| processes a signed RollbackRequest by executing the counterparty strategy and acks | The handler no longer runs the strategy; it starts the responder workflow. Covered end to end by "unlocks on the source and burns on the destination, then both sessions are rejected". |
| tolerates an out-of-order RecoverSuccessRequest | Inverted: such a message is refused ("refuses a RECOVER-SUCCESS for a session that is not recovering"). |
| should throw when flag is true (crash recovery not yet supported) | Replaced: the flag is accepted with a Temporal address and refused without one. |
| integration `recovery/recovery-crash-v13.test.ts` | Deleted as a duplicate of the Besu suite, on Rafael's instruction. |

#### Gates of "Verification" that stay open

- `test:integration:crash-recovery`: closed in the sixth round. It ran on
  2026-12-05 and passes.
- `lint:protobuf`: closed in the fifth round. `buf lint` exits 0.
- `yarn lint` and `yarn tsc` were not run as such: `yarn` hangs in the
  agent session. The tools they call were run directly on the changed
  files and on the hermes package.
- Re-checked 2026-12-05 at `2341fca6e`: `tsc --noEmit` 0 errors;
  `buf lint` exit 0; the crash-recovery, stage-handler and
  config-validation unit suites, 31 suites and 530 tests, pass. The
  integration suite was started again and its three scenarios failed in
  setup with `connect EPERM /var/run/docker.sock`. The sandbox still
  refuses the Docker socket, listening sockets (`EPERM`), DNS for
  github.com and registry.npmjs.org, and has no Java runtime.

### Fourth round — knowledge files, and running the tests

Rafael asked on 2026-12-04 for the tests to be run if possible and for the
three knowledge files to be "rewritten for 06 (update to 13)". The second
part was read as: describe the gateway as it is after the SATP v13 update
(wire version `v13`, proto package `cacti.satp.v13`, core-16). To be
confirmed.

1. **The integration suite was started and could not run.** All three
   scenarios fail in setup with `connect EPERM /var/run/docker.sock`. The
   agent session's sandbox also refuses listening sockets (`EPERM`) and
   outbound network from the shell. The suite has still never run.
2. **Knowledge files rewritten** from the text of -06, fetched from the
   IETF archive, and from the code:
   - `ietf-crash-recovery.md`: the draft section by section, fifteen open
     points in -06 with what the gateway does about each, and a table of
     what is implemented.
   - `integration-architecture.md`: the implementation. Detection,
     the two exchanges with the checks on each message, rollback rules,
     session states, wire rules, log rows. It no longer describes a design
     that was never built (shared Temporal cluster, signals between
     gateways, heartbeats as log entries).
   - `temporal-ts.md`: Temporal as this package uses it: configuration,
     workflow ids and policies, signals, queries, failure types, activity
     options, what the tests cover.

   The three files went from 2,455 lines to 1,366, diagrams included.
3. **Ten diagram sources rewritten** (`docs/diagrams/temporal-*.mmd`). They
   were copies of the old files' diagrams. The knowledge files embed the
   same text as the `.mmd` files. The two primary-backup diagrams now show
   the draft's §6.1 only and are labelled as not implemented.
4. **F34, found while documenting, fixed.** At startup the worker began
   polling before the sessions were rebuilt from the log. A workflow left
   open by the previous process could run an activity that found no
   session and failed for good. Sessions are now rebuilt first. One test;
   it fails with the old order.
5. **F35, found while documenting, fixed.** The Besu suite's rollback
   scenario asserted the server's state as soon as the client was
   `REJECTED`. The client is `REJECTED` when its own unlock is done, before
   ROLLBACK is sent. The test now waits for both gateways and for the
   client's rollback workflow to end. Compiles; not run.
6. `workflows-and-activities.md` and the operations guide follow the above.

Checks after the fourth round: `tsc --noEmit` 0 errors; crash-recovery unit
suites 12 suites, 315 tests; eslint, prettier and cspell clean on the
changed source files; the 11 `temporal-*.mmd` files and the 12 embedded
blocks parse with mermaid 11.16.1, the version of the docs pipeline; no
broken relative link in the five changed documents. The diagrams were not
rendered: `mmdc` needs a browser, which the sandbox does not start.

Read in the code and not changed:

- An open `rollbackWorkflow` whose `executeRollbackActivity` died with the
  process fails only when that activity's 10-minute timeout expires. The
  restarted gateway attaches to that run and waits for it. A heartbeat on
  the activity would shorten this. Not observed on a running system.
- `OtelActivityInboundInterceptor` restores a trace context from activity
  headers. Nothing writes those headers.

### Fifth round — protobuf lint, and exact rebuilds

Rafael asked on 2026-12-04 for the lint findings to be fixed and for
request replay to be added to the stage handlers. Replay is Plan 002 work
(A6) and is recorded there. Two things belong here. Commits `920fb1aef`
and `2341fca6e`.

1. **`lint:protobuf` passes.** The three answer messages of
   `protocol_messages.proto` are named after their RPC
   (`RejectSessionResponse`, `ErrorSessionResponse`,
   `AbortSessionResponse`; they were `*Ack`). The three requests stay the
   control messages core defines; for them the rule
   `RPC_REQUEST_STANDARD_NAME` is excepted with a comment that gives the
   reason. So three findings are fixed by a rename and three by a stated
   exception. The alternative for the requests, wrapper types that also
   carry the sender's signature, is Plan 002 FU8.
2. **F36, found while preparing replay, fixed.** A session rebuilt from its
   log had every 64-bit value above 2^53 rounded, because the snapshot
   writes such a value as a bare JSON number and `JSON.parse` reads it as a
   double. Observed: an amount of 1000000000000000001 was rebuilt as
   1000000000000000000. For a non-fungible asset that field is the token
   id, so a restarted gateway would have recovered or rolled back another
   token id. Fungible amounts above 2^53 could not be affected: upstream's
   forward flow refuses them before any ledger call. Fixed with
   `parseSessionSnapshot`, which the crash manager now uses. A test fills
   every field of a session, the sixteen protocol messages included, and
   checks that the rebuilt session is equal.

Checks after the fifth round: `tsc --noEmit` 0 errors; whole hermes unit
suite 65 of 69 suites and 1002 tests pass, and the 4 failing suites are
the `listen EPERM` ones; eslint 0 errors, prettier and cspell clean on the
changed source files; `buf lint` exit 0; `buf generate` leaves no drift.

### Sixth round — the integration suite runs

2026-12-05. The agent session had Docker, listening sockets, outbound
network and Java for the first time. Details, and what was added beyond
this plan, are in Plan 002, "Session of 2026-12-05".

1. **`test:integration:crash-recovery` ran for the first time.** Two of its
   three scenarios passed at once: recovery of a session the client crashed
   in, and of one the server crashed in. The rollback scenario failed.
2. **F37, the cause, was in the test.** Its session snapshot named no
   network for the asset (`senderAsset.networkId`). A real session always
   has one; the transact request is refused without it. The rollback asked
   the bridge manager for an undefined network and failed on every attempt
   with `LeafError`. The unit suites could not see this: their fake bridge
   accepts any network. Fixed in the snapshot. The three scenarios pass.
3. **F38, found on the way.** The failure read `LeafError: Leaf Error`. The
   bridge errors carry their detail in `cause` and a fixed text in
   `message`, and the activity and the `rollback:` fail row stored
   `String(error)`. `describeError` now appends each cause. One unit test.
4. **The rollback path is confirmed on a ledger.** The unlock on
   Besu is asserted by the owner's balance, as initiator on hand-written
   rows and as responder on rows written by a real transfer (Plan 002).

What ran, at the working tree on top of `2341fca6e`:

| Suite | Temporal | Ledgers | Result |
|---|---|---|---|
| `besu-besu-crash-recovery-transfer` (3 scenarios) | time-skipping test server | Besu | pass |
| the same | compose server, `temporalio/auto-setup:1.27.0` on Postgres, namespace `satp` | Besu | pass |
| `besu-ethereum-gateway-crash-transfer` (2 scenarios, new, Plan 002) | both of the above | Besu and Ethereum | pass |

5. **F39, found under Plan 002 (FU8).** A destination gateway sent its
   Reject, Error and Abort messages to itself, through its loopback
   channel, because the control senders tried the recipient network first
   whatever the role. This is deviation 5 of this plan, the `/protocol`
   client, never run between two gateways until now. Fixed; see Plan 002.

### Seventh round — resume, without the integration suites

2026-12-05, a later session. The sandbox had no Docker, no listening
socket and no Temporal. Rafael waived Q55 for Plan 002 step 3 ("waive q55
and continue work (run tests etc)"), so resume was built against the unit
suites only. Details in Plan 002, "Step 3 — resume". Committed as
`f2e2db60b` on 2026-12-06, when Rafael accepted its ten decisions.

1. **Resume is built** (`SATPManager.resume`), with what it needs from the
   forward flow: a step that a crash cut short runs again, a ledger action
   is checked before it runs a second time, and the client sends again on
   `Unavailable`. It touches this plan's deviation 4.
2. **Two server steps were wrong when run again**, and nothing before
   resume ran them twice: pre-SATP minted a new token id, and transfer
   complete set COMPLETED before its response step. Both fixed (Plan 002
   S1, S2).
3. **The rollback strategies read the action rows through the new
   `ledger-actions.ts`.** They decide as before; `rollback-strategies.test.ts`
   passes.
4. **Not run:** this plan's integration suites on the new code. Run them
   before the stack goes up; the forward ledger steps of both scenarios
   now pass through `checkEarlierRun`.
5. **Documentation pass, 2026-12-06** (Plan 002, "Documentation pass").
   It fixed one error that step 3 introduced: only the gateway that
   recovered has a `RECOVERED` session to resume, not both. Committed as
   `471e75359`.
6. **Squashed, 2026-12-07** (Plan 002, "Wrap-up"). The fifteen commits are
   one commit, `508f9718e` `feat(satp-hermes): add Temporal-based crash
   recovery`, on `e9affbc8f`, without the three tracked `plan/` files.
   The old history is on the local branch
   `backup/crash-recovery-pre-squash-20261207`. Not pushed: the sandbox
   could not resolve github.com.

### Not verified

- Retries after a worker or server restart, and determinism under replay.
  The workflows now ran on two real Temporal servers, with real workers and
  real timers, and passed. No test restarts a worker in the middle of a
  workflow, and there are no replay tests. `TERMINATE_EXISTING` on the
  responder workflow and the `PeerRolledBack` failure type were not
  exercised on a real server: no scenario sends RECOVER twice or recovers a
  session the counterparty rolled back.
- A killed process. The lost gateway of the gateway suite is shut down
  inside the test process.
- Postgres as the gateway's own log. All repository tests use SQLite; only
  Temporal's own store was Postgres.
- A crash of the destination gateway, and any crash point other than the
  one after the lock, on a ledger.

## Out of scope

- Session resumption after recovery (built since, unit suites only; see
  the seventh round), the full draft log format, storage
  modes, primary-backup, JWS on the crash channel, and PR packaging. These
  are Plan 002.
- The control-message work (`ProtocolMessageService`,
  `strictControlMessageAuth`) that shares this branch.
- Pre-existing upstream type or audit failures unrelated to crash recovery.

## Decisions

Ruled by Rafael on 2026-12-04.

1. **Recovery engine: Temporal only.** Every RPC send and every ledger action
   of recovery and rollback runs inside a Temporal workflow or activity.
   Upstream's direct-RPC path in `CrashManager` is deleted (phase 1 step 5).
2. **Restore source: port from `9f2c4782b`.** The staged re-implementation of
   `crash-manager.ts` and `server-service.ts` is replaced; the staged proto,
   handler, client service and activities are kept.
3. **ROLLBACK-ACK is a separate message.** Design under phase 3.
4. **Rebase onto `upstream/main` before implementation.** Phase 0.

## Assumptions to confirm

These follow from the decisions but were not ruled on. Say so if any is
wrong.

1. **Crash detection stays an in-process timer.** "Temporal only" is read as
   covering the recovery and rollback engine. The detection tick only reads
   the local log and starts workflows, as in `9f2c4782b`, and keeps using
   `node-schedule`, which upstream already depends on. The alternative is
   the parked heartbeat workflow run as a Temporal Schedule; it stays
   unregistered until F20 is fixed.
2. **Temporal unreachable at startup is fatal** when crash recovery is
   enabled (F27).
3. **Both gateways of a transfer run Temporal.** A gateway with crash
   recovery disabled cannot take part in a coordinated rollback; its peer
   ends in `ERROR` with the asset state it reached locally.
