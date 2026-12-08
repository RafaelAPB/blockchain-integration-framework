<!-- cSpell:ignore labi injective affordances -->
# Ares Migration Plugin

Status: **reference implementation on a development branch** (`thesis-labi`).
The protocol core is complete and hardened (17 unit suites / 112 tests), and
the plugin exposes an HTTP run lifecycle that is fully drivable with `curl`.
The backing store is in-memory and single-process, and the endpoints are
unprotected by design: this is a demo/development surface, **not a production
deployment**. See [Current limitations](#current-limitations).

- Package: `packages/cactus-plugin-ares-migration`
  (`@hyperledger-cacti/cactus-plugin-ares-migration`, OpenAPI 3.0.3 spec at
  `src/main/json/openapi.json`)
- Specification: the Ares paper (`migrator.tex`: Algorithms 1-3, Invariants
  1-5, Definitions 6-8; `problem-definition.tex`: Properties 1-6, escrow TCB)

## What is Ares?

Ares is a fault-tolerant **blockchain state-migration protocol**: it moves a
set of state entries (the migration *scope*) from a source ledger to a target
ledger under the control of a **consortium committee**, so that the outcome is
correct, deterministic and accountable even when some committee members
crash (or, with a larger committee, behave Byzantine).

The protocol has three phases (Algorithms 1-3 of the paper):

1. **Agreement.** Every committee member signs the digest of the migration
   configuration `cfg` (Invariant 1: the config digest is bound into every
   later artifact). A run only proceeds once an endorsement quorum `Q_e` is
   collected.
2. **Initialization (consolidation).** Each member's *ledger reader* extracts
   a signed, Merkle-proofed **view** of the scoped state at (or below) the
   configured cutoff height. Views that fail the height/root/signature checks
   are rejected with an auditable reason (Invariant 2). Deterministic
   **Merge** over the accepted views produces the consolidated view and its
   digest `c*` (Invariant 3). When honest readers disagree on a key (for
   example, one member reads a private data collection), the merge stops and
   the conflict keys are resolved by quorum-endorsed decision records
   `delta_kappa` (Invariant 4).
3. **Migration.** The endorsed consolidated state is planned into dependency
   layers and **staged in an escrow** on the target ledger, one checkpoint
   digest per layer (Invariant 5). A **single commit transaction** then
   activates the entire staged set atomically (all-or-nothing fairness) and
   the migration is committed.

Every step appends to a per-run trace; on abort (no quorum, merge abort,
escrow discipline violation, ...) the run produces a self-contained
**evidence bundle**. An external **judge** can verify it and compute the
Definition-7 violation predicates (agreement, soundness, completeness,
fairness, checkpoint integrity, endorsement discipline) and the **blame
function beta** — a set of provably faulty members (Definitions 6-8). Correct
members are never blamed: aborts without a quorum are *legal* aborts and the
judge still verifies them.

Per-member progress follows the paper's state machine
(`Idle -> Invited -> Endorsed -> Extracting -> Consolidating -> Migrating ->
Committed`, with `Aborted` reachable from every active phase and returning to
`Idle` once the evidence is recorded).

### Committee sizing

`validateAresConfig` enforces the paper's bounds: a crash-only committee of
`f` tolerated faults needs `n >= 2f+1` members with `Q_e >= f+1`; a Byzantine
committee needs `n >= 3f+1` with `Q_e >= 2f+1`. The 3-member, `f=1`, `Q_e=2`
configuration used in the quickstart below is the paper's crash-only
accountable path.

## Package layout

Ports-first design: real ledgers enter only through adapters of three seams.

| Module (under `src/main/typescript/`) | Responsibility |
|---|---|
| `canonical.ts` | Canonical JSON + keccak256 digests (fail-closed serializer) |
| `crypto.ts` | secp256k1 sign/verify, endorsement quorum evaluation |
| `merkle.ts` | Merkle trees and inclusion proofs (view/state commitments) |
| `ares-cfg.ts` | `AresConfig`, `digestConfig`, quorum validation (Invariant 1) |
| `ledger-reader.ts` | `ILedgerReader` port, view acceptance (Invariant 2) |
| `in-memory-ledger.ts` | In-memory source/target mock ledgers |
| `conflict.ts` | Conflict detection, decision records `delta_kappa` |
| `merge.ts` | Deterministic `mergeViews` (Invariant 3) |
| `target-ledger.ts` | `ITargetLedger` port: escrow stage/commit TCB seam |
| `plan.ts` | Migration plan layers + checkpoint digests (Invariant 5) |
| `state-machine.ts` | Per-member state machine (paper Fig. fig:stages) |
| `judge.ts` | Evidence bundle, judge, blame beta (Definitions 6-8) |
| `run.ts` | `AresMigrationRun`: Algorithms 1-3 orchestration |
| `invariants.ts` | `checkInvariants(runState)` live self-check |
| `ares-run-manager.ts` | Stepwise HTTP run lifecycle + run registry |
| `plugin-ares-migration.ts` | The `IPluginWebService` plugin |
| `web-services/` | One endpoint class per HTTP operation |

## Quickstart

### Embed the plugin in an express app

The plugin is a standard Cacti web-service plugin (same shape as
`cactus-plugin-keychain-memory`). Embedded standalone:

```ts
import express from "express";
import http from "http";
import { PluginAresMigration } from "@hyperledger-cacti/cactus-plugin-ares-migration";

const expressApp = express();
expressApp.use(express.json({ limit: "10mb" }));

const plugin = new PluginAresMigration({
  instanceId: "ares-migration-plugin-1", // ICactusPluginOptions
  logLevel: "INFO",
});
await plugin.registerWebServices(expressApp); // mounts the 8 endpoints

const server = http.createServer(expressApp);
await new Promise((resolve) => server.listen(4000, "127.0.0.1", resolve));
```

### Embed in a Cactus API server

The package exposes `createPluginFactory`, so the API server's standard
plugin-import machinery can instantiate it from a config file:

```json
{
  "plugins": [
    {
      "packageName": "@hyperledger-cacti/cactus-plugin-ares-migration",
      "type": "org.hyperledger.cactus.plugin_import_type.LOCAL",
      "action": "install",
      "options": { "instanceId": "ares-migration-plugin-1" }
    }
  ]
}
```

Because this milestone's endpoints declare `isProtected: false`, the API
server's authorization policy must either exempt them
(`authorizationConfigJson.unprotectedEndpointExemptions` with the pattern
`/api/v1/plugins/@hyperledger-cacti/cactus-plugin-ares-migration/*`) or the
deployment must front the plugin with its own gateway. Enabling JWT-protected
roles is a tracked follow-up (see `plan/ISSUE-DRAFTS.md`).

### Run the 3-member demo

With the plugin listening on `127.0.0.1:4000`, the full happy path (3-member,
`f=1` crash committee, `Q_e = 2`) is eight calls:

```bash
BASE=http://127.0.0.1:4000/api/v1/plugins/@hyperledger-cacti/cactus-plugin-ares-migration

# 1) Create the run: cfg + committee + in-memory source seed (one block).
RUN=$(curl -s -X POST "$BASE/run/initialize" -H 'content-type: application/json' -d '{
  "config": {
    "migrationId": "demo-migration-1",
    "sourceLedgerId": "mock-source",
    "targetLedgerId": "mock-target",
    "committee": ["member-a", "member-b", "member-c"],
    "scope": ["k1", "k2"],
    "cutoffHeight": 1,
    "confirmationBufferDepth": 0,
    "endorsementQuorumSize": 2,
    "adversaryModel": "crash",
    "maxFaults": 1,
    "fidelityLevel": "agg",
    "identityMap": { "alice": "alice-target" },
    "escrowCodeDigest": "escrow-code-digest-v1"
  },
  "source": { "blocks": [ { "state": { "k1": "v1", "k2": "v2" } } ] }
}' | jq -r .runId)
echo "runId=$RUN"

# 2) Agreement (Algorithm 1): collect P = Sig_i(digest(cfg)), Q_e = 2.
curl -s -X POST "$BASE/run/$RUN/endorse" \
  -H 'content-type: application/json' -d '{"round":"config"}' | jq

# 3) Initialization (Algorithm 2): extract/accept 3 views; conflict-free -> Merge + c*.
curl -s -X POST "$BASE/run/$RUN/consolidate" \
  -H 'content-type: application/json' -d '{}' | jq

# 4) Collect P* = Sig_i(c*).
curl -s -X POST "$BASE/run/$RUN/endorse" \
  -H 'content-type: application/json' -d '{"round":"consolidated"}' | jq

# 5) Migration (Algorithm 3) part 1: arm escrow, stage 2 layers, 2 checkpoints.
curl -s -X POST "$BASE/run/$RUN/stage" | jq

# 6) Migration part 2: the single commit transaction; target state activates.
curl -s -X POST "$BASE/run/$RUN/commit" | jq

# 7) Inspect: state machine positions (all Committed), evidence summary, trace.
curl -s "$BASE/run/$RUN" | jq '{stage, phases, summary, targetState}'

# 8) Judge verdict: verifies=true, all predicates true, blame empty.
curl -s -X POST "$BASE/run/$RUN/judge" | jq '{verifies, predicates, blame}'
```

To see conflict handling instead, give one member collection visibility and
seed the collection with a different value for a scoped key:

```json
"members": [
  { "memberId": "member-a" },
  { "memberId": "member-b" },
  { "memberId": "member-byz", "visibility": { "kind": "collection", "name": "coll" } }
]
```

with `"source": { "blocks": [ { "state": { "k1": "v1", "k2": "v2" },
"collections": { "coll": { "k1": "v3" } } } ] }`. Step 3 then returns the
conflict for `k1` and the run parks in stage `decisions-pending`; resolve it
with the decide endpoint (below). To see an accountable abort, repeat any
endorsement round with `{"round":"config","endorserSubset":["member-a"]}`
(fewer than `Q_e` endorsers): the HTTP call returns `409`, the run aborts
with evidence, and the judge then reports `verifies=true` (legal abort) with
an empty blame set.

## HTTP API

Base path:
`/api/v1/plugins/@hyperledger-cacti/cactus-plugin-ares-migration`.

| # | Method | Path | operationId | Protocol step | Stage transition |
|---|---|---|---|---|---|
| 1 | POST | `/run/initialize` | `initializeAresRunV1` | create run, validate cfg, build committee, seed mock source | -> `initialized` |
| 2 | POST | `/run/{runId}/endorse` | `endorseAresRunV1` | Agreement P over digest(cfg) or P* over c* | `initialized`->`agreed` / `consolidated`->`endorsed` |
| 3 | POST | `/run/{runId}/consolidate` | `consolidateAresRunV1` | Algorithm 2: extract/accept views, detect conflicts, Merge | `agreed`->`consolidated` or `decisions-pending` |
| 4 | POST | `/run/{runId}/conflicts/{conflictKey}/decide` | `decideAresConflictV1` | quorum-endorsed decision `delta_kappa` | `decisions-pending`->`consolidated` |
| 5 | POST | `/run/{runId}/stage` | `stageAresRunV1` | Algorithm 3 part 1: arm escrow, stage layers, checkpoints | `endorsed`->`staged` |
| 6 | POST | `/run/{runId}/commit` | `commitAresRunV1` | Algorithm 3 part 2: single commit transaction | `staged`->`committed` |
| 7 | GET | `/run/{runId}` | `getAresRunStatusV1` | stage, phases, digests, summary, trace, blame | any |
| 8 | POST | `/run/{runId}/judge` | `judgeAresRunV1` | judge over the evidence bundle: predicates, blame, recompute | any |

The lifecycle as a state machine:

```
initialized --endorse(config)--> agreed --consolidate--> consolidated
     |                                |            |
     |                                |     (conflicts) -> decisions-pending
     |                                |            |        --decide(last)--> consolidated
     |                                |     merge-abort/coverage abort
     +-- quorum shortfall abort <-----+-- c* shortfall abort
consolidated --endorse(consolidated)--> endorsed --stage--> staged --commit--> committed
(any active stage -- protocol failure --> aborted, evidence-producing, terminal)
```

Every mutating request re-runs `checkInvariants(runState)` as a live
guardrail. Responses carry digests and summaries (not full artifacts);
aborts are always evidence-producing.

The examples below abbreviate digests/signatures (`64 hex chars` /
`128 hex chars` when unabbreviated) and are single-quoted `curl` calls
against the quickstart demo.

### 1. Create a run — `POST /run/initialize`

Request (see the demo in the quickstart for the full body; members default to
generated keys and public visibility):

```bash
curl -s -X POST "$BASE/run/initialize" -H 'content-type: application/json' -d '{
  "config": {
    "migrationId": "demo-migration-1",
    "sourceLedgerId": "mock-source",
    "targetLedgerId": "mock-target",
    "committee": ["member-a", "member-b", "member-c"],
    "scope": ["k1", "k2"],
    "cutoffHeight": 1,
    "confirmationBufferDepth": 0,
    "endorsementQuorumSize": 2,
    "adversaryModel": "crash",
    "maxFaults": 1,
    "fidelityLevel": "agg",
    "identityMap": { "alice": "alice-target" },
    "escrowCodeDigest": "escrow-code-digest-v1"
  },
  "source": { "blocks": [ { "state": { "k1": "v1", "k2": "v2" } } ] }
}'
```

Response `201`:

```json
{
  "runId": "8140b1a0-6f0e-4b6f-9d0a-3f1c2b4a5e67",
  "cfgDigest": "0x5f1c…(64 hex)",
  "committee": ["member-a", "member-b", "member-c"],
  "publicKeyring": { "member-a": "02ab…", "member-b": "03cd…", "member-c": "02ef…" },
  "sourceHeight": 1,
  "stage": "initialized"
}
```

`cfgDigest` is the message every member signs in Agreement. `privateKeyHex`
can be supplied per member for key continuity across restarts (demo
affordance only — keys live server-side in this milestone).

### 2. Endorsement round — `POST /run/{runId}/endorse`

```bash
curl -s -X POST "$BASE/run/$RUN/endorse" \
  -H 'content-type: application/json' -d '{"round":"config"}'
```

Response `200`:

```json
{
  "runId": "8140b1a0-…",
  "round": "config",
  "endorsedDigest": "0x5f1c…(= cfgDigest)",
  "endorsements": [
    { "memberId": "member-a", "signatureHex": "0xa1…(128 hex)" },
    { "memberId": "member-b", "signatureHex": "0xb2…(128 hex)" },
    { "memberId": "member-c", "signatureHex": "0xc3…(128 hex)" }
  ],
  "validEndorsements": 3,
  "quorumSize": 2,
  "stage": "agreed"
}
```

`round: "consolidated"` performs the second round (P* over `c*`,
`consolidated` -> `endorsed`). A subset smaller than `Q_e` (pass
`endorserSubset`) aborts the run with evidence: `409`.

### 3. Consolidate — `POST /run/{runId}/consolidate`

```bash
curl -s -X POST "$BASE/run/$RUN/consolidate" \
  -H 'content-type: application/json' -d '{}'
```

Response `200` (conflict-free case):

```json
{
  "runId": "8140b1a0-…",
  "merged": true,
  "conflicts": [],
  "cStarDigest": "0x9d2e…(64 hex)",
  "acceptedViewCount": 3,
  "rejectedViews": [],
  "stage": "consolidated"
}
```

With reader disagreement, `merged` is `false` and `conflicts` lists the
disputed keys with their accepted candidates, for example:

```json
{
  "merged": false,
  "conflicts": [
    {
      "key": "k1",
      "candidates": [
        { "readerId": "member-a", "value": "v1" },
        { "readerId": "member-byz", "value": "v3" }
      ]
    }
  ],
  "cStarDigest": null,
  "stage": "decisions-pending"
}
```

Optionally pass `injectedViews` (wire-format signed views) to exercise
Byzantine readers; they pass through exactly the same acceptance checks as
extracted views. Rejected views are reported with `readerId` and typed
`reason`.

### 4. Decide a conflict — `POST /run/{runId}/conflicts/{conflictKey}/decide`

```bash
curl -s -X POST "$BASE/run/$RUN/conflicts/k1/decide" \
  -H 'content-type: application/json' -d '{}'
```

Response `200`:

```json
{
  "runId": "8140b1a0-…",
  "conflictKey": "k1",
  "decision": {
    "conflictKey": "k1",
    "chosenReaderId": "member-a",
    "chosenValue": "v1",
    "cfgDigest": "0x5f1c…",
    "digestHex": "0x71aa…(= digest(delta_kappa))"
  },
  "endorsedBy": ["member-a", "member-b", "member-c"],
  "validEndorsements": 3,
  "quorumSize": 2,
  "merged": true,
  "remainingConflicts": [],
  "cStarDigest": "0x9d2e…",
  "stage": "consolidated"
}
```

Omitting the body picks the default proposal (lexicographically smallest
`readerId`); pass `chosenReaderId` + `chosenValue` for an explicit choice.
When the last open conflict is decided, the deterministic Merge runs and the
response carries `c*`. Deciding an unknown conflict key is `404`
(`ARES_CONFLICT_NOT_FOUND`); a second decision for the same key is `409`.

### 5. Stage — `POST /run/{runId}/stage`

```bash
curl -s -X POST "$BASE/run/$RUN/stage"
```

Response `200`:

```json
{
  "runId": "8140b1a0-…",
  "layers": [
    { "index": 0, "layerDigest": "0x11…", "entryCount": 1 },
    { "index": 1, "layerDigest": "0x22…", "entryCount": 1 }
  ],
  "checkpoints": [
    { "index": 0, "layerDigest": "0x11…", "processedPrefixDigest": "0x33…", "recordedBy": "member-a" },
    { "index": 1, "layerDigest": "0x22…", "processedPrefixDigest": "0x44…", "recordedBy": "member-a" }
  ],
  "stagedEntryCount": 2,
  "stage": "staged"
}
```

The escrow is armed, every entry is staged, and one checkpoint digest per
layer is recorded (Invariant 5). Requires stage `endorsed`.

### 6. Commit — `POST /run/{runId}/commit`

```bash
curl -s -X POST "$BASE/run/$RUN/commit"
```

Response `200`:

```json
{
  "runId": "8140b1a0-…",
  "commitRecord": {
    "consolidatedViewDigest": "0x9d2e…(= c*)",
    "endorsedBy": ["member-a", "member-b", "member-c"],
    "finalCheckpoint": "0x44…"
  },
  "finalTargetState": { "k1": "v1", "k2": "v2" },
  "stage": "committed"
}
```

The single commit transaction activates the whole staged set at once
(all-or-nothing); a second commit attempt or any staging after commit fails
with an escrow discipline error (`409`).

### 7. Run status — `GET /run/{runId}`

```bash
curl -s "$BASE/run/$RUN" | jq '{stage, phases, summary, targetState}'
```

Response `200` (abbreviated):

```json
{
  "runId": "8140b1a0-…",
  "stage": "committed",
  "config": { "migrationId": "demo-migration-1", "...": "…" },
  "cfgDigest": "0x5f1c…",
  "phases": { "member-a": "Committed", "member-b": "Committed", "member-c": "Committed" },
  "sourceHeight": 1,
  "cStarDigest": "0x9d2e…",
  "abort": null,
  "summary": {
    "configEndorsements": 3,
    "acceptedViews": 3,
    "rejectedViews": 0,
    "openConflicts": [],
    "endorsedDecisions": 0,
    "failedDecisions": 0,
    "cStarEndorsements": 3,
    "checkpoints": 2,
    "stagedEntries": 2,
    "committed": true,
    "traceEvents": 24
  },
  "trace": [ { "proc": "member-a", "act": "accept", "artifactDigest": "0x…", "detail": "…" } ],
  "targetState": { "k1": "v1", "k2": "v2" }
}
```

Once a run aborted, `abort` carries the phase, typed reason, affected keys,
evidence digest and the judge's blame entries.

### 8. Judge — `POST /run/{runId}/judge`

```bash
curl -s -X POST "$BASE/run/$RUN/judge" | jq '{verifies, predicates, blame}'
```

Response `200`:

```json
{
  "runId": "8140b1a0-…",
  "stage": "committed",
  "verifies": true,
  "predicates": {
    "committed": true,
    "agreement": true,
    "soundness": true,
    "completeness": true,
    "fairness": true,
    "checkpointIntegrity": true,
    "endorsementDiscipline": true
  },
  "blame": [],
  "recompute": {
    "mergeAborted": false,
    "mergeAbortKind": null,
    "mergeAbortKeys": [],
    "expectedCDigest": "0x9d2e…",
    "conflicts": []
  }
}
```

The judge re-verifies the whole evidence bundle from scratch: signatures,
digest bindings, the Merge recompute, the Definition-7 predicates, checkpoint
integrity and endorsement discipline, then computes the blame function beta.
A legally aborted run verifies with `blame: []`; a Byzantine fault (for
example two endorsed decision records for one conflict) yields the exact
blame set.

### Errors

Fail-closed, typed JSON bodies — a rejection is never a crash:

| Status | `errorCode` | Meaning |
|---|---|---|
| 400 | `ARES_VALIDATION_ERROR` | Request failed fail-closed validation (unknown fields, hex/length/enum checks, invalid cfg) |
| 404 | `ARES_RUN_NOT_FOUND` / `ARES_CONFLICT_NOT_FOUND` | Unknown run or conflict identifier |
| 409 | `ARES_PROTOCOL_STATE_ERROR` | Request contradicts the protocol state (wrong stage, run aborted, quorum shortfall, double commit/decision) |
| 500 | (sanitized) | Unexpected internal error, no stack trace leaked |

```json
{ "statusCode": 409, "errorCode": "ARES_PROTOCOL_STATE_ERROR", "message": "…", "details": ["…"] }
```

## Configuration reference (`AresConfig`)

All fields are required; the config is validated (`validateAresConfig`) and
its digest is bound into every signed artifact of the run (Invariant 1).

| Field | Type | Meaning |
|---|---|---|
| `migrationId` | string | Unique migration identifier |
| `sourceLedgerId` / `targetLedgerId` | string | Ledger identifiers |
| `committee` | string[] | Consortium members `M`, pairwise distinct |
| `scope` | string[] | Source state keys `K` to migrate |
| `cutoffHeight` | integer | Views must be anchored at or below this height |
| `confirmationBufferDepth` | integer | Extra depth before a height counts as final |
| `endorsementQuorumSize` | integer | `Q_e`, validated against `adversaryModel`/`maxFaults` |
| `adversaryModel` | `crash` \| `byzantine` | Fault model (byzantine requires `n >= 3f+1`, `Q_e >= 2f+1`; crash `n >= 2f+1`, `Q_e >= f+1`) |
| `maxFaults` | integer | `f` |
| `fidelityLevel` | `agg` \| `hist` | Aggregated state or full history (`hist` needs a replay-capable reader; the mock plan supports `agg` only) |
| `identityMap` | object | Injective source-user -> target-user identity map |
| `escrowCodeDigest` | string | Digest of the migration-escrow contract bound in the config (mocked in this milestone) |

## Current limitations

First-milestone scope: the protocol core is complete and hardened, but the
deployment surface is deliberately in-memory. All items below are tracked in
`plan/ISSUE-DRAFTS.md` and `plan/IMPLEMENTATION-ROADMAP.md` (§4 and §8.6).

| Area | Status | Follow-up issue |
|---|---|---|
| Ledgers | Mock in-memory source/target; escrow discipline enforced in memory, not by contract bytecode | Besu/EVM LedgerReader adapters; real escrow contract (P1) |
| Process model | Single Node process; quorum collection assembles endorsement offers in-process; no networking/timeouts | Cross-process quorum messaging (P2) |
| Persistence | Runs live in a `Map`; they vanish with the process; no resume-from-checkpoint across restarts | Postgres run/log persistence (P2) |
| Authorization/TLS | Endpoints declare `isProtected: false`; `privateKeyHex` and `endorserSubset` are demo affordances exposed by design | Auth/TLS on the API surface (P1) |
| Fidelity | `fidelityLevel: "hist"` throws; only final state is kept; off-chain `Referenced(k)` pointers not modelled | `hist` fidelity / reader adapters (P2) |
| Scale | Multi-run scale bounded by memory; no run GC/TTL (`clear()`/`shutdown()` dispose everything) | Run GC/TTL (P3) |
| SDKs | OpenAPI 3.0.3 spec served via `getOpenApiSpec()`; no generated clients | OpenAPI SDK/client generation (P2) |
| Root build | Package builds with its own scripts; the root `tsconfig.json` `references` array does not include it yet | Root tsconfig reference (P2) |

## Verification

```bash
nvm use 20.20
corepack yarn install                        # repo root (links the workspace)
cd packages/cactus-plugin-ares-migration
corepack yarn test:unit                      # 17 suites, 112 tests
corepack yarn lint:ci                        # eslint: 0 problems
corepack yarn build                          # tsc --build
```

The test suite includes scenario tests (happy path, conflict resolution,
abort/no-quorum, Byzantine blame, cfg binding), hardening suites (canonical,
crypto, merge, judge, run, escrow, Merkle, web-service), and seeded fuzz
properties (order-independence, hostile artifacts, quorum ground truth).

## Provenance and traceability

- The protocol, its algorithms, invariants, definitions and the escrow TCB
  are specified in the Ares paper (repository
  `PAPER_Blockchain_migrator`, branch `protocol-pivot`; sections
  `migrator.tex` and `problem-definition.tex`).
- **Appendix B ("Implementation Traceability")** of the paper maps every
  construct to its implementing export and verifying test; the same mapping,
  maintained with the code, is table §2 of
  `plan/IMPLEMENTATION-ROADMAP.md` in the repository root of this branch.
- Roadmap and round-by-round worklog: `plan/IMPLEMENTATION-ROADMAP.md`.
  Upstream-ready follow-up work items: `plan/ISSUE-DRAFTS.md`.

The stepwise HTTP lifecycle follows the same house pattern as the other Cacti
web-service plugins; for comparison, see the
[SATP Hermes documentation](../../satp-hermes/index.md) and the package
README pattern under *Technical reference -> Packages*.
