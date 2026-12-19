# Plan 002: Crash recovery — completeness and PR readiness

- **Date:** 2026-12-04
- **Agent:** feature-implementer
- **Status:** In progress
- **Notes:** Depends on
  [Plan 001](./001-2026-12-04-feature-implementer-crash-recovery-fix-improve.md),
  whose implementation is committed on `crash-recovery`. Rafael ruled 56
  decisions in four question rounds on 2026-12-04 (see "Grilling log").
  They change the scope: the SATP forward flow moves onto Temporal
  workflows, Temporal becomes required for every gateway, and a recovered
  transfer continues when the application calls `/crash/resume`. Rafael
  agreed with "Design as ruled" on 2026-12-04 and then ruled two changes:
  no upstream issue, and one pull request, from this worktree. Part D's
  twenty items stay as the order of work; their packaging as a stack, and
  steps 2 and 7 of "Plan", no longer apply. Two items are built, at his
  request, on 2026-12-04: the protobuf lint fix of C1 (commit `920fb1aef`)
  and A6, request replay (commit `2341fca6e`), both verified by unit suites
  only. Nothing else is started. The rest is to be done by another agent;
  what that agent needs is in "Handoff". See also "Considerations from
  closing Plan 001".
- **Executive summary:** Plan 001 made recovery and rollback safe. This plan
  puts the SATP transfer itself and crash recovery on Temporal workflows,
  lets either gateway's application resume a recovered transfer, exposes
  that through API1, and ships with Plan 001 as one pull request from this
  worktree.

Status is one of: `Proposed | Ready | In progress | Implemented | Cancelled`.

## Context

Same inputs and evidence labels as Plan 001. Section numbers refer to
[draft-belchior-satp-gateway-recovery-06](https://www.ietf.org/archive/id/draft-belchior-satp-gateway-recovery-06.txt)
("the draft") and
[draft-ietf-satp-core-16](https://www.ietf.org/archive/id/draft-ietf-satp-core-16.txt)
("core-16"). Paths are relative to
`packages/cactus-plugin-satp-hermes/src/main/typescript/` unless they start
with `packages/`, `src/test/`, `docs/` or `.github/`.

Branch facts that drive the packaging part (all Executed, against the local
ref `upstream/main` = `e9affbc8f`; fetch is blocked in this sandbox):

- 3 commits ahead of `upstream/main`, 6 behind; none of the 6 touch
  `packages/cactus-plugin-satp-hermes`.
- Committed diff against the merge base: 92 files, +14,558 / −371. With the
  staged work: 91 files, +18,099 / −376.
- Of those added lines, 5,230 are `plan/`, 2,440 are `docs/knowledge/`,
  1,010 are generated proto code and 793 are `yarn.lock`. About 8,600 are
  hand-written source, tests and docs.
- `plan/` is committed on the branch (three files) and two more are staged,
  including a 134 KB patch.
- The CI job `run-satp-tests-integration-crash-recovery` has
  `continue-on-error: true`.
- Upstream changed the contribution rules in two of the six commits
  (`a172a0c62`, `608c05a31`): one commit per pull request is preferred, and
  a bot labels a pull request without a `Triage_Ready` issue link and closes
  it after seven days. Draft pull requests are skipped; organisation owners
  and members are exempt from the bot, not from the rule.
- Upstream refuses `enableCrashRecovery: true` at startup ("not yet
  supported"), still carries a direct-RPC recovery path with three suites,
  and already depends on `node-schedule` (Plan 001, state of the branch,
  item 6).

## Part A — What is missing for a complete implementation

Where a resolution in parts A to C differs from "Design as ruled", the
design section wins: parts A to C were written before the question rounds.

### Protocol behaviour

| ID | Draft / core | Gap | Proposal |
|----|--------------|-----|----------|
| G1 | Draft §5.1 last step; §5.4.1 step 12; §5.4.2 step 18 | **A recovered session never continues.** The state is set to `RECOVERED`, which `protocol-message-handler.ts` treats as terminal, and nothing else happens, so a locked asset stays locked. (Read) | `SATPManager.transfer(session, stage)` in `services/gateway/satp-manager.ts` already resumes from a given message but no caller passes a stage. After RECOVER-SUCCESS: derive the next message from the reconciled log, return the session to `ONGOING`, call `transfer(session, next)` on the client role, and re-arm the wait on the server role. Receivers must treat a repeated last message as a duplicate (match on message hash), because core-16 §5.4.1 notes requests are not idempotent. **Ruled 2026-12-04: resumption is not automatic. The session stays `RECOVERED` until the application calls API1 `/resume`; see "G1 design: resumption through `/resume`".** |
| G2 | Core-16 §11.5, §11.2, Figure 2; draft §5.2 | **No single rule for "recover, roll back, or roll forward".** The decision is spread over `checkCrash`, the strategy factory and workflow timeouts. | One pure function from (role, last recorded step, deadline passed, ledger state) to an action, documented as a table over steps 1.1–3.9 and tested exhaustively. Plan 001 phase 4 builds the rollback half; this adds recover and roll-forward. |
| G3 | Draft §5.4.3 steps 5–8 and 18–20 | **Rollback discovered through the log is not handled.** In the draft, G2 times out, rolls back, and logs it; G1 recovers, learns of it from RECOVER-UPDATE, rolls back locally and sends ROLLBACK-ACK. Today a recovered gateway does not inspect the diff for rollback entries. | Write `exec-rollback`, `done-rollback`, `ack-rollback` entries; on applying a diff that contains them, run the local rollback and send ROLLBACK-ACK instead of resuming. |
| G4 | Draft §5.3.3 | **Failed reconciliation has no path.** RECOVER-UPDATE-ACK with `success = false` is only logged. The draft mentions RECOVER-DISPUTE without defining it. | Mark the session `ERROR`, stop automatic action, emit a metric and an operator-visible status. Do not invent a dispute message. |
| G5 | Draft §5.2.2; core-16 §9.1 | **Recovery deadline is not the transfer's deadline.** | Covered by Plan 001 F16–F17; listed here because G2 depends on it. |

### Log model

| ID | Draft / core | Gap | Proposal |
|----|--------------|-----|----------|
| G6 | Draft §4 | **Log entries carry 7 of the draft's fields.** `LocalLog` has session id, type, key, operation, timestamp, data, sequence number. Missing: context id, version, phase, both gateways' public keys and system ids, payload hash, entry signature, `last_entry_hash`, logging and access-control profiles. The proto `LogEntry` defines them, but nothing in the staged tree produces one. | Add the columns in a new migration with `up()` and `down()`; populate them in `database/gateway-persistence.ts`; chain entries by `last_entry_hash`; verify the chain when applying a diff (this is the per-entry integrity check Plan 001 F12 needs). |
| G7 | Draft §3, §3.4 | **Log Storage API is partial.** `writeLogEntry`, `getLogEntry`, `getLastEntry`, a sequence-based diff and `updateLog` exist as repository methods and Temporal activities. `getLogLength` and `getLog` do not. Nothing is exposed over HTTP. | Add the two primitives to `ILocalLogRepository`. Treat the HTTP endpoints of §3.4 as optional; if wanted, add them to the API1 admin surface with the `{ success, response_data }` body. |
| G8 | Draft §3.3; core-16 §11.4 `err_1.1.35`, `err_1.1.36` | **Storage mode is not negotiated.** `api1/transaction/transact-handler-service.ts` sends `MOCK_LOGGING_PROFILE` and `MOCK_ACCESS_CONTROL_PROFILE`. The `LogStorageMode` enum is unused. The remote log stores a hash and signature per entry, which is the draft's notarising variant. Draft §5.1 step 2 (read the diff from a shared log when one exists) is not implemented. | Declare the one supported mode (private log, optional remote hash notarisation), send it instead of the mock value, and reject others with `err_1.1.35`. Leave shared-log recovery for later. |

### Primary-backup mode

| ID | Draft | Gap | Proposal |
|----|-------|-----|----------|
| G9 | §5.1 mode 2, §5.3.1, §6.1 | **Stub only.** `backup-gateway-workflow.ts` validates a certificate chain and is never started. `RecoverRequest.is_backup` and `new_identity_public_key` are ignored. The §6.1 checks (same parent certificate; backup certificate hash listed in the crashed gateway's certificate extension) are absent. | Do not ship in the first pull request. Reject `is_backup = true` explicitly (Plan 001 F11), move the workflow and activity out of the worker registration, and track it as its own issue. |

### Alignment with core-16

| ID | Core-16 | Gap | Proposal |
|----|---------|-----|----------|
| G10 | §5.2 | **Crash channel is not JWS-signed.** Stage 1–3 transports use the JWS signing interceptor; the crash transport does not (`TODO(crash-recovery)` in `services/gateway/gateway-orchestrator.ts`). | Attach the signing and verification interceptors to the crash channel. Keep the draft's per-message "Sender Signature" field, or state in the docs that the JWS envelope fulfils it. |
| G11 | §10.6, §11.3 | **Recovery failures are not reported in core's error format.** | When recovery or rollback fails terminally, send `error-msg` as RFC 9457 problem details (`err_0.1.3` for a bad signature, `err_0.1.1` for an unexpected message) through the existing `ProtocolMessageService`. |
| G12 | §5.4.2; draft §7 | **Corrected.** The first version said transport-security code "does not exist". It exists upstream and the branch deletes it (Plan 001 F26). | Restoring upstream's orchestrator closes this. Upstream's behaviour then applies to the crash channel too: with TLS enabled, a counterparty on `http://` is skipped with a warning. Nothing further in this work. |
| G13 | §5.3.2 | **Message-type URNs differ in namespace.** The draft uses `urn:ietf:SATP-2pc:msgtype:*`; core uses `urn:ietf:params:satp:core:msgtype:*`. The code also uses `recover-success-msg`, which the draft does not define. | Keep the draft's namespace, move the strings into one constants file, and document the deviation. |

### Operations

| ID | Gap | Proposal |
|----|-----|----------|
| G14 | Metrics exist for attempts, rollback count and rollback duration only. | Add outcome counters (recovered, rolled back, failed, held past the point of no return) and a gauge of sessions in `RECOVERING`. |
| G15 | API1 status does not surface recovery states. `api1/admin/get-status-handler-service.ts` maps ONGOING, COMPLETED, ERROR and REJECTED; RECOVERING and RECOVERED fall through to `Invalid`. | Map them deliberately; add the states to the OpenAPI source `src/main/yml/bol/oapi-api1.yml` and run `codegen:openapi`. |
| G16 | The dockerised gateway has never been tested together with a real Temporal server (worklog round 7; issue draft 3). | One docker-local test using `docker-compose-satp.yml`. |

## Part B — Tests still needed

| ID | Test | Level |
|----|------|-------|
| T1 | Crash-point matrix: for each step of core-16 Figure 2 and each role, crash, restart, and assert both ledgers end either fully committed or fully rolled back, never mixed. | Unit with a balance-tracking fake bridge; three or four points at integration level (Besu–Besu). |
| T2 | Destination-gateway crash, end to end. | Integration |
| T3 | Duplicate and reordered messages: second ROLLBACK, second RECOVER-UPDATE, RECOVER-SUCCESS before RECOVER-UPDATE-ACK. | Unit |
| T4 | Resumption (G1): crash after lock, recover, transfer completes; the lock is not repeated. | Integration |
| T5 | Restart with several in-flight sessions in different stages. | Unit |
| T6 | Local-log queries on PostgreSQL (issue draft 2; also covers Plan 001 F24). | Integration |
| T7 | Wire-level signature round trip for all six messages (Plan 001 phase 2). | Unit |
| T8 | Upstream's suites for the direct-RPC path (`unit/crash-management/crash-manager-v13.test.ts`, `recovery-services-v13.test.ts`, `unit/recovery/two-gateway-convergence-v13.test.ts`) and `two-gateway-connect-harness.ts`: keep the harness, re-point the convergence scenarios at the Temporal path, drop only cases that assert the deleted methods, and list every dropped case in the pull request (Plan 001 phase 1 step 6). | Unit |
| T9 | The six-step ROLLBACK / ROLLBACK-ACK exchange: repeated ROLLBACK, lost ack, both gateways initiating (Plan 001 phase 3). | Unit, two gateways |

## Part C — PR readiness

Findings use the repository code-review checklist numbering in the "Check"
column.

| ID | Severity | Check | Issue | Action |
|----|----------|-------|-------|--------|
| P1 | Blocking | 1 PR scope | 91 files and +18,099 lines in one change (with the staged work). PULL.md §1 lists this as a hard blocker. The branch also bundles a second concern: control messages (`ProtocolMessageService`, `strictControlMessageAuth`), which implement core §8.5, §10.6, §10.7 rather than crash recovery. | Split as in part D. |
| P2 | Blocking | 1 PR scope | Internal records are on the branch: `plan/` (five files, one of 134 KB) and `packages/cactus-plugin-satp-hermes/docs/knowledge/` (three files, 2,440 lines). The documentation instructions forbid planning files in the repo. | Remove `plan/` from the branch history, including these two plan files, which are untracked and must stay so. Review `docs/knowledge/` and move it to the MkDocs site (B7), publishing only what is accurate. |
| P3 | Blocking | 9 Traceability | PULL.md §9 requires a linked issue carrying `Triage_Ready`, and upstream now enforces it with a bot (label, then closure after seven days). The commits reference #4725, which is the v13 change, not a crash-recovery issue. | Open one tracking issue for the stack and one for the control-message track (both need your approval), get them triaged before the first pull request leaves draft. Each pull request says `Addresses #N`; the last one says `Closes #N`. |
| P4 | Blocking | 9 CI | Local gates were not run in this review. The crash-recovery CI job cannot fail the build. | Run `yarn tsc`, `yarn lint`, `lint:protobuf`, `lint:oapi`, `test:unit`, `test:integration:crash-recovery`. Remove `continue-on-error` once green; that edits `.github/workflows/`, which needs explicit approval. |
| P5 | Required | 2 Commits | Subject typo "fededback"; three commits that do not map to logical units; GPG signatures were dropped by the rebase; the body of `401e186d6` describes tests it does not contain. Upstream now prefers one commit per pull request, with the pull-request title equal to the commit subject. | One commit per pull request in part D. Signing, sign-off and the `Assisted-by` trailer are for the human submitter. |
| P6 | Required | 4 Generated code | The staged change edits files under `generated/`. Checked on 2026-12-04: `buf generate` into a scratch directory reproduces them exactly. The pre-commit hook `10-forbidden-paths.sh` nevertheless rejects any staged file under `generated/`, so every proto change in this repo needs `SKIP_FORBIDDEN_PATHS=1` at commit time. | Regenerate with `yarn workspace @hyperledger/cactus-plugin-satp-hermes run codegen:proto` after every proto change and confirm no diff. State the hook bypass in the pull request. |
| P7 | Required | 5 Dependencies | **Corrected:** `node-schedule` is upstream's, not added here. The branch adds four `@temporalio/*` runtime packages (1.23.0) to the plugin and `@temporalio/testing` to `dependencies` of `cactus-test-tooling`. The Temporal worker ships a native addon, which affects the ncc bundle and the image. `yarn.lock` has an unexplained uncommitted change (371 lines). | Confirm the bundle and image on amd64 and arm64; run `yarn audit`; resolve the lockfile. |
| P8 | Required | — Behaviour change | **Corrected:** this is not a breaking change. Upstream throws at startup when `enableCrashRecovery` is `true`, so no working deployment has it on. The change is from "unsupported" to "supported, requires Temporal". | Plain `feat`. Keep upstream's startup error until the stack is functionally complete (part D, B4), then replace it with the Temporal requirement and document it. |
| P9 | Required | 6 Testing | Compile errors in three test files; five suites missing; e2e header out of date (Plan 001 F1, F21). | Plan 001 phase 1, then Part B. |
| P10 | Required | 4 Public API | `public-api.ts` exports `CrashManager` but not `ICrashRecoveryManagerOptions`. | Export the options type with JSDoc at the density of the surrounding file. |
| P11 | Required | Docs | `docs/docs/satp-hermes/crash-recovery.md` and `docs/temporal/*` describe the Temporal flow as working; references cite draft -04 and core-12/-13. | Re-verify every statement after Plan 001; update versions; add the G2 decision table and the G13 deviation. |
| P12 | Nit | 8 AI slop | Long narrative comments that record review history ("adversarial-review risk #3", "finding R2-C3/F8") rather than explain the code. | Keep the reason, drop the history. |
| P13 | Required | 1 | Branch is 6 commits behind the local `upstream/main`. | Rebase before implementation (Plan 001 phase 0) and again before the first pull request opens. |
| P14 | Blocking | 1 PR scope | The branch deletes upstream code it has no reason to touch (Plan 001 F26). A reviewer will see security code removed in a crash-recovery pull request. | Build every pull request from upstream's version of each file. Before opening each one, read `git diff upstream/main --stat` and account for every deleted line. |
| P15 | Required | Docs | `.github/instructions/satp-hermes.instructions.md` still names `RecoverV1Message`, `RollbackV1Message` and core-02. | Update in the documentation pull request (B6). |

## Design as ruled

Consolidated from the question rounds; the number of the ruling is in
brackets. "On the branch" means implemented under Plan 001 and verified by
unit suites only.

### Temporal

- Temporal is required for every gateway; there is one forward path [Q19].
  `temporalAddress` has no default and the default namespace is `satp`
  [Q56]. Oracle tasks stay off Temporal [Q56].
- Each gateway runs two workflows per session: **SATP main** and **SATP
  crash recovery** [round 1, Q20].
- SATP main has one child workflow per stage and one activity per step.
  A step is an entry of `SATP_PROTOCOL_MAP` (36), plus the two stage-0
  wraps and the eight sends, each named by its tag [Q48]. The workflow
  replaces the switch in `SATPManager.transfer` [Q17].
- The client's workflow drives. A server step runs inside the session's
  server-side workflow, reached from the request handler through Workflow
  Update [Q31].
- What a failed step does [Q49]: a send is retried until the
  counterparty-silence timeout; a ledger step is never retried blind, the
  ledger is read and the step is confirmed or failed; a check or build is
  not retried and the session rolls back at once, with no RECOVER.
- Adapter hooks, including approvals, stay inside the step's activity. An
  approval pending at a crash is asked again after the resume [Q50].
- A silent counterparty is detected by a durable timer in the main
  workflow, `crashRecoveryTimeoutMs`, 60 s by default; the in-process timer
  is removed [Q33].
- The gateway's own crash: on startup it signals each of its open main
  workflows "restarted". A step activity is never retried automatically
  once started [Q32]. `CrashManager` keeps three jobs: start the worker,
  rebuild sessions from the local log, send that signal [Q33].
- The local log stays the draft's log and the source of RECOVER-UPDATE
  [Q34].
- `enableCrashRecovery` is kept. When false, the main workflow still runs
  and a crash or timeout fails the session, as upstream does today. Its
  default stays false until the last pull request of the stack [Q51].

### Crash recovery

- One parent workflow per session decides: recovery, up to
  `crashRecoveryMaxRetries` (3), then rollback [Q21]. Recovery and rollback
  are its children; each message and each ledger compensation is an
  activity [Q20]. The six messages, their signatures, hash binding and
  receipts are on the branch.
- A RECOVER for a session the counterparty rolled back, or that needs
  attention, is refused, and the sender rolls back [round after Plan 001].
- After RECOVER-SUCCESS the session waits for a resume from either
  gateway's application [Q22], for `crashRecoveryResumeWindowMs`, 300000 by
  default [Q6, Q25]. With `crashRecoveryAutoResume` (default false) the
  crashed gateway resumes by itself [Q39]. When the window expires both
  gateways roll back.
- Resume is announced with a new signed message, `RESUME`, and a receipt.
  It carries the session id, context id, message type, the hash of
  RECOVER-SUCCESS and a signature. It is sent by whichever gateway got the
  API call and refused by a gateway that started rolling back [Q38, Q52].
- The transfer then continues by resend and replay: the client persists
  each request before sending and resends the identical one; a server that
  already answered that hash returns its stored response [Q2]. This covers
  a crash of either gateway [Q3]. `/transact` stays open, blocking for its
  session, until the timeouts [Q23].
- A ledger action with no logged outcome is settled by reading the ledger.
  If it took effect its claim is rebuilt: the proof is fetched again and
  the receipt is found through the wrapper's event, or left empty on a leaf
  that cannot search events [Q4, Q24]. This holds for every ledger step on
  both gateways [Q56]. Built in step 3 with a JSON recovery receipt
  instead, accepted 2026-12-06 ("Step 3 — resume", decision 6).

### Rollback

- Per-stage strategies behind `RollbackStrategyFactory`, with ledger checks
  and at-most-once compensations. On the branch.
- The wrap is undone at the end of every rollback, when this session
  wrapped the asset, the bridge holds nothing under its id and no other
  open session uses it [Q8]. On the branch.
- After the source burned: the source re-issues the asset (mint, then
  unlock to the owner) only when it holds the destination's signed ROLLBACK
  or ROLLBACK-ACK saying the mint was burned. On its own timeout alone it
  changes nothing, keeps trying to reach the destination and notifies the
  operator [Q7].
- Nothing waits for an operator [Q29]. Four cases have no safe automatic
  action and end the session as "needs attention", with a notification and
  no open workflow [Q47]: an outcome neither log nor ledger can settle,
  which includes several open sessions on one asset id [Q9]; a ledger still
  unreadable after the retries [Q10]; a log that does not fit the stage
  [Q11]; a compensation that failed. `/crash/rollback` starts a fresh
  attempt [Q41].

### API1

| Path | Call | Behaviour |
|------|------|-----------|
| `/crash/resume` | POST `{ sessionID }` | Continues a recovered session. Blocks until the transfer completes or fails and answers like `/transact` [Q5, Q41]. |
| `/crash/rollback` | POST `{ sessionID }` | Rolls back a recovered session now, or runs the rollback again for one that needs attention, including a compensation that failed [Q41]. |
| `/crash/sessions` | GET | Per session: id, role, stage, counterparty, reason, resume deadline, links to its workflows [Q42]. |

- Errors: 404 for an unknown session, 409 with the reason when the session
  cannot be resumed or rolled back [Q41].
- State uses the existing vocabulary, in `/status` too, with no enum
  change [Q42]:

  | Session | status | substatus |
  |---------|--------|-----------|
  | recovering | PENDING | RECOVERING |
  | recovered, awaiting resume | PENDING | RECOVERED |
  | rolling back | PENDING | REFUND_IN_PROGRESS |
  | rolled back | FAILED | REFUNDED |
  | needs attention | FAILED | NOT_PROCESSABLE_REFUND_NEEDED |

- Same optional JWT as the rest of API1 [Q43].
- Not in this stack: `/adapter/continue` replacing
  `/webhook/inbound/decide` [Q26, Q40]; `/cancel`; `/crash/release` [Q56].
- The generated client has to be regenerated on a machine with Java.

### Observability and notification

- Temporal receives a record per step (message type, hashes, sequence
  number, ledger transaction reference, flags, duration, error), search
  attributes (session, context, role, stage, state, counterparty, asset,
  reason) registered by the gateway at startup, a status query, and the
  full protocol messages with proofs by hash. Log lines stay in the logger,
  linked by trace id [Q35].
- Payloads are plaintext; Temporal must be access-controlled [Q36].
- The Temporal UI comes with the compose file. A `temporalUiUrl` config
  field makes `/status` and `/crash/sessions` return direct links [Q37].
- The operator is notified three ways [Q30]: the search attribute; the
  metric and log; and adapter outbound webhooks bound to a new stage key
  `crash` with the steps `recovering`, `recovered`, `resumed`,
  `rollingBack`, `rolledBack` and `needsAttention` [Q53].

### Tests

- Integration suites start one embedded Temporal test server per Jest run;
  unit suites keep the in-process stand-in [Q45].
- Test gateways use timings of about one second [ruled after Plan 001].

## Part D — First pull-request stack

Rewritten on 2026-12-04 from the question rounds. It replaces the stack of
eleven pull requests this plan proposed before.

Superseded as packaging by Rafael's later ruling: one pull request, from
this worktree, and no upstream issue. Read the items below as the order of
commits inside that pull request.

### What the first stack delivers

> Two SATP Hermes gateways, each with a private log and a Temporal service,
> run a transfer as a workflow that an operator can follow step by step.
> Either gateway process can be lost at any step of core-16 Figure 2. The
> gateways then recover with the message flow of draft -06 §5 (self-healing
> mode), and the transfer either completes after `/crash/resume` or is
> fully rolled back, with no asset duplicated or lost.

### Definition of done for the stack

1. A Besu–Besu transfer in CI runs through the main workflow, and its
   history shows every step of the protocol map, the wraps and the sends as
   activities.
2. On Besu–Besu in CI, as a job that can fail the build: a crash of the
   source gateway and of the destination gateway, each followed by recovery,
   `/crash/resume` and a completed transfer; a resume window that expires
   and ends with both sides rolled back; a rollback with a real unlock
   asserted by balance.
3. On two fake ledgers: a crash after every step of Figure 2, in both
   roles, conserves total supply.
4. Repeated, reordered and lost messages change nothing, on the six
   recovery messages and on `RESUME`.
5. A restart with several sessions in different stages resolves each one.
6. Each pull request passes `yarn tsc`, `yarn lint`, `lint:protobuf`,
   `lint:oapi` and `test:unit` on its own.
7. The compose file brings up the gateway, Temporal and its UI, and
   `/status` returns a link that opens the session's workflow. One manual
   run, recorded in the pull request.
8. `git diff upstream/main --stat` at the top of the stack deletes no
   upstream code except what the pull requests name: the direct-RPC
   recovery path and the switch in `SATPManager.transfer`.
9. The operator guide describes observed behaviour and carries the
   limitations below and the deviations from the draft.

### Limitations the first stack ships with

1. Log entries received in RECOVER-UPDATE are authenticated as a batch, not
   one by one. Per-entry integrity arrives with FU1.
2. Every gateway needs Temporal.
3. After the source burned, nothing is undone until the destination
   confirms in writing that it burned its mint.
4. An approval pending in an adapter at a crash is asked again.
5. With several open sessions on one asset id, an unlogged ledger outcome
   cannot be attributed and the session needs attention.
6. A ledger transaction that is submitted and not yet included when the
   ledger is read is not seen.
7. Temporal histories are plaintext.
8. No backup gateway can take over a session.

### The stack

How it is built: the work is done on `crash-recovery` until the definition
of done holds. The stack is then cut onto fresh branches from
`upstream/main`, one commit per pull request, taking upstream's version of
every file and applying only that pull request's change. `plan/` is never
copied over.

C1 goes first, under its own issue. Group A has no internal dependencies.
Groups M and R are stacked, M before R.

| ID | Title (commit subject) | Contains | State today | Needs |
|----|------------------------|----------|-------------|-------|
| C1 | `feat(satp-hermes): handle reject, error and abort messages` | Control-message service, handler, senders, `strictControlMessageAuth`. Must first fix the 6 `buf lint` findings in `protocol_messages.proto`. | On the branch; lint findings closed (`920fb1aef`). FU8 done 2026-12-05 (working tree): wrapper requests with `sender_signature`, no lint exception left; a destination gateway's control messages now reach the source. Open: four `no-explicit-any` warnings in its files, and the default of `strictControlMessageAuth` (open question 11) | — |
| A1 | `feat(satp-hermes): add draft-06 crash recovery messages to proto` | Additive proto for the six messages and `RESUME`, regenerated code. | On the branch, without `RESUME` | — |
| A2 | `feat(satp-hermes): add local log queries for crash recovery` | `upsert`, deterministic latest row, timestamp normalisation, snapshot filter. | On the branch | — |
| A3 | `fix(satp-hermes): keep role and network ids consistent in sessions` | Forward-path fixes recovery depends on, terminal snapshot on completion. | On the branch | — |
| A4 | `test(test-tooling): add Temporal test server` | `TemporalTestServer` and its dependency. | On the branch; ran on 2026-12-05. It exposes no address, which a gateway under test needs; the Hermes suites read it from the client (`temporal-for-tests.ts`) | — |
| A5 | `feat(satp-hermes)!: read bridge state from the ledger` | `verifyLockAsset`, `verifyAssetExistence`, `getAsset` and `getAssets` on the leaf abstractions; lookup of a ledger receipt by wrapper event. Breaking for external subclasses; announced in the commit footer [Q12]. | Checks on the branch; event lookup new | — |
| A6 | `feat(satp-hermes): replay answered requests and persist requests before sending` | A server answers a repeated request with its stored response, on all eight server RPCs; every step stores the message it built before its `done` row; snapshots are read back exactly. Core-16 has no rule for a repeated request (§5.4.1 only says messages are not idempotent); the rule is this implementation's [Q2]. | Done (`2341fca6e`), unit suites only. Not in it: the client's resend, and completing a step the server crashed in | — |
| M1 | `feat(satp-hermes)!: require Temporal and run a worker in every gateway` | Worker, required `temporalAddress`, namespace `satp`, `temporalUiUrl`, search-attribute registration, compose file, deployment guide. Breaking. | Worker and compose on the branch. Done 2026-12-05: namespace `satp` as default and as the config field `temporalNamespace`, registered by the compose server; the CLI passes `temporalAddress` on. Not done: Temporal mandatory, `temporalUiUrl`, search attributes, the startup wait as configuration | A4, upstream issue |
| M2 | `refactor(satp-hermes): make each protocol-map step callable on its own` | Stage handlers split along the protocol map; no behaviour change. | New | — |
| M3 | `feat(satp-hermes): drive the transfer from a Temporal workflow` | Client main workflow, stage child workflows, step activities, step records, status query; `/transact` starts and awaits it; the switch in `SATPManager.transfer` is removed. | New | M1, M2, A6 |
| M4 | `feat(satp-hermes): run server steps inside a workflow` | Server-side workflow through Workflow Update; durable timer for a silent counterparty on both sides. | New | M3 |
| R1 | `feat(satp-hermes): implement crash recovery message services` | Client and server services, handler, signing, hash binding, intake validation, typed errors. Deletes upstream's direct-RPC path in `CrashManager`. | On the branch | A1, A2, A3 |
| R2 | `feat(satp-hermes): make rollback state-aware and idempotent` | Per-stage strategies, ledger checks, rollback log, unwrap, re-issue on the destination's signed rollback [Q7]. | On the branch, without the re-issue | A2, A3, A5 |
| R3 | `feat(satp-hermes): recover and roll back in a crash recovery workflow` | Parent workflow, recovery and rollback children, "restarted" signal, needs-attention outcome, JWS on the crash channel, timing config. `CrashManager` reduced to three jobs. | Children on the branch; parent and signal new | M4, R1, R2 |
| R4 | `feat(satp-hermes): resume a recovered transfer` | `RESUME`, resume window, `crashRecoveryAutoResume`, claim rebuilt from the ledger. | New | R3, A6 |
| R5 | `feat(satp-hermes): add crash recovery endpoints to API1` | `/crash/resume`, `/crash/rollback`, `/crash/sessions`, status mapping, workflow links; OpenAPI and regenerated client. | New | R4 |
| R6 | `feat(satp-hermes): notify adapters of crash recovery events` | Stage key `crash` and its six steps as outbound webhooks. | New | R3 |
| R7 | `test(satp-hermes): add crash recovery end-to-end suite` | Besu–Besu suite, Jest config, CI job without `continue-on-error`. Decides the default of `enableCrashRecovery`. | Two suites on the branch, both passing on two Temporal servers (2026-12-05): the first on hand-written logs, the second on two complete gateways, Besu to Ethereum, with one crash point. To be extended for resume and the main workflow. The CI job still has `continue-on-error` | R5 |
| D1 | `docs(satp-hermes): document crash recovery operations` | Operator guide at `docs/docs/satp-hermes/crash-recovery.md`, limitations, deviations, README and instruction files, versions to draft -06 and core-16. | Partly on the branch | R7 |
| D2 | `docs(satp-hermes): add crash recovery reference pages` | The three `docs/knowledge/` files, revised, in `docs/docs/satp-hermes/`. | To revise | D1 |

Notes on the stack:

- **Twenty pull requests is a lot of review.** PULL.md allows fewer pull
  requests with several commits each when a pull request spans distinct
  units of work. The upstream issue asks the maintainers which they prefer.
- **M3 and R3 are the large ones.** M3 can be split per stage if reviewers
  ask.
- **Recovery stays off until R7.** `enableCrashRecovery` defaults to false
  through the stack, so every pull request leaves `main` working.
- **R1 and M3 delete upstream code.** Each says so in its first paragraph
  and lists every dropped test case.

### Follow-up issues to open with the tracking issue

| ID | Subject | Source |
|----|---------|--------|
| FU1 | Draft §4 log format, hash chain, per-entry integrity | G6 |
| FU2 | Complete the Log Storage API | G7 |
| FU3 | Negotiate log storage mode; replace mock profiles | G8 |
| FU4 | Primary-backup mode | G9 |
| FU5 | Dockerised gateway against Temporal, end to end, in CI | G16 |
| FU6 | Verify local-log queries on PostgreSQL | T6 |
| FU7 | Closed by Q33: detection is a timer in the main workflow | — |
| FU8 | `senderSignature` on control messages; embedder migration window | Belongs with C1 |
| FU9 | Errata for recovery draft -06, now including ROLLBACK-ACK and `RESUME` | Appendix; goes to the IETF repository |
| FU10 | `/adapter/continue` replaces `/webhook/inbound/decide`; delete the unimplemented `/continue` and `/pause` | Q40 |
| FU11 | Durable adapter approvals: the workflow waits on a signal | Q50 |
| FU12 | Encrypt Temporal payloads with a codec | Q36 |

### Risks

1. **Mandatory Temporal upstream.** It breaks every existing deployment and
   every gateway test job. If the maintainers decline, groups M and R
   change shape. The upstream issue goes first [Q44].
2. **Nothing here has run against Temporal or a ledger.** The recovery and
   rollback workflows ran on an in-process stand-in only, the Besu suite
   has never run, and the agent session has no Docker, network or listening
   sockets. Group M is not started until that changes [Q55].
3. **Workflow Update.** The installed SDK exposes it; which Temporal server
   version it needs was not checked.
4. **Size.** Groups M and R4 to R6 are unwritten.
5. **Stale upstream ref.** `upstream/main` is at `e9affbc8f`.

## Considerations from closing Plan 001

Recorded 2026-12-04. Facts were read in the code unless marked otherwise;
none was observed on a running system.

1. **Size against one pull request.** Putting the forward flow on Temporal
   rewrites `SATPManager.transfer` and the four stage handlers: 36 steps
   in `SATP_PROTOCOL_MAP`, plus the two stage-0 wraps and eight sends,
   each becoming an activity. The branch already differs from upstream by
   three commits and five fixups. One pull request holding both plans will
   be large; the order of commits in part D is what keeps it readable.
2. **What happens today after a recovery.** A RECOVERED session does not
   continue. Its counterparty times out and sends ROLLBACK, which the
   recovered gateway honours. Until resume exists, every crash ends in a
   rollback or a hold.
3. **Replay needs four things the forward flow lacks.** (a) No server
   handler recognises a request it has already answered. (b) The stored
   request hash is `SHA256(safeStableStringify(request))` over the message
   object, type name included, so a re-built request must be byte-equal to
   match. (c) A handler puts the outgoing message into the session only
   after the last snapshot is written, so a rebuilt session has the hashes
   and not the messages to re-send. (d) A step that crashed between `exec`
   and `done` of a ledger action must be settled against the ledger first;
   the rollback strategies already do this and the code can be shared.
   Done on 2026-12-04, except (d): see consideration 16. The round trip
   was checked: a session with every field set, the sixteen messages
   included, is rebuilt equal. The protos have no bytes, oneof, map or
   well-known-type fields; a test fails if one is added.
4. **Two rulings are not built.** Q7: the source re-issues a burned asset
   on the destination's signed ROLLBACK. Today the source refuses to roll
   back after its burn. Q10: an unreadable ledger is retried, then held.
   Today it is retried without limit, with a backoff of up to ten minutes.
5. **The wrap.** `wrap` reverts for an asset id that is already wrapped and
   the forward flow wraps without checking. A completed transfer leaves
   the wrap in place. A replayed stage 0, and a second transfer of the same
   asset id, would both hit this. Read in the contract, not run.
6. **Temporal settings to change.** The namespace default is
   `satp-recovery`; the ruling is `satp`. The startup wait is 5 tries, 2 s
   apart, likely too short for a cold start of the compose stack; it is an
   option of the crash manager now but not of the gateway configuration.
   The SDK (1.23.0) has Workflow Update; which server version it needs is
   unchecked, for the compose server (1.27.0) and for the time-skipping
   test server the Besu suite uses.
7. **C1.** Done for the lint: the three `*Ack` messages are
   `<Rpc>Response`, and the three request types, which are core's messages
   in `common/message.proto`, keep their names under a stated lint
   exception. Open: FU8. Those requests have no signature field, so over a
   real connection every control message arrives unsigned for the handler,
   which warns (default) or refuses (`strictControlMessageAuth`). A
   wrapper request type with a signature field would fix that and remove
   the lint exceptions. It is a decision for Rafael. Decided and built on
   2026-12-05: see "Session of 2026-12-05", FU8.
8. **API1.** `/crash/*` needs the OpenAPI generator, which needs Java; the
   agent session has none. `StatusResponse.substatus` already has every
   value the mapping needs. `/continue`, `/pause` and `/cancel` exist only
   in the spec.
9. **Tests.** The Besu suite's Temporal is the time-skipping test server,
   downloaded on first use. It is not the compose server and keeps nothing
   across its own restart. CI runs the suite in
   `run-satp-tests-integration-crash-recovery`, which may fail without
   failing the workflow (`continue-on-error`).
10. **Before the pull request.** The fixups were committed with
    `--no-verify`, unsigned, and carry a Copilot co-author trailer; they
    must be squashed and signed off by Rafael. `getAsset` and `getAssets`
    became abstract on the bridge leaves, which breaks external
    subclasses and needs a `BREAKING CHANGE` footer. The three knowledge
    files were rewritten for -06 on 2026-12-04, with their diagrams.
11. **Restart with a workflow open.** Sessions are now rebuilt before the
    worker polls. One case stays slow: a rollback whose ledger activity
    died with the process is only seen as failed after that activity's
    10-minute timeout, and the restarted gateway attaches to that run
    meanwhile. An activity heartbeat fixes it. This matters more once the
    forward flow is a workflow. Read in the code, not observed.
12. **Observability [Q20].** The worker restores a trace context from
    activity headers, and nothing writes them. No search attributes are
    set. The two state queries exist and nothing calls them.
13. **Workflow changes and open runs.** There are no replay tests. Once
    transfers are workflows, a change to a workflow's sequence of commands
    has to be checked against the histories of runs open during an upgrade.
14. **Versions.** The datatracker's latest core is -17; the code follows
    -16. Recovery -06 cites -14 and expires on 29 January 2027. The SDK has
    no musl build, so the gateway image must stay glibc-based.
15. **Errata for the draft [FU9].** The fifteen open points of -06 are now
    listed in `docs/knowledge/ietf-crash-recovery.md` with what the code
    does about each. Resume (point 9) is the one this plan has to settle.

16. **What A6 built, and its contract** (`replayAnsweredRequest`,
    `core/stage-handlers/handler-utils.ts`; table in
    `docs/knowledge/integration-architecture.md`, "Requests that arrive
    twice"). It runs at the entry of the eight server RPCs, in the router
    closures, before the handler. Whatever replaces those closures, for
    example a Workflow Update [M4], must still call it first.
    - Same request, answered, session `ONGOING` or `COMPLETED`: stored
      response, nothing runs.
    - Session `RECOVERING`, or request received and not answered:
      `Unavailable`, meaning send again later.
    - Different request for a received step, or answered and the session
      is `REJECTED`, `ERROR` or `RECOVERED`: `FailedPrecondition`.
17. **What resume still needs from the forward flow [R4].**
    - A sender. Nothing sends a request again. `SATPManager.transfer` has
      no retry, and on an RPC failure it sends an Error control message.
      A resend must treat `Unavailable` as "wait and send again".
      Corrected 2026-12-05: the Error message does not end the server's
      session; `handleErrorSession` logs it and answers, and changes
      nothing. Reject and Abort delete the session.
    - A step the server crashed in. Its request is "received and not
      answered", so it is refused for good today. Resume has to complete
      such a step: read the ledger for the step's action, as the rollback
      strategies do, then build the response.
    - The state. Replay refuses a `RECOVERED` session, so that nothing
      continues without the RESUME handshake. Resume has to set the
      session back to `ONGOING` on both gateways first.
      Corrected 2026-12-06: only the gateway that ran recovery holds the
      session `RECOVERED`. The counterparty's session stays `ONGOING`
      (`concludeSession(..., RECOVERED)` runs on the recovering side only,
      `server-service.ts`), so there is nothing to set back on it.
18. **Facts about the forward flow found while building A6.**
    - `setError`, called in every handler's catch block, sets the session
      to `ERROR` whatever its state was. A first-time forward request that
      reaches a `REJECTED` session is refused and flips it to `ERROR` in
      memory. Detection may then run a second rollback, which undoes
      nothing twice. Requests for a `RECOVERING` session no longer reach
      that code. Read, not run.
    - `SATPSession.verify` refuses `REJECTED`, `COMPLETED` and
      `RECOVERING`. It does not refuse `ERROR` or `RECOVERED`.
    - The server changes the pre-transfer request after hashing it (it
      sets `receiverAsset.tokenId`). The stored hash is of the request as
      received; the request stored in the session is the changed one.
    - Sessions start as `ONGOING`. The server sets `COMPLETED` when it
      checks transfer-complete, before it builds the response.
    - A rejected proposal stores no request hash.
19. **Amounts.** Session data and messages keep 64-bit values exactly. The
    bridge layer does not: `Amount` is a JavaScript number, and the
    forward flow refuses a fungible amount above 2^53 before any ledger
    call. A non-fungible token id travels in the same field as a bigint
    and is not limited. `verifyLockAsset` compares with `Number()`. Lifting
    the limit is upstream work.
20. **Lint debt in the control-message files.** Four `no-explicit-any`
    warnings: `protocol-message-handler.ts` (2), `satp-manager.ts` (1),
    `protocol-message-handler.test.ts` (1). eslint reports 0 errors.
    After FU8 still four: handler 1, manager 1, test 2.

## Plan

1. Done: Rafael agreed with "Design as ruled".
2. Dropped: no upstream issue.
3. Rafael runs `yarn test:integration:crash-recovery`; fix what it finds
   [Q16].
4. C1: the `buf lint` findings are fixed. FU8 is done (2026-12-05),
   checked by the unit suites and by two gateways over a connection.
5. A6 is done. When the session can run Temporal and Docker: group M, then
   R3 to R7, each verified against the real services.
6. Run the definition of done on the working branch.
7. Squash the `fixup!` commits, then, with Rafael's approval, open the one
   pull request from this worktree.

## Out of scope

- Byzantine behaviour. The draft assumes trusted gateways (§7).
- Shared-log recovery (draft §5.1 step 2 with a decentralised log).
- Changes to the recovery draft itself. The appendix and FU9 are input for
  it, not work for this branch.
- Oracle tasks on Temporal.
- The adapter paths of API1 (FU10) and durable adapter approvals (FU11).

## Decisions

The rulings of the four question rounds are in "Grilling log"; where one of
them contradicts an entry below, the later ruling wins.

Ruled by Rafael on 2026-12-04.

1. **The line in part D stands.** Per-entry log integrity is deferred to
   FU1, and the feature stays off until B4.
2. **`docs/knowledge/` moves to the MkDocs site** under SATP crash recovery
   (B7; folder reading noted under the stack table).
3. **The control-message track lands now**, ahead of the stack. G11 is
   therefore in the first stack without condition.

Ruled by Rafael on 2026-12-04, after Plan 001 was implemented.

4. **Resumption is triggered by the application.** The recovery protocol
   ends with the ability to resume; in this pull-request stack the transfer
   advances when the application calls API1 `/resume` after the crash (G1,
   B4).
5. **Rollback checks ledger state.** Done under Plan 001: the bridge's
   `verifyLockAsset` and `verifyAssetExistence` are implemented and the
   rollback strategies use them.
6. **A RECOVER for a held or rolled-back session is refused**, so the
   sender rolls back its own side.
7. **Timing defaults are 60 seconds and 3 attempts**, configurable, with
   small values in tests. Done under Plan 001.
8. **Temporal is required when crash recovery is enabled**, on both
   gateways; an unreachable Temporal is fatal at startup; detection stays
   an in-process timer.
9. **Documentation uses the existing `docs/docs/satp-hermes/` folder.**
10. **The duplicate integration test is deleted.** Done under Plan 001.
11. **The branch keeps receiving `fixup!` commits** until the stack is cut.

## Grilling log

Decisions taken in the question rounds of 2026-12-04. Nothing here is
implemented unless it says so.

### Round 1 (ruled)

| # | Decision |
|---|---|
| Q1 | Resumption is built inside this plan (B4), not before it. It changes API1 and must be documented. Path possibly scoped as `/crash/resume`. |
| Q2 | Mechanism: the client persists each request before sending and resends the identical one; a server that already answered that hash returns its stored response. |
| Q3 | Resumption covers a crash of either gateway. The draft speaks of a crashed gateway and a counterparty, not of client and server. |
| Q4 | When a lock or burn took effect but its claim was not persisted, the claim is rebuilt from the ledger and the transfer continues. |
| Q5 | The resume call blocks until the transfer completes or fails, like `/transact`. |
| Q6 | A separate, longer setting bounds how long a recovered session waits to be resumed. |
| Q7 | Open: Rafael asked which scenario is meant. Principle stated: a rollback must release the locks. |
| Q8 | Unwrap at the end of every rollback, when this session's wrap is logged and the bridge balance for the id is zero. |
| Q9 | Several open sessions on one asset id: hold. |
| Q10 | Ledger unreadable during rollback: retry with backoff, then hold. |
| Q11 | A log that does not fit the stage: hold. |
| Q12 | Open: Rafael asked for examples of the bridge API changes. |
| Q13 | `RollbackStrategy` keeps `execute` only. |
| Q14 | A session's own timing wins over the gateway's; the lock duration is not the silence threshold. |
| Q15 | Remove the CI job `run-satp-tests-recovery`; tests will be re-added later. |
| Q16 | Run the Besu crash-recovery suite and make it pass before building further. Not possible in the agent sandbox (no Docker). |
| New | **Temporal also runs the SATP forward flow.** Two main workflows, "SATP main" and "SATP crash recovery"; each has a sub-flow per phase and a lane per step. |

### Facts found for round 2

- Upstream has no Temporal code at all; every file under `temporal/` is this
  branch's. No workflow or activity for the forward flow exists.
  `docs/temporal/workflows-and-activities.md` lists
  `protocol-activities.ts`, which does not exist.
- The API1 spec already declares `/cancel`, `/continue` and `/pause`, and
  the generated client has their types. The dispatcher implements none of
  them.
- A ledger proof can be fetched again from the asset alone
  (`leaf.getProof(asset)`). A receipt needs the transaction id, which is
  known only after submission and is not logged.
- When a client's call to the server fails, `SATPManager.transfer` throws,
  `/transact` returns the error, and the counterparty is sent an Error
  message.

### Round 2 (ruled)

| # | Decision |
|---|---|
| Q17 | Temporal drives the SATP forward flow: the workflow replaces the switch in `SATPManager.transfer`, and each protocol step is an activity. |
| Q18 | That is built in this stack, before resumption. |
| Q19 | Temporal is required for every gateway. There is one forward path. |
| Q20 | SATP main workflow, one child workflow per stage, one activity per step. Crash-recovery workflow, child workflows for recovery and rollback, one activity per message or ledger compensation. The Temporal UI must be readily available, and all logs, information and flags go to Temporal for full observability. |
| Q21 | One parent crash-recovery workflow per session owns "retry recovery, then roll back" and "retry, then hold" (Q10). `CrashManager` shrinks to detection. |
| Q22 | After RECOVER-SUCCESS, either gateway's application may call resume, within a timeout, to continue the protocol. |
| Q23 | `/transact` stays open, blocking for its session until the timeouts; other sessions can be started meanwhile. |
| Q24 | A lost claim is rebuilt: proof fetched again, receipt found through the wrapper's event. |
| Q25 | `crashRecoveryResumeWindowMs`, default 300000. |
| Q7 | Still open. Rafael asked what crashed, who recovered and what the transfer state is. General rule stated: attempt recovery; on timeout roll back and restore state; the operator is notified and not waited for. |
| Q12 | Keep the bridge API change. |
| Q26 | `/crash/resume`. `/continue` is to be scoped as `/adapter/continue`. |
| Q27 | `/crash/resume`, `/crash/rollback` and `/crash/sessions` in this stack; `/crash/release` later. |
| Q28 | Done in a `fixup!` commit: unwrap at the end of every rollback (Q8), CI job removed (Q15), stale doc row removed. |

### Facts found for round 3

- Temporal SDK 1.23.0 is installed and has the Workflow Update API
  (a request that runs inside a workflow and returns a result). The
  deployment guide still says SDK 1.15.
- `docker-compose-satp.yml` (added on this branch) already runs Temporal
  `auto-setup:1.27.0` and `temporalio/ui:2.34.0` on port 8080.
- `/webhook/inbound/decide` is implemented and is what continues a session
  paused by an adapter today. `/continue`, `/pause` and `/cancel` have no
  endpoint class.
- `StatusResponse.substatus` already has `RECOVERING`, `RECOVERED` and
  `RECOVERY_FAILED` (upstream).
- API1 has one optional JWT middleware for the whole API and no
  per-endpoint rule.
- The adapter layer defines a `rollback` execution point; nothing fires it.
- The four stage handlers contain 39 adapter hook calls; each can block on
  an external approval, bounded by a deadline.
- No server handler detects a request it already answered.
- A session whose transfer failed stays in the session map; sessions are
  removed only on the reject and abort paths.
- The changelog is generated from Conventional Commits, so a breaking
  change is announced in the commit footer.
- Not found: the step-by-step inventory of the forward flow. The
  exploration agent returned without it; it is to be done directly before
  the questions on per-step retry rules.

### Round 3 (ruled)

| # | Decision |
|---|---|
| Q7 | The source re-issues a burned asset only when it holds the destination's signed ROLLBACK or ROLLBACK-ACK stating that the mint was burned. On its own timeout alone it changes nothing on the ledger, keeps trying to reach the destination, and notifies the operator. |
| Q29 | Nothing waits for an operator. The only thing that waits is the confirmation to resume. How the four cases with no safe automatic action end is asked again in round 4. |
| Q30 | The operator is notified three ways: a Temporal search attribute, an adapter outbound webhook, and the metric and log. |
| Q31 | Server-side steps run inside the session's server-side workflow, through Workflow Update. |
| Q32 | On startup the gateway signals each of its open main workflows "restarted". Step activities are not retried automatically once started. |
| Q33 | A silent counterparty is detected by a durable timer in the main workflow. The in-process timer is removed. |
| Q34 | The local log stays the draft's log and the source of RECOVER-UPDATE. |
| Q35 | Temporal receives a record per step, search attributes, a status query, and the full protocol messages with proofs by hash. Log lines stay in the logger, linked by trace id. |
| Q36 | Plaintext, with Temporal access-controlled. Payload encryption is a follow-up. |
| Q37 | Compose file and docs, plus a `temporalUiUrl` config field and direct links in `/status` and `/crash/sessions`. |
| Q38 | A new signed `RESUME` message with a receipt, bound to the hash of RECOVER-SUCCESS, sent by whichever gateway got the API call. |
| Q39 | `crashRecoveryAutoResume`, default false. |
| Q40 | Adapter paths are not in this stack. A separate PR makes `/adapter/continue` replace `/webhook/inbound/decide` and deletes the unimplemented `/continue` and `/pause`. |
| Q41 | `/crash/resume` and `/crash/rollback` take `{ sessionID }` and answer like `/transact`. `/crash/rollback` on a session that needs attention runs the rollback again, including a compensation that failed. |
| Q42 | `/crash/sessions` as proposed. State is reported with the existing status vocabulary; no enum change. |
| Q43 | Same optional JWT as the rest of API1. |
| Q44 | An upstream issue on mandatory Temporal goes first; work proceeds in parallel. |
| Q45 | Integration tests use one embedded Temporal test server per Jest run; unit tests keep the in-process stand-in. |
| Q46 | Rafael grants the session network and Docker access. Not in effect when checked at 17:55: the Docker socket, outbound network and listening sockets were still refused. |

### Facts found for round 4

- `SATP_PROTOCOL_MAP` already defines 36 steps (19 client, 17 server), each
  with a tag and a role; adapters bind to these tags. It includes
  `lockAsset`, `mintAsset`, `burnAsset` and `assignAsset`. It does not list
  the two stage-0 wraps or the eight sends.
- Every client handler method runs three parts in order: check the previous
  response, an optional ledger action, build the next request. Every server
  method: check the request, an optional ledger action, build the response.
  Building a message advances the sequence number, so a build cannot simply
  be run twice.
- Adapter execution points accept stages 0 to 3 only.
- The inventory extracted from the handlers and services is kept in the
  session folder (`files/forward-flow-inventory.txt`), not in the repository.

### Round 4 (ruled: all recommendations accepted)

| # | Decision |
|---|---|
| Q47 | The four cases with no safe automatic action end the session as "needs attention", notified, with no open workflow. The only open wait is the one for `/crash/resume`. |
| Q48 | One activity per step of the protocol map (36), plus the two wraps and the eight sends, named by tag. |
| Q49 | Send: retried until the silence timeout. Ledger step: never retried blind; the ledger is read. Check or build: not retried; the session rolls back with no RECOVER. |
| Q50 | Adapter approvals stay inside the step's activity; durable approvals are a follow-up. |
| Q51 | `enableCrashRecovery` is kept; default false until the last pull request. |
| Q52 | `RESUME` is minimal: session id, context id, message type, hash of RECOVER-SUCCESS, signature. |
| Q53 | Adapter stage key `crash` with six steps, outbound only. |
| Q54 | The upstream issue is drafted in this plan; Rafael files it. |
| Q55 | Until the session can run Temporal and Docker, only what the unit suites can check is done: the control-message track, the issue draft, this rewrite. |
| Q56 | The six implications stand: the ledger rule covers every ledger step on both gateways; `temporalAddress` required and namespace `satp`; Oracle off Temporal; `/cancel` untouched and no `/crash/release`; the adapter-path change is a follow-up; ROLLBACK-ACK and `RESUME` go on the errata list. |

The question rounds ended here with no open branch.

## Handoff

Written 2026-12-04 for the agent that implements the rest of this plan.

### Task

Implement Plan 002 on branch `crash-recovery`, in the worktree
`/Users/rafa/Projects/blockchain/cacti/cacti-worktrees/crash-recovery`,
package `packages/cactus-plugin-satp-hermes`. The outcome is one pull
request from this worktree that also carries Plan 001. Rafael Belchior
owns the branch and co-authors both drafts; decisions are his.

### Read first

1. This file: "Design as ruled" (what to build), part D (order of work;
   read its items as commits, not pull requests), "Considerations from
   closing Plan 001" (facts and traps), "Grilling log" (the 56 rulings).
2. Plan 001, "Implementation status": what exists, deviations, what was
   never verified.
3. `docs/knowledge/integration-architecture.md` in the package: how
   recovery, rollback and replay work today. Then `temporal-ts.md` and
   `ietf-crash-recovery.md` beside it.
4. `AGENTS.md`, `.github/copilot-instructions.md` and
   `.github/instructions/satp-hermes.instructions.md`.

### Rules Rafael set

- Temporal is the only recovery engine. The strategy pattern for rollback
  stays (`RollbackStrategyFactory`, `Stage0` to `Stage3RollbackStrategy`).
  Rollback checks the ledger before it acts.
- Defaults are 60 s and 3 attempts; tests use very small values.
- Never commit anything under `plan/`. Keep both plan files up to date.
- Commit with `git commit --no-verify`, subject
  `fixup! fix(satp-hermes): remediate crash recovery adversarial review`,
  trailer `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`,
  no `Signed-off-by`. Never push, rebase, or open a pull request or issue
  without his word. He authorised these commits for this branch; the
  repository otherwise forbids agents to commit.
- Never edit `generated/` by hand. Do not touch `.github/workflows/`,
  `weaver/` or the root configs without his approval.
- One pull request, no upstream issue.

### State of the branch

- Eleven commits on `upstream/main` `e9affbc8f`: three feature commits and
  eight fixups, the last `2341fca6e`. Nothing is pushed. `upstream/main`
  may have moved; the sandbox cannot fetch.
- `tsc --noEmit` reports 0 errors. Unit suites: 65 of 69 pass, 1002 tests.
  The other four (`shutdown-state`, `free-port`, `docker-cleanup`,
  `satp-v16-compliance`) fail on `listen EPERM` in the sandbox only.
  `buf lint` passes.
- The integration folder `src/test/typescript/integration/crash-recovery/`
  has two suites and five scenarios. All pass on the time-skipping test
  server and on the compose server (1.27.0, Postgres), with Besu and
  Ethereum in Docker. Still never run: the gateway's own log on Postgres,
  a killed process, the dockerised gateway.
- Done under this plan: the lint fix of C1, A6, and the work of "Session of
  2026-12-05" below. Everything else in part D marked "New" is unwritten:
  resume, group M, R3 to R7.
- The work of 2026-12-05 is committed: FU8 in `44f8cb154`, the rest
  (namespace, `describeError`, audit uuid, gateway suite, documents) in
  `c2570afa2`. Thirteen commits on `upstream/main`, nothing pushed.
- **Q55 waived for step 3 (Rafael, 2026-12-05: "waive q55 and continue
  work (run tests etc)").** The sandbox of that session had no Docker, no
  listening socket, no Temporal test server. Step 3 is built against the
  unit suites only; the integration suites did not run on it. Run them
  before the stack goes up.
- **Step 3 is committed as `f2e2db60b`** (2026-12-06, on Rafael's
  "accept recommendations, commit."; see "Step 3 — resume"). Fourteen
  commits on `upstream/main`, nothing pushed. `tsc` 0 errors; unit suites
  68 of 72 pass, 1097 of 1111 tests, and the other four fail on
  `listen EPERM` only. Sixteen mutations each fail a test.
- **Squashed on 2026-12-07** into one commit, `508f9718e`, on
  `e9affbc8f`. Before the squash, the old history was saved on the local
  branch `backup/crash-recovery-pre-squash-20261207` (at `471e75359`).
  Not pushed. See "Wrap-up (2026-12-07)".

### Before writing workflow code

Probe the sandbox: Docker socket, a listening socket, outbound network,
Java. On 2026-12-04 all four were refused, and again on 2026-12-05 when
the next agent took over (the integration suite failed in setup with
`connect EPERM /var/run/docker.sock`; that agent stopped there and built
nothing). If they still are, stop and
tell Rafael: his ruling Q55 is that nothing that needs Temporal or a
ledger is built without being run. With access, first run
`test:integration:crash-recovery` and fix what it finds.

Later on 2026-12-05 a third agent session had all four (Docker 29.9.3,
Java 17) and ran the suites: see "Session of 2026-12-05". That session
ran on Rafael's machine and not in a sandbox, and its runtime refused
some actions: `git commit --no-verify`, any change outside the Hermes
package, ad-hoc scripts against the compose server, and stopping or
removing containers once one removal had been refused. Let a test run
end by itself, so that it removes its own containers.

### Order of work

1. The integration suite, as above.
2. FU8, if Rafael wants it (open question 5). Done 2026-12-05.
3. What resume needs from the forward flow (consideration 17): the
   client's resend, completing a step the server crashed in, and the
   state change. Built 2026-12-05 against the unit suites only and
   committed as `f2e2db60b`; see "Step 3 — resume". Run both integration
   suites on it first.
4. Group M: Temporal mandatory, namespace `satp`, the forward flow as
   workflows. One activity per protocol-map step, plus the two wraps and
   the eight sends; one child workflow per stage; server steps through
   Workflow Update. Keep `replayAnsweredRequest` in front of every server
   step.
5. R3 to R7: the crash-recovery parent workflow, `RESUME`, the resume
   window, `/crash/resume`, `/crash/rollback`, `/crash/sessions`, re-issue
   of a burned asset on the destination's signed ROLLBACK [Q7],
   retry-then-hold for an unreadable ledger [Q10], adapter notifications,
   step records and search attributes.
6. Docs. The knowledge files embed ten of the diagrams in
   `docs/diagrams/temporal-*.mmd`; change both together.
7. With Rafael: rebase onto current `upstream/main`, squash the fixups,
   his sign-off, `BREAKING CHANGE` footers (abstract `getAsset` and
   `getAssets` on the bridge leaves; abstract `getProof` on
   `SATPBridgeExecutionLayer`, step 3; mandatory Temporal).

### How to run things here

`yarn` and `npx` hang in the agent session. Prefix every command with
`export PATH="$HOME/.nvm/versions/node/v20.20.2/bin:$PATH"` and call the
tools directly, from the package directory:

- Type check: `NODE_OPTIONS=--max_old_space_size=8192 node ../../node_modules/typescript/bin/tsc --noEmit -p tsconfig.json`
- Unit tests: `NODE_OPTIONS=--max_old_space_size=6144 node ../../node_modules/jest/bin/jest.js <paths> --runInBand --forceExit --config=jest.config-unit.ts --testTimeout=60000`
- Proto: add `node_modules/@bufbuild/buf/bin`,
  `node_modules/@bufbuild/protoc-gen-es/bin` and
  `node_modules/@connectrpc/protoc-gen-connect-es/bin` (under the package)
  to `PATH`, then `buf lint` and `buf generate`.
- From the repository root: `node node_modules/prettier/bin/prettier.cjs`,
  `node node_modules/eslint/bin/eslint.js`,
  `node node_modules/cspell/bin.mjs --no-progress --no-summary`.
- OpenAPI code generation needs Java, which the sandbox lacks.

### Traps

- Sub-agents share the working tree. Give them disjoint files.
- A test that passes on the stand-in says nothing about retries,
  durability or determinism. Say so when reporting.
- `wrap` reverts for an asset id that is already wrapped, and the forward
  flow wraps without checking. A replayed stage 0 and a second transfer of
  the same asset id both hit this (read in the contract, not run).
- A rollback whose ledger activity died with the process is seen as failed
  only after that activity's 10-minute timeout. Add a heartbeat.
- The startup wait for Temporal is 5 tries, 2 s apart, 10 s in all. The
  compose server reported healthy 11 s after its container started, on an
  empty Postgres with the images already pulled (observed twice,
  2026-12-05). The gateway service of the compose file does not wait for
  that health check (`depends_on` without a condition). The wait is a
  `CrashManager` option, not yet gateway configuration.
- Workflow Update: an update handler that runs an activity and returns its
  result ran on the time-skipping test server (2026-12-05). For the compose
  server (1.27.0) it was not run; Temporal's documentation says Update
  needs server 1.21 and is enabled by default from 1.25.0.
- There are no replay tests. Once transfers are workflows, changing a
  workflow's commands breaks runs that are open during an upgrade.
- The latest core draft is -17; the code follows -16.

### What to report to Rafael

For every piece of work: what was built, which suite ran it and against
what (stand-in, time-skipping server, compose server, Besu), and what was
not run. Put decisions to him; look facts up yourself.

## Session of 2026-12-05

A third agent session, with Docker, listening sockets, outbound network
and Java. It did step 1 of "Order of work" and part of M1, and stopped
before the resume work. Nothing is committed (see "State of the branch").

### What ran

| Suite | Against | Result |
|---|---|---|
| `integration/crash-recovery/besu-besu-crash-recovery-transfer` (3 scenarios) | Besu `besu-all-in-one:v3.0.1`; time-skipping Temporal test server | pass, after finding 1 |
| the same | Besu; compose Temporal `auto-setup:1.27.0` on Postgres 16, namespace `satp` | pass |
| `integration/crash-recovery/besu-ethereum-gateway-crash-transfer` (2 scenarios, new) | Besu and Ethereum `cactus-geth-all-in-one:v3.0.1`; each of the two Temporal servers | pass, after finding 4 |
| Hermes unit suites, 69 suites, 1018 tests | stand-in, SQLite | pass. The four that failed on `listen EPERM` pass with sockets |
| `tsc --noEmit`; eslint and prettier on the changed files | | 0 errors |

Not run: the gateway's own log on Postgres; a killed process; the
dockerised gateway; `yarn lint` and `yarn tsc` as such; `buf lint` (no
proto change); cspell reports `tctl` in the compose file, a word that was
there before.

### What was built

1. **Fixes from the first run** of the integration suite: findings 1 and 2.
2. **`besu-ethereum-gateway-crash-transfer.test.ts`.** Two complete
   gateways with crash recovery enabled, each on its own SQLite log, Besu
   to Ethereum. Nothing is written into a log by the test. Scenario 1: a
   transfer completes. Scenario 2: the source gateway stops where it would
   build commit-preparation, after its lock; it is shut down and a new
   gateway starts on the same log, keys and ports. It rebuilds the session,
   runs RECOVER to RECOVER-SUCCESS, and is `RECOVERED`. Twenty seconds
   later the destination times out and rolls back (unwrap), the source
   answers its ROLLBACK (unlock, unwrap), both are `REJECTED`, the owner
   has the amount again, the bridge holds nothing and nothing was minted.
   This is consideration 2, now observed.
3. **`temporal-for-tests.ts`.** The suites use the embedded server, or the
   server at `SATP_TEST_TEMPORAL_ADDRESS` (namespace
   `SATP_TEST_TEMPORAL_NAMESPACE`, default `satp`).
4. **Namespace `satp` [Q56].** Default in `CrashManager` and the worker
   (`DEFAULT_TEMPORAL_NAMESPACE`), new gateway config field
   `temporalNamespace`, compose file (`DEFAULT_NAMESPACE=satp` on the
   server, checked with `tctl namespace describe`), four documents.
5. **Documents**: the operator guide (timing advice, wrapper contracts,
   the two suites), `temporal-ts.md` (coverage table, how to run on another
   server), `integration-architecture.md` (two known limits), the
   deployment guide, `v13-temporal-regression.md`.

### Findings

1. **The rollback scenario's snapshot named no network for its asset.**
   Plan 001, F37 and F38. A fault of the test, and a message that hid it.
2. **The compose file never registered the gateway's namespace.**
   `v13-temporal-regression.md` described a `temporal-namespace-setup`
   container that the file does not have, and `auto-setup` registers only
   `default` unless told otherwise. Read, and fixed with item 4 above. The
   old state was not run.
3. **A restarted gateway deploys a new wrapper contract.** Without
   `wrapperContractAddress` and `wrapperContractName` in its bridge
   configuration a leaf deploys a wrapper at startup and keeps the address
   in memory. After a restart the gateway works against an empty contract
   and cannot unlock what the previous process locked. The test
   environments configure no address, so the gateway suite reads it from
   the first gateway's leaf and gives it to the second. Read in
   `besu-leaf.ts`; the scenario was not run without the address. Nothing in
   the product was changed: where the address is kept is open question 8.
   Documented in the operator guide as a requirement.
4. **Two audit entries of one session in the same millisecond collide.**
   `persistLogEntry` built the id as `audit-<ms>-<sessionId>`. On the
   second run of the gateway suite the destination's INIT_RECEIPT step
   failed on the unique key and the transfer failed in stage 1. The two
   gateways of a test process share the default audit store; one gateway
   can hit it alone. Upstream code. Fixed with a UUID suffix; a unit test
   fails without it. Open question 10.
5. **The CLI validated `temporalAddress` and did not pass it on.** An
   address given only in the configuration file was ignored and the
   gateway fell back to `TEMPORAL_ADDRESS`, then `localhost:7233`. Read;
   fixed by passing it and `temporalNamespace` on. Not run through the CLI.
6. **After a transfer fails in the forward flow, detection rolls it back.**
   Seen in the run of finding 4: twenty seconds after the failure the
   stage-1 strategy ran twice for the session and decided to unwrap, and
   the session was reported rolled back.
7. **Detection cannot tell a lost counterparty from a slow one.** A
   gateway whose last own row is `done` and older than
   `crashRecoveryTimeoutMs` rolls back. Read in the classification, not
   observed: the gateway suite uses 20 s to stay clear of it. In the
   operator guide and the known limits.
8. **Three files under `plan/` are tracked** since `bc15ad97a` and
   `b32a0e2f8`. Open question 9.

### Facts for the resume work (step 3 of "Order of work")

Read in the code on 2026-12-05 while planning it. Built later that day;
see "Step 3 — resume" for what changed.

- **A step cannot be run twice as the log is.** The forward flow writes
  its rows with `create`, and `key` is the primary key of the logs table.
  A second `init` or `exec` row of the same step fails. Resume needs these
  writes to be upserts, or a step that knows it runs again.
- **A session is rebuilt from the newest snapshot, which may be of a step
  in progress.** `init` and `exec` rows are written before the step changes
  the session (sequence number, hashes, message), so such a snapshot is the
  state before the step. Checked for stage 2 only.
- **The client stores its requests and not the responses.** After a
  restart its last stored message is a request. Resume is: send that
  request again and go on. `SATPManager.transfer(session, stage)` already
  enters its switch at a given message type and reads the request from the
  session; the entry point is the response type of the last stored request.
- **A ledger action is the part that must not run twice.** The six actions
  are separate methods with their own rows (`wrap-token-client`,
  `wrap-token-server`, `lock-asset`, `burn-asset`, `mint-asset`,
  `assign-asset`). The claim is set in memory and reaches a snapshot only
  with the `done` row of the message step that follows. The action's own
  `done` row holds the proof and not the receipt. A resumed step therefore
  has three cases: no `exec` row, run it; `exec` and no outcome, read the
  ledger as rollback does; took effect, rebuild the claim with
  `bridgeEndPoint.getProof(asset, claimFormat)` and an empty receipt [Q24].
  (Built with `bridge.getProof(asset)` and a JSON receipt: the claim
  verifier refuses an empty one. Decision 6 of "Step 3 — resume".)
- **Received and not answered.** `replayAnsweredRequest` cannot tell a
  request whose first delivery is still running from one the previous
  process died in. The session object can: one rebuilt from the log is a
  new object, so a set of steps in flight kept per session object is empty
  for it.
- **`wrap` on an asset id that is wrapped.** Still not run. In the gateway
  suite each gateway deploys its own wrapper, so the second transfer of
  the same asset id met an empty contract. With one wrapper kept across
  restarts (finding 3) the trap applies.

### FU8 — signatures on the control messages (step 2 of "Order of work")

Built on 2026-12-05 after Rafael said to move on to it. In the working
tree, unstaged, on top of the staged work of step 1.

What was built:

1. **Three request types named after their RPCs**
   (`RejectSessionRequest`, `ErrorSessionRequest`, `AbortSessionRequest`),
   each with core's message unchanged in `message` and a
   `sender_signature`. The three `RPC_REQUEST_STANDARD_NAME` exceptions
   are gone; `buf lint` passes without any. Generated code regenerated
   with `buf generate`; only this proto's two files changed.
2. **One signing scheme.** The senders sign the request with
   `signProtoMessage` and the handler verifies with `verifyProtoMessage`,
   as the crash messages do. The out-of-band `senderSignature` property
   and the handler's own verification routine are deleted. Lenient and
   strict behave as before.
3. **Finding 9: a destination gateway sent its control messages to
   itself.** `getProtocolClient` tried the recipient network first,
   whatever the role, and every gateway holds a loopback channel for its
   own network. For the destination that is its own network. Its Reject,
   Error and Abort never reached the source; a Reject would have deleted
   its own session. Lenient mode hid it. Found by the new integration
   scenario, which failed on it with "signature mismatch". Fixed by
   resolving the network by role (`counterpartyNetworkId`, as the crash
   channel does). The scenario is its regression test.

What ran:

| Check | Against | Result |
|---|---|---|
| `protocol-message-handler.test.ts`: all earlier cases on the new requests, plus a signed request through `toBinary` and `fromBinary` in strict mode, and a changed message refused in both modes | no transport | pass |
| Gateway suite, new scenario: both gateways strict; after a transfer each sends an Error message to the other and it is accepted | Besu, Ethereum; ConnectRPC over HTTP between two gateways; both Temporal servers | pass. No `UNSIGNED CONTROL MESSAGE` line in the run |
| Whole unit suite | stand-in | 69 suites, 1021 tests pass |
| Both integration suites, 6 scenarios | both Temporal servers | pass |
| `buf lint`, `tsc --noEmit`, eslint, prettier, cspell | | clean; four `no-explicit-any` warnings as before |

Not run: Reject and Abort between two gateways (only Error, which changes
nothing on the receiver); a gateway of this branch against one of an
earlier commit of this branch, whose requests are not wire-compatible
(the service does not exist upstream, so no released gateway is affected).

The tracked `plan/ISSUE-DRAFTS.md` still describes issue 1 as open; it was
not edited, because nothing under `plan/` is to be committed.

### Not done

Everything after step 2 of "Order of work", except the part of M1 named
above: group M; R3 to R7; the remaining documents; the rebase and squash.
Step 3 was built later; see "Step 3 — resume".

### Left on Rafael's machine

The runtime refused their removal. Four containers still run:
`satp-temporal` and `satp-temporal-postgres` (compose project
`satp-ns-check`, ports 5432, 7233, 8233), and `kind_lichterman` (geth) and
`great_dijkstra` (Besu), left by a test run that was stopped by hand.

    docker compose -f docker-compose-satp.yml -p satp-ns-check down -v
    docker rm -f kind_lichterman great_dijkstra

## Step 3 — resume

Built on 2026-12-05 in a sandboxed session (no Docker, no listening
socket, no Temporal) after Rafael waived Q55 for this step. Committed as
`f2e2db60b` on 2026-12-06.

### What was built

1. **A step can be written twice.** `persistLogEntry` upserts on `key`,
   and so does the remote log repository. A step that runs again rewrites
   its own `init`, `exec` and `done` rows instead of failing on the key.
2. **A step a crash cut short runs again.** Each stage handler keeps the
   steps it is processing (`StepsInFlight`, `handler-utils.ts`). A request
   received and not answered, with no delivery of it in process and the
   session `ONGOING`, was received by a process that stopped: the step runs
   again. A second delivery while the first is processed is refused with
   `Unavailable`.
3. **A ledger action does not run twice.** `checkEarlierRun`
   (`core/crash-management/ledger-actions.ts`) runs before each of the six
   actions writes its `init` row: client wrap, lock and burn, server wrap,
   mint and assign. A `done` row means it took effect. A started or failed
   action is decided on the bridge (`verifyLockAsset`,
   `verifyAssetExistence`). A held asset that another open session also
   uses throws, and the step fails before it writes anything. An action
   that took effect is not called; the claim is rebuilt with
   `bridge.getProof(asset)` (new on `SATPBridgeExecutionLayer`) and a
   JSON receipt `{recovered, action, assetId, evidence}`. The rollback
   strategies read the same rows through the same module. The services get
   the gateway's sessions (`ISATPServiceOptions.sessions`) to attribute a
   held asset.
4. **Two server steps that were wrong on a second run** (findings S1, S2).
5. **The client sends again.** All eight requests go through
   `SATPManager.sendRequest`, which uses `sendWhileUnavailable`
   (`core/crash-management/resend.ts`). It retries on `Unavailable` only,
   every `resendIntervalMs` (1 s, an `SATPManager` option), while the
   session is `ONGOING`, for at most the session's `maxTimeout`, else
   `crashRecoveryTimeoutMs`, from the first attempt. The gateway's
   `crashRecoveryTimeoutMs` now reaches the manager through the dispatcher.
6. **Resume.** `SATPManager.resume(sessionId)` refuses with
   `SessionNotResumableError` (409) a session that is not `RECOVERED` or
   whose transfer is running (`transfersRunning`). It sets `ONGOING` on
   both views and upserts the `terminal-state` row (`resumeSession`). A
   server stops there. A client runs `transfer(session,
   resumeEntryStage(...))`: the response type of its last stored request,
   or the new-session request when none is stored or a stage of
   `satpMessages` is missing. So it sends that stored request again.
7. **A `RECOVERED` server session refuses every request with
   `Unavailable`**, answered ones included, until it is resumed.
8. **Documents:** `integration-architecture.md` §1, §2, §5, §7, §10 (new
   "Sending again" and "Resuming a recovered session"), §12, §13;
   `ietf-crash-recovery.md` ambiguity 9; the self-healing diagram.

### Findings

- **S1. Pre-SATP run again minted a new token id** for the receiver's
  asset, so it would have wrapped a second asset. It now keeps the id of
  the earlier run when the request's hash is the stored one. Found by the
  re-run test of `services.test.ts`.
- **S2. Transfer complete set `COMPLETED` in its check step,** before the
  response step's `init` row. A gateway rebuilt from that row found the
  request unanswered in a `COMPLETED` session and refused it with
  `FailedPrecondition`, so the client could never get its response. It is
  now set when the response is built.
- **S3. `transfer(session, stage)` had no caller with a stage** before
  `resume`; entering the flow in the middle has never run against a real
  counterparty.
- **S4. No verifier checks sequence numbers** (`expectedSequenceNumber`
  is unused outside `data-verifier.ts`), so a response checked again after
  a restart does not fail on them. The stage-1 client step increments
  `lastSequenceNumber` twice (before its `init` row and after `exec`).
  Upstream; left as is.
- **S5. A failed transfer leaves the session `ONGOING`.** The catch of
  `transfer` notifies the counterparty and throws; detection rolls the
  session back later. That is why `resume` takes `RECOVERED` only.

### What ran

| Check | Against | Result |
|---|---|---|
| Whole unit folder | stand-in, SQLite | 68 of 72 suites, 1097 of 1111 tests. The four others fail on `listen EPERM` only (26 times), and the follow-on "Server is not running" |
| `crash-recovery/resume-transfer.test.ts` (7, new) | a real `SATPManager` and `GatewayOrchestrator` on SQLite; fake stage clients, no socket | pass |
| `crash-recovery/resend.test.ts` (6, new) | fake clock | pass |
| `crash-recovery/forward-ledger-actions.test.ts` (45, new) | fake ledger, SQLite | pass |
| `crash-recovery/recovery-messages.test.ts` (11 new cases) | SQLite | pass |
| `services.test.ts`: each of the 8 server steps runs again after a crash | stand-in | pass, 36 |
| `stage-handlers/request-replay.test.ts` | in process | pass, 48 |
| `tsc --noEmit` | | 0 errors |
| eslint on the 33 changed TypeScript files | | 0 errors; the 3 `no-explicit-any` warnings of HEAD |
| prettier on the changed TypeScript files | | clean. The two knowledge files were unformatted in HEAD and were left so |
| cspell on the changed files | | hits on untouched lines only |

Mutations, each applied alone and the file restored after (16): a new
token id on re-run; `COMPLETED` in the check step; replay serving a
`RECOVERED` session; resend on any code; resend past the window; resend
ignoring `shouldContinue`, in `resend.ts` and in the manager; lock
assertion sent without resend; resume of any state; resume during a
running transfer; a transfer left marked running; resume without
`resumeSession`; `resumeEntryStage` returning the request, defaulting
wrongly, or without its all-stages guard; `resumeSession` persisting
`RECOVERED`. Each failed its test on an assertion.

Not run: both integration suites; Temporal of any kind; Besu, Ethereum,
Postgres; two gateways over HTTP; a killed process; `checkEarlierRun`
against a real bridge; resume between two gateways; the wrap of an asset
id that is already wrapped; OpenAPI generation (no Java).

### Decisions (accepted)

Rafael accepted all ten on 2026-12-06: "accept recommendations, commit."
Two change an earlier ruling: decision 1 changes A6's refusal of a
request to a `RECOVERED` session from `FailedPrecondition` to
`Unavailable`, and decision 6 replaces Q24's receipt (the wrapper's
event, else empty) with a JSON recovery receipt; no event is searched.

1. A `RECOVERED` session refuses every request with `Unavailable`, also
   one it answered. Under A6 it was `FailedPrecondition`. After resume
   the stored response is served again, as Q2 rules.
2. The resend window is the staleness threshold of detection, from the
   first attempt. The interval is 1 s and not in the gateway
   configuration.
3. `resume` accepts `RECOVERED` only, and is in-process only
   (`gateway.BLODispatcherInstance?.satpManager?.resume`). Without RESUME
   (R4) the application calls it on both gateways, before the
   counterparty's crash timeout. `/crash/resume` (R5) needs the OpenAPI
   generator, which needs Java.
   Corrected 2026-12-06 (documentation pass): the application calls it on
   the gateway that recovered only. The counterparty's session never
   becomes `RECOVERED`, so `resume` refuses it with
   `SessionNotResumableError`. The ruling itself is unchanged.
4. `getProof` is a new abstract method of `SATPBridgeExecutionLayer`: a
   `BREAKING CHANGE` footer for other implementations.
5. The services get the gateway's sessions map.
6. A rebuilt claim carries a JSON receipt, not the empty one of Q24:
   `claimSignatureVerifier` refuses an empty receipt.
7. The ledger steps resolve their asset before their `init` row.
8. Transfer complete sets `COMPLETED` in its response step (S2); pre-SATP
   keeps the earlier token id (S1).
9. A held asset that another open session uses ends in a hold, not a
   guess.
10. A transfer-proposal response built again carries a new timestamp. Its
    first build was never sent, so no peer holds the other.

## Documentation pass (2026-12-06)

Rafael: "improve documentation and run tests". Every claim below was checked
against the code before it was written. Committed as `471e75359` on
2026-12-07, then squashed (see "Wrap-up").

### What changed

- **An error from step 3, fixed.** Several docs said the application calls
  `resume` on both or each gateway. Only the gateway that ran recovery
  reaches `RECOVERED` (`concludeSession(..., RECOVERED)`,
  `server-service.ts`). The counterparty's `handleRecover` and the
  activities leave its session `ONGOING`, so `resume` refuses it with
  `SessionNotResumableError` (409). Fixed in `integration-architecture.md`
  (§1, §2, §10, §13), `ietf-crash-recovery.md`, and in this plan (decision 3
  and consideration 17, as dated corrections).
- `docs/docs/satp-hermes/crash-recovery.md`, the operator guide: new
  section "Continuing a transfer after a crash" (resume, requests sent
  again, steps that run again); `crashRecoveryTimeoutMs` also sets the
  resend window, with or without crash recovery; the test-scope note and
  the source map name the unit suites that cover resume.
- `docs/testing/v13-temporal-regression.md`: describes both integration
  suites, not only besu-besu; the workflow id is
  `crash-recovery-<instanceId>-<sessionId>`; `RollbackV2Response` and
  `LocalRollbackFailed` replaced by the current `ROLLBACK-ACK` fields and
  the failure types `LocalRollbackIncomplete`, `PeerRollbackUnconfirmed`
  and `CounterpartyRollbackFailed`; runs with
  `yarn test:integration:crash-recovery`; names
  `SATP_TEST_TEMPORAL_NAMESPACE`; says what the suites do not cover.
- `docs/configuration.md`: rows for `temporalAddress`, `temporalNamespace`,
  `crashRecoveryTimeoutMs`, `crashRecoveryMaxRetries` and
  `strictControlMessageAuth` (programmatic only; the CLI does not read it),
  and a link to the operator guide, defined again in both wrappers.
- `docs/temporal/deployment-guide.md`: the task queue is
  `satp-crash-recovery-<instanceId>` (one per gateway, not per cluster);
  timeout rows; the quickstart command is `start-gateway`.
- `README.md`: Assumptions and "Crash Recovery Integration" rewritten
  around what the code does; the six `CrashRecoveryService` RPCs under
  `/crash`; two link definitions, defined again in the wrapper.
- `docs/architecture/satp-hermes.md`: the Crash Recovery paragraph covers
  recovery, per-stage rollback, Temporal and resume, with a link defined
  again in both wrappers.
- `plugin-satp-hermes-gateway.ts`: the TSDoc of `crashRecoveryTimeoutMs`
  no longer says it is used only with crash recovery enabled. The
  dispatcher receives it either way and bounds resend with it.

### What ran

| Check | Against | Result |
|---|---|---|
| Whole unit folder | stand-in, SQLite | 68 of 72 suites, 1097 of 1111 tests, as at `f2e2db60b`. The four others fail on `listen EPERM` (26), `connect EPERM /var/run/docker.sock` (1), and the follow-on timeouts and "Server is not running" |
| Crash-recovery integration suites, one attempt | | all 6 tests stop at `connect EPERM /var/run/docker.sock`; no compile error, no scenario ran |
| `tsc --noEmit` | | 0 errors |
| eslint, prettier, cspell on `plugin-satp-hermes-gateway.ts` | | clean |
| typedoc `--validation.notDocumented --emit none` | | 0 errors, 201 warnings, none in the edited block |
| prettier on the changed Markdown | | the four files it flags were unformatted in HEAD (table alignment); `yarn lint` and lint-staged do not cover Markdown, so they were left so |
| cspell on the changed Markdown | | hits on untouched lines only; `UDPDATE` and `SUCESS` quote the draft on purpose |
| Every new relative link | `ls` | resolves |
| Reference links of the 8 changed package docs, and of the 5 wrappers with their `--8<--` includes expanded | a script in `$TMPDIR`; it caught a planted undefined label and a planted missing target | 0 problems |

Not run: the MkDocs build (`mkdocs` is not installed, and pypi.org does
not resolve here); both integration suites; anything against Temporal,
Besu, Ethereum or Postgres.

## Wrap-up (2026-12-07)

Rafael: "wrap work up, commit. do not commit plans. then do backup branch.
squash all commits for this branch into one and push branch. propose pr
contents".

### What was done

1. The documentation pass was committed as `471e75359`: fourteen files,
   none under `plan/`.
2. Backup: the local branch `backup/crash-recovery-pre-squash-20261207`
   at `471e75359`, holding all fifteen commits. It is not pushed.
3. Squash: `git reset --soft e9affbc8f`, then `git rm --cached` of the
   three tracked plan files, then one commit, `508f9718e`. The plan files
   stay on disk, untracked. That closes P2 and open question 9 for the
   branch.
   - The tree equals the backup's except for those three files
     (`git diff backup/... HEAD` lists only them).
   - The diff against `e9affbc8f` is 145 files, +21,829 / −5,140.
4. Push: `git push origin HEAD:refs/heads/crash-recovery` failed with
   "Could not resolve host: github.com". The sandbox has no outbound
   network.
5. PR proposal: written to the session file `pr-body.md`, following
   `.github/pull_request_template.md`. Not opened.

### Choices Rafael made for the squash

- Leave the plan files out of the commit.
- Subject `feat(satp-hermes): add Temporal-based crash recovery`, no `!`.
- Include a `BREAKING CHANGE:` footer anyway. It names `getProof` on
  `SATPBridgeExecutionLayer`, and `getAsset` and `getAssets` on
  `BridgeLeafFungible` and `BridgeLeafNonFungible`. These are the only
  abstract methods new against `e9affbc8f` (`BaseRollbackStrategy` is a
  new file). None of these classes is exported from `public-api.ts`.
- Carry his `Signed-off-by` line over.
- Keep `Refs #4725` and `Assisted-by: zai:glm-5.3`.
- Trailers on the commit: `Assisted-by`, `Signed-off-by`, and the Copilot
  `Co-authored-by`.
- Author `rafael.belchior@tecnico.ulisboa.pt`. That is the author of the
  first commit and the address of the sign-off, which the DCO check
  compares.

### What ran on the squashed commit

| Check | Result |
|---|---|
| `tsc --noEmit` | 0 errors |
| commitlint on the message | 0 problems, 0 warnings |
| `buf lint` | passed |
| `buf generate` into a scratch directory, `diff -r` against `generated/proto` | identical; closes the open part of P6 |

The unit folder was not run again: the tree outside `plan/` is the one it
ran on at `471e75359`.

### Facts found

- Upstream `e9affbc8f` throws "Crash recovery and rollback are not yet
  supported." when `enableCrashRecovery` is true (gateway, around line
  911). P8 holds.
- The triage gate skips draft pull requests and members of the
  hyperledger-cacti organisation (`docs/docs/contributing/triage-gate.md`).
- PULL.md's own example of a pull request that is too large has 132 files
  and 24,000+ lines. This one has 145 files and about 27,000 changed lines.
  P1 is still open.

## Open questions

1. How one pull request stays reviewable at this size (consideration 1).
2. Closed 2026-12-05: the Besu crash-recovery suite ran and passes.
3. Closed 2026-12-05 for that session. It depends on how the agent is
   started.
4. Closed for the test server (run) and, from documentation, for the
   compose server. See "Traps".
5. Closed 2026-12-05: FU8 is built with wrapper request types, on
   Rafael's word ("move to part 2").
6. Whether "(update to 13)", said of the knowledge files, meant the SATP
   v13 code base. They were written on that reading.
7. Whether to move from core-16 to core-17 before the pull request.
8. Who keeps the address of a wrapper contract across a restart: the
   gateway, in its database, or the operator, in the configuration
   (finding 3 of "Session of 2026-12-05"). Resume and rollback after a
   real restart both depend on it.
9. Whether the three files of `plan/` that are tracked since `bc15ad97a`
   and `b32a0e2f8` (`ISSUE-DRAFTS.md`, `LOG-phase-0-1.md`,
   `WORKLOG-adversarial-review-remediation.md`) are removed when the
   fixups are squashed. The rule is that nothing under `plan/` is
   committed; these already are.
10. Whether the audit-entry id fix (finding 4) stays in this pull request.
    It is an upstream defect outside crash recovery.
11. Whether `strictControlMessageAuth` becomes true by default. The
    control service is new in this pull request, the in-tree senders
    always sign, and signatures now cross the connection, so no upstream
    peer sends unsigned control messages. It was left false.
12. Closed 2026-12-06: Rafael accepted the ten decisions of step 3
    ("Step 3 — resume", "Decisions (accepted)").

## Appendix — Ambiguities in recovery draft -06 the implementation must resolve

Each needs a decision recorded in the docs. They may also be useful as
errata for the draft.

1. RECOVER-UPDATE-ACK appears in §5.1 and the figures but has no message
   definition. §5.3.3 defines RECOVER-SUCCESS with the URN
   `recover-update-ack-msg` and fields (`success`, `entries changed`) that
   read like the ACK's.
2. RECOVER-DISPUTE is mentioned in §5.3.3 and never defined.
3. ROLLBACK (§5.3.4) and ROLLBACK-ACK (§5.3.5) carry no hash of a previous
   message, unlike the RECOVER family, so they are replayable as specified.
   The §5.4.3 figure shows ROLLBACK-ACK without a preceding ROLLBACK.
   Decided for this implementation: ROLLBACK-ACK is its own message and
   carries two extension fields, `hash_rollback_message` (empty in the
   §5.4.3 case) and `failed_actions`.
4. "Sequence Number" has no counterpart in core-16; the draft does not say
   which gateway assigns it or whether the space is shared.
5. Step labels in §5.2.3 (2.1A, 2.1B, 3.4A, 3.4B, 3.6A) do not match core-16
   Figure 2. Rollback past step 3.8 ("apply rollbacks to both gateways")
   conflicts with core-16 §11.5, which says an abort after commit-final is
   not effective.
6. Names: "Context ID" versus core's `transferContextId`; URN namespace
   `urn:ietf:SATP-2pc` versus `urn:ietf:params:satp:core`; "UUIDv2".
7. Cross-references point to sections that moved ("Section 6.1", "6.2",
   "3.5"); the normative reference is core-14.
8. Spelling varies across the text: "RECOVER-UDPDATE", "RECOVER-SUCESS",
   "RECOVERY-UPDATE-ACK".
9. The two example log entries (Figures 5 and 6) use different field names.
