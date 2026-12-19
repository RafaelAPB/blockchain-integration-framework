# ISSUE-DRAFTS — crash-recovery branch, ready-to-file upstream issues

Generated 2026-09-18 (agent U3, round 5). Each draft below is self-contained:
copy the title + body into a GitHub issue against
`hyperledger-cacti/cacti`. Evidence was verified against the working tree of
the `crash-recovery` branch; worklog pointers refer to
`plan/WORKLOG-adversarial-review-remediation.md` in the same tree.

Suggested labels are listed per issue; adjust to the repository's label set
before filing.

---

## Issue 1 — Add a `senderSignature` proto field to SATP v13 control messages so signatures survive wire serialization

**Labels:** `bug`, `packages/cactus-plugin-satp-hermes`, `protocol`, `security`

**Body:**

### Problem

The three SATP v13 control messages — `RejectMessage`, `ErrorMessage` and
`SessionAbortMessage` — carry **no protobuf `senderSignature` field** (the
crash sub-protocol messages do). The control-RPC authentication added on the
`crash-recovery` branch therefore signs the canonical proto-JSON form and
attaches the signature as an out-of-band property on the message object.

Consequence: signatures survive **in-process** invocation (unit tests pin a
full sign → wire-shaped reconstruct → verify round-trip), but are **dropped
by binary wire serialization**. Over a real gRPC connection, control
messages arrive unsigned today:

- with the gateway option `strictControlMessageAuth` at its default
  (lenient): unsigned control messages are accepted with a loud
  `UNSIGNED CONTROL MESSAGE ACCEPTED` warning per message;
- with `strictControlMessageAuth: true` (fail-closed): they are refused.

So strict control-message authentication is currently only fully effective
for in-process transports. The signing/verifying machinery itself is
complete and pinned by tests; the gap is purely the wire format.

### Evidence

- Receive-side verification + lenient/strict semantics:
  `packages/cactus-plugin-satp-hermes/src/main/typescript/core/stage-handlers/protocol-message-handler.ts`
  (`verifyControlMessageSignature` reads `senderSignature` off the request
  object, not the proto field).
- Signing senders:
  `packages/cactus-plugin-satp-hermes/src/main/typescript/services/gateway/satp-manager.ts`
  (`rejectTransfer` / `errorTransfer` / `abortTransfer`, via
  `attachSenderSignature` → `signProtoMessage`).
- Discovery + decision record: worklog Round 6, "Proto discovery / wire
  caveat" (the field addition was out of scope there because `generated/`
  and `src/main/proto` were protected paths in that round).

### Proposed fix

1. Add `string sender_signature = N;` (field number per each message's
   current layout) to `RejectMessage`, `ErrorMessage` and
   `SessionAbortMessage` in the SATP v13 protobuf sources.
2. Regenerate bindings (`buf generate`); `generated/` outputs only.
3. Wire both sides: senders copy the attached signature into the proto
   field before transmit; the receiver's
   `verifyControlMessageSignature` reads the field (falling back to the
   out-of-band property for in-process senders during a deprecation
   window).
4. Keep the canonical proto-JSON signing scheme unchanged — only the
   transport location of the signature changes.

### Acceptance criteria

- [ ] A control message signed by `rejectTransfer`/`errorTransfer`/
      `abortTransfer` is received with a non-empty signature over a **real
      gRPC/connect-rpc transport** and verifies against the sender's public
      key (integration test, not in-process).
- [ ] Tampered payload in the proto field path is rejected in both lenient
      and strict modes.
- [ ] Existing in-process round-trip tests still pass (backward
      compatibility with the out-of-band property retained or explicitly
      removed with a documented breaking-change note).

### Worklog pointers

Round 6 (control-RPC auth item, wire caveat subsection); Round 6 "Remaining
risks" item 2(b).

---

## Issue 2 — Verify the local-log window query against a real Postgres instance

**Labels:** `tech-debt`, `packages/cactus-plugin-satp-hermes`, `database`, `postgres`

**Body:**

### Problem

`KnexLocalLogRepository.readLogsNotProofs` (crash-recovery latest-pick) was
rewritten as a standard SQL:2003 window query:

```sql
ROW_NUMBER() OVER (PARTITION BY sessionId
                   ORDER BY timestamp DESC, sequenceNumber DESC, key DESC)
```

filtered to rank 1, replacing a SQLite-only `GROUP BY sessionID` +
bare-columns-with-`MAX(timestamp)` idiom whose bare-column values were
unspecified per the standard. The sibling
`readLogsMoreRecentThanTimestamp` normalizes timestamps **in JavaScript**
(numeric-epoch-ms first, ISO fallback) precisely so no SQL dialect-specific
date handling is needed.

The query shape is portable by construction, but it has only ever been
executed against SQLite (node-sqlite3). Postgres is a supported repository
backend for the gateway; the Postgres half of this work is a **runtime
verification, not a rewrite**.

### Evidence

- Query + documented tiebreak comment:
  `packages/cactus-plugin-satp-hermes/src/main/typescript/database/repository/knex-local-log-repository.ts`
  (`readLogsNotProofs`, comment block documents
  latest-timestamp → highest-sequenceNumber → lexicographically-greatest-key
  total order).
- JS-side normalization: same file (`parseLogTimestampMs`) and interface
  change in `database/repository/interfaces/repository.ts` (cutoff is epoch
  ms; `number | string` accepted).
- 15 unit tests covering the semantics on SQLite:
  `src/test/typescript/unit/crash-recovery/local-log-repository-queries.test.ts`.
- Worklog Round 5, item 3 (risks #5 + #6).

### Acceptance criteria

- [ ] An integration run of the crash-recovery suite (or an equivalent
      dedicated test) against a **real Postgres** instance with
      `localRepository`/`oracleLogRepository` configured for Postgres
      passes: the latest-pick returns exactly one row per session and
      crash detection classifies stale/fresh sessions correctly.
- [ ] The documented tiebreak (same millisecond + same sequence number)
      is shown to be deterministic on Postgres (see also the collation
      question in the same-ms tiebreak issue).
- [ ] Result recorded in this issue (driver versions, Postgres version).

### Worklog pointers

Round 5 item 3; Round 3 "Remaining risks" #5/#6; Round 7 section 3 (e2e
currently runs SQLite in temp dirs).

---

## Issue 3 — E2E coverage for the dockerized gateway image against a real Temporal server

**Labels:** `enhancement`, `packages/cactus-plugin-satp-hermes`, `testing`, `temporal`, `ci`

**Body:**

### Problem

The crash-recovery branch ships and verifies two deployment artifacts
separately, but not together:

1. **The production gateway image** builds and boots healthy (verified:
   `docker build` from
   `packages/cactus-plugin-satp-hermes/satp-hermes-gateway.Dockerfile`,
   ~83 s warm; container reaches `{"status":"AVAILABLE"}` ~5 s after start,
   0 restarts; all branch remediation markers present in the compiled
   bundle inside the image).
2. **The e2e crash-recovery suite**
   (`yarn test:integration:crash-recovery`) runs the full production code
   path in ~87 s on a laptop, but its Temporal dependency is
   `TemporalTestServer` — an **in-process** `@temporalio/testing`
   `TestWorkflowEnvironment`, not a real Temporal deployment.

`cactus-test-tooling` does **not** ship a real-Temporal-server provisioner
(no Docker container option for a Temporal frontend). Consequently the
combination "gateway image + external Temporal frontend" — exactly what the
new `TEMPORAL_ADDRESS`-required startup contract targets — has no automated
coverage.

### Proposed shape

- Add a Temporal server (docker-compose or a `cactus-test-tooling`
  provisioner, e.g. `temporalio/auto-setup` image) alongside the existing
  Besu-all-in-one provisioning.
- Test: start the built gateway image (`SATPGatewayRunner` or plain
  container) with `enableCrashRecovery: true`, `TEMPORAL_ADDRESS` pointed
  at the real server, crash a session, assert recovery converges and
  workflows appear in the real server's namespace.
- Watch out for two knowns:
  - the gateway image binds its servers to container-local loopback
    (pre-existing, not introduced by this branch) — healthchecks must run
    in-container or tests must use a shared network;
  - `src/test/typescript/constants.ts` still pins
    `SATP_DOCKER_IMAGE_NAME`/`_VERSION` to a published `3.0.1-dev` tag —
    the test must either build the local image or the pin must be updated.

### Acceptance criteria

- [ ] A test (or compose-based harness) provisions a real Temporal server
      + Besu + the gateway image and completes one crash-recovery round
      trip through the real frontend.
- [ ] Documented in the ops guide once it exists (the current
      "Scope of the e2e" note in
      `docs/docs/satp-hermes/crash-recovery.md` should be updated).

### Worklog pointers

Round 7 (image build + boot smoke + e2e feasibility verdict); Round 6
"Remaining risks"; Round 2 "E2E status".

---

## Issue 4 — Embedder migration guide + deprecation window for unsigned control traffic

**Labels:** `documentation`, `packages/cactus-plugin-satp-hermes`, `security`, `breaking-change`

**Body:**

### Problem

Control-RPC (Reject/Error/Abort) authentication now exists, but the default
is deliberately **lenient**: unsigned control messages are accepted with a
loud per-message warning
(`*** UNSIGNED CONTROL MESSAGE ACCEPTED (lenient mode) *** ... Set gateway
option strictControlMessageAuth=true ...`). This was a conscious choice —
defaulting to strict would instantly break every embedder/SDK that sends
unsigned control traffic, and (until the proto signature field lands, see
the wire-serialization issue) strict mode would also refuse all control
traffic received over real gRPC, since binary serialization drops the
out-of-band signature.

The result is a migration that has no enforced deadline: lenient mode can
persist indefinitely, and nothing tracks how many deployments still rely on
it.

### Proposal

1. **Migration guide** (extend `docs/docs/satp-hermes/crash-recovery.md`,
   "Embedder migration note"): upgrade senders → watch for the lenient
   warning in logs → flip `strictControlMessageAuth: true`. The ops-guide
   section exists; link it from the main README/docs index and from the
   `strictControlMessageAuth` API docs.
2. **Observability:** add a counter/metric (or document a log-grep recipe)
   for lenient-accepted control messages so operators can prove their fleet
   is signature-clean before flipping.
3. **Deprecation window:** announce a release in which the default flips to
   strict (or in which the unsigned-accept path logs a deprecation-level
   warning), conditional on the proto `senderSignature` field landing first
   so strict-over-wire is actually achievable.
4. **Never-tolerate invariant to keep documented:** a present-but-invalid
   signature is rejected in both modes today; this must not regress during
   any default flip.

### Acceptance criteria

- [ ] Migration guide linked from the gateway configuration docs and the
      option's TSDoc.
- [ ] Metric or documented recipe for counting lenient-accepted control
      messages per gateway.
- [ ] Deprecation-window statement (target release + conditions) recorded
      in an issue/ADR, with the wire-format issue as an explicit
      prerequisite.

### Worklog pointers

Round 6 item 1 (opt-in deviation from the Round-5 proposal and its
rationale); Round 6 "Remaining risks" 2(a); Round 7 section 4
(deployment-docs alignment).

---

## Issue 5 — Same-millisecond tiebreak in the latest-pick query: document collation semantics or guarantee ordering by construction

**Labels:** `tech-debt`, `packages/cactus-plugin-satp-hermes`, `database`, `postgres`

**Body:**

### Problem

The `readLogsNotProofs` latest-pick window query orders by
`timestamp DESC, sequenceNumber DESC, key DESC` so the result is a total
order — one row per session, deterministically. When two rows for a session
share the same millisecond **and** the same sequence number (e.g. a
terminal-state row and a protocol-exec row written in the same
millisecond), the winner is the **lexicographically greatest `key`**.

That final tiebreak is currently resolved by whatever string collation the
database applies to `key`:

- **SQLite** (tested today): `TEXT` comparison is byte-wise (BINARY), so
  the result is deterministic and matches the documented comment.
- **Postgres** (target of the port): ordering depends on the column's
  collation. A locale other than the byte-wise `C` locale can order strings differently from
  SQLite, and ICU *deterministic = false* collations (Postgres ≥ 12) can
  make such ties genuinely non-deterministic at the `key` level.

Behavior stays "one row per session" on any driver (ROW_NUMBER guarantees
that); what can drift between backends is **which** row wins a full tie.
Crash-recovery decisions (e.g. "session reached REJECTED terminal state")
can depend on exactly that pick.

### Options

1. **Document** (cheapest): state in the repository docs + ops guide that
   full-tie resolution is collation-dependent and recommend a
   `C`-collated (or byte-comparable) `key` column on Postgres.
2. **Upgrade to sequence-guaranteed ordering**: add a monotonic insert
   sequence (e.g. BIGSERIAL `insert_order` or a logical clock in the row)
   and make it the final ORDER BY term, removing string comparison from
   the tie path entirely.

Option 2 is the more robust fix; option 1 unblocks the Postgres
verification issue immediately.

### Evidence

- Tiebreak comment: `knex-local-log-repository.ts`
  (`readLogsNotProofs`, "Ordering (documented tiebreak)" block) — the
  comment already documents key-lexicographic resolution as the final term.
- Terminal-state rows are written by the Round-4 persistence mechanism
  (`buildTerminalStateLogEntry`), which is the concrete same-ms collision
  candidate with a protocol-exec row.
- Unit tests pin the SQLite behavior:
  `unit/crash-recovery/local-log-repository-queries.test.ts`.

### Acceptance criteria

- [ ] Either the docs state the collation dependence and the Postgres
      verification issue records the observed behavior under a real
      locale, **or** the schema gains a monotonic ordering column used as
      the final tiebreak.
- [ ] A test pins full-tie resolution (same ms, same sequenceNumber,
      terminal-state row vs exec row) on the primary backend.

### Worklog pointers

Round 5 item 3 (#5 latest-pick); Round 4 (terminal-state persistence —
source of the same-ms rows); Round 3 "Remaining risks" #5.

---

## Issue 6 — Shellcheck/actionlint hygiene for crash-recovery-related scripts and workflows

**Labels:** `ci`, `tech-debt`, `good first issue`

**Body:**

### Verification result (this branch)

The `crash-recovery` branch (rounds 1–7) modified **no shell scripts and no
GitHub workflow files** — the full dirty set is TypeScript sources/tests,
the plugin package.json `test:integration:crash-recovery` script entry (a
JSON string, not a shell file), and markdown. Verified via `git status`
against the branch baseline. So there is **no shellcheck/actionlint cleanup
debt introduced by this branch**.

### Residual action

The branch's operational surface nevertheless leans on shell-adjacent and
workflow tooling that is worth linting once, repo-wide:

- the integration/e2e scripts operators now run
  (`test:integration:crash-recovery` chains through `npx jest` with
  `NODE_OPTIONS` and `--forceExit`; any future wrapper scripts around it
  should be shellcheck-clean from birth);
- the repo's GitHub workflows that will gain the dockerized-Temporal e2e
  (see the dockerized e2e issue) — `actionlint` catches
  expression/timeout/job-dependency mistakes that surface only in CI.

### Acceptance criteria

- [ ] `shellcheck` passes on all `*.sh` under the repo (or the existing
      violations are triaged into a ignore-list with reasons).
- [ ] `actionlint` passes on `.github/workflows/*.yml`.
- [ ] Both are wired into CI (or documented as a manual pre-merge step) so
      the crash-recovery follow-ups inherit a clean baseline.

### Worklog pointers

Round 7 (docker-tests alignment recommendation); round-1..7 git status
verification recorded 2026-09-18 (this draft).
