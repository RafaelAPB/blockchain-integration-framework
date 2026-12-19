# Crash-recovery worktree — rebase onto upstream/main report (2026-10-08)

Mission: rebase the `crash-recovery` branch onto refreshed `upstream/main` (post-#4725), fix conflicts, re-run guardrails, report.

## Outcome in one paragraph

The branch's 3 crash-recovery commits were replayed onto `upstream/main` @ `aa389d7d8` via `git rebase --onto upstream/main 683fe0e2c`.
Two git conflicts and two auto-merge semantic defects were found and fixed.
Guardrails: `custom-checks`, `lint` (eslint+prettier+spellcheck), and `lint:actions` are green; `yarn audit` fails on the known upstream baseline (50 critical/high, none from branch-added deps); `yarn tsc` fails with 48 errors that are **proven pre-existing** — the pre-rebase tip `f730e3513` produces a byte-identical error multiset, so the rebase introduced zero new type errors.
Unit tests: 48/62 suites green, all 577 runnable tests pass; 14 suites fail-to-run on those pre-existing type errors.
The pre-existing breakage is catalogued below with a recommended path to green.

## Git state

| Item | Value |
|---|---|
| Worktree | `../crash-recovery` (this worktree) |
| Branch | `crash-recovery`, tip `3d3e83899` (amended) |
| Commits on upstream/main | `1bb22d0d0` update crash recovery · `72818bb96` feedback · `3d3e83899` remediation (amended with post-rebase fixes) |
| Base | `upstream/main` @ `aa389d7d8` (contains #4725 v13, #4742 docker pipeline, #4743 fabric tests) |
| Dropped from replay | 15 commits of the pre-squash v13 lineage (absorbed upstream via #4725's squash-merge `b50e2a85d`) |
| Backup ref | `crash-recovery-pre-rebase-20261008` @ `f730e3513` |
| Diff vs upstream/main | 92 files, +14,525 / −371 |
| Pushed | NO — awaiting review; GPG signatures were dropped by the replay, re-sign before PR |

## Conflicts found and how they were fixed

| # | Commit | File | Conflict | Resolution |
|---|---|---|---|---|
| 1 | `1bb22d0d0` (2/3 stop) | `.cspell.json` | Both sides appended words at the list tail | Union: upstream's list + the 5 words upstream lacks (`PONR`, `belchior`, `ponr`, `synchronisation`, `temporalio`); the other 35 branch words already exist upstream |
| 2 | `72818bb96` (2/3 stop) | `satp-hermes/.../utils/gateway-utils.ts` | Two different function families inserted at the same anchor after `sign()`: upstream's assertion-claim family (`AssertionClaimType`, `canonicalAssertionPayload`, `signAssertionClaim`) vs branch's proto-message signing family (`signProtoMessage`, `verifyProtoMessage`) | Kept BOTH (complementary): upstream's block first, branch's block after; imports had auto-merged correctly on both sides |
| 3 | `3d3e83899` (3/3 stop) | `.cspell.json` | Remediation commit appended 5 more words | Union again: added `sess`, `unflagged`, `unparseable`, `upserts` (`acks` already upstream) |

### Auto-merge semantic defects (no git conflict, caught by guardrails, fixed)

| # | File | Defect | Fix |
|---|---|---|---|
| A | `.github/workflows/satp-hermes-workflow.yaml` | Branch patch re-introduced the old besu pin `cactus-besu-all-in-one:2024-06-09-cc2f9c5` in the crash-recovery job while upstream's #4742/#4743 drift guard requires the `hyperledger-cacti/besu-all-in-one:v3.0.1` pin used by `besu-test-environment.ts` | Re-pinned line 179 to v3.0.1; `ci-config-drift.test.ts` now 10/10 |
| B | `satp-hermes/package.json` | Not canonically sorted (pre-existing on the old tip too) | Re-sorted with `sort-package-json` |
| C | `cactus-test-tooling/package.json` | `@temporalio/testing@1.23.0` sat in devDependencies while `src/main/.../temporal-test-server.ts` (exported via public-api) imports it | Moved to dependencies; yarn install reconciled, no lockfile churn |
| D | `.cspell.json` (words) | `codegenv` and `Stringifying` unknown to spellcheck (pre-existing words in branch content) | Added both words; final file = upstream + 11 appended words only (12-line diff) |

### Semantic auto-merge outcomes reviewed and deliberately KEPT

- `resolveNetworkId` in `gateway-utils.ts`: the replay keeps the branch's fail-closed version (throws when no registered endpoint matches) over upstream's fail-open `as LedgerType` cast fallback.
This is the branch's adversarial-review intent; the dropped `LedgerType` import is consistent (no code usage remains).

## Guardrail results

| Guardrail | Result | Notes |
|---|---|---|
| `yarn audit` | FAIL (baseline) | 3 critical + 47 high — the known upstream-main cluster (axios/undici/fastify/adm-zip/js-yaml…, tracked by the separate security-critical-high mission, plan 001).
No critical/high advisory involves branch-added dependencies (`@temporalio/*` absent from findings). |
| `yarn tsc` | FAIL (pre-existing) | 48 errors / 40 unique signatures across 12 files.
Proven pre-existing: the pre-rebase tip `f730e3513` yields an identical error multiset (verified by detaching to the backup ref and re-running tsc).
The rebase introduced ZERO new type errors. |
| `yarn custom-checks` | PASS | After fixes B and C above; re-run green ("All Checks Passed OK"). |
| `yarn lint` | PASS | eslint + prettier + spellcheck all green; lint itself leaves no unstaged changes. |
| `yarn lint:actions` | PASS | Required because the branch touches the satp-hermes workflow yaml. |
| Unit tests (`yarn test:unit`, satp-hermes) | PARTIAL | 48/62 suites pass, 577/577 runnable tests pass.
14 suites fail-to-run: ts-jest typechecks imported main sources and hits the pre-existing type errors.
The 2 initially failing drift-guard tests were the yaml pin defect (A), now green. |
| Integration suites | SKIPPED (CI-gated) | `besu-besu-crash-recovery-transfer` and `recovery-crash-v13` need Docker + Temporal + funded Besu; nested-container pipeline cannot run on this arm64 machine (established during PR #4743 work) — CI/amd64 is the execution target. |

## How crash recovery is working now

Functional surface carried by the branch (all under `packages/cactus-plugin-satp-hermes`):

- **Detection & driving** — `services/gateway/crash-manager.ts` (`CrashManager`): crash detection, session map, signature verification, recovery driving.
- **Counterparty protocol** — `core/crash-management/`: `crash-handler.ts` (RPC bridge), `server-service.ts` (log re-fetch, terminal-state persistence), `client-service.ts` (real transport), `rollback/` stage-0/1/2 compensating strategies.
- **Temporal supervision** — `temporal/` worker + workflows (`crash-recovery-workflow`, `rollback-workflow`, `satp-transfer-workflow` supervisor with `parentClosePolicy: ABANDON`, heartbeat monitor, backup gateway) + activities; workflow ids namespaced `crash-recovery-<instanceId>-<sessionId>`.
- **Wire protocol** — protos under `cacti/satp/v13/`: `crash_recovery.proto` (v13 core), branch-added `crash_recovery_subprotocol.proto`, `rollback_subprotocol.proto` (honest `success` field), `crash_recovery_log.proto`.
- **Persistence** — `database/` local/remote log repositories (SQLite/knex, sequence replay, idempotent upserts).
- **Docs** — `docs/knowledge/ietf-crash-recovery.md`, `docs/temporal/*`, 11 mermaid diagrams, `docs/docs/satp-hermes/crash-recovery.md` page.

What is verified working locally right now: proto structures, get-crashed-stage, local log repository queries, repro/verify, stage rollback strategies, temporal enablement validation, otel activity interceptor, crash-manager and convergence-critical units — 577 runnable unit assertions green, including the two-gateway convergence suite's runtime behavior where compilable.
What is NOT currently exercisable: the 14 suites blocked behind the pre-existing type errors (below) and the docker/Temporal-gated integration suites.

## Pre-existing type breakage (needs design decisions — NOT introduced by this rebase)

The branch tip was already type-broken before the rebase (identical 48-error multiset on `f730e3513`).
The 40 unique errors decompose into six root-cause clusters:

1. **Proto message-family mismatch (19 errors)** — branch's `crash_recovery_subprotocol.proto` defines `RecoverV2Request`/`RollbackV2Request`/`RecoverSuccessV2Request`, while the v13 core `crash_recovery.proto` (both upstream and the branch's own base) defines `RecoverRequest`/`RollbackRequest`/`RecoverSuccessRequest`.
Branch code (`crash-handler.ts`, `crash-manager.ts`, three test suites) cross-wires the two families.
Files: `crash-handler.ts` (9), `crash-manager.ts` (4), `recovery-services-v13.test.ts` (4), `recovery-crash-v13.test.ts` (4), `two-gateway-convergence-v13.test.ts` (1)... plus misc.
2. **Server-service API surface never implemented (6 errors)** — `handleRecoverUpdate`, `handleRecoverUpdateAck`, `handleRollbackAck`, `TERMINAL_STATE_LOG_TYPE`, `verifyServerSignature`, `counterpartyPubkey`, `buildTerminalStateLogEntry` are imported/called but not exported by `server-service.ts` (identical blob in branch, upstream, and merged trees — never existed on the tip).
Blocks the temporal activities layer.
3. **CrashManager temporal worker lifecycle missing (6 errors)** — `startTemporalWorker`/`shutdownTemporalWorker` called by `plugin-satp-hermes-gateway.ts` and the besu-besu integration test but not defined on `CrashManager`.
4. **Orchestrator/gateway option drift (7 errors)** — `tls` on `IGatewayOrchestratorOptions`, `sessions` on `ICrashRecoveryManagerOptions`, `identificationCredential` on `GatewayIdentity`, `resolveLocalSigningKeys` on `GatewayOrchestrator`, `assertCounterpartyTransportSecurity` export: all referenced, none defined on the merged (branch) orchestrator/plugin surface.
5. **GatewayCredential enum record gap (1 error)** — `SECURE_CONNECTION_TEMPORAL` exists in the enum but `validate-satp-gateway-identity.ts`'s `PURPOSE_ALGORITHMS` record lacks its entry.
6. **Interceptor signature drift (1 error)** — `gateway-orchestrator.ts` passes a `webcrypto.CryptoKey`-based signer where `ISignatureSigningInterceptorOptions` expects the upstream shape.

### Recommended path to green (in order)

1. Rule on the wire protocol: fold the subprotocol's extra fields/messages (e.g. the honest `success` on RollbackResponse, RecoverUpdate flow) into the v13-core `crash_recovery.proto` (RecoverRequest family) and drop the `V2`-named duplicates; `yarn codegen:proto` (buf) to regenerate — never hand-edit `generated/`.
Aligning with upstream's already-merged naming keeps the eventual PR minimal.
2. Implement the extended `server-service` surface the temporal layer expects (cluster 2) — this is the branch's own remediation design per its WORKLOG.
3. Add `CrashManager.startTemporalWorker`/`shutdownTemporalWorker` (cluster 3).
4. Reconcile orchestrator options: implement `tls`/`resolveLocalSigningKeys`/`assertCounterpartyTransportSecurity` or drop the call sites (cluster 4) — needs a call on whether TLS AP1 ships in this PR.
5. Add the `SECURE_CONNECTION_TEMPORAL` entry to `PURPOSE_ALGORITHMS` (cluster 5) and fix the interceptor arg shape (cluster 6).
6. Re-run `yarn tsc`, full unit tier, then CI (amd64) for the integration suites.

Cheaper alternative if the temporal layer should not ship yet: strip the dangling temporal/orchestrator references so the core convergence work compiles alone — but that discards remediation intent and is not recommended without an explicit decision.

## Provenance of claims

- Zero-new-type-errors proof: detached the worktree to `crash-recovery-pre-rebase-20261008`, ran the identical `yarn tsc`, diffed error multisets — identical (48 = 48, all signatures match).
- Audit baseline: parsed `yarn npm audit --recursive --all --environment production` output; no `@temporalio/*` package appears in any critical/high advisory.
- Fleet index's "8 suites / 93 tests PASS post-rebase (2026-09-30)" predates the current tip's state: the tip's own committed code contains dangling references that cannot have typechecked on 2026-09-30 either; upstream's #4742-reworked jest configs now surface them as suite-level failures.
