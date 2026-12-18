# `@hyperledger-cacti/cactus-plugin-ares-migration` <!-- omit in toc -->

## Overview

Ares migrates the state of a source blockchain to a target blockchain through a committee of members, of which a quorum must be correct.
The members read the source at a cut-off height, consolidate what they read into one view, and endorse it.
They stage the view in an escrow on the target, approve it, and commit it; the source is then closed for writes.
The verifier checks signed records against independent source and target
observations. It names a member only when the evidence attributes the
violation to that member; silence alone does not establish blame.

This package holds the reference implementation: the protocol core in TypeScript, a Cacti plugin that runs it, the escrow in Solidity and as Fabric chaincode, adapters for the ledgers, and an evaluation harness.

### How Ares uses BUNGEE

| Layer | Responsibility |
|---|---|
| Reused from [BUNGEE Hermes](../cactus-plugin-bungee-hermes/README.md) | A `Snapshot` identifies the participant and contains `State` bins. Ares projects each in-scope bin by its identifier and reads its latest value with `State.getValue()`. Existing BUNGEE views expose the same input through `View.getSnapshot()`. |
| Added by Ares | `signBungeeSnapshot` takes an independently height-pinned snapshot, the source root, and a per-key opening. It checks the source, participant, cut-off, domain policy and proofs before signing a configuration-bound header. Native readers use the same path. A reference carries a commitment and locator instead of plaintext. |
| Independent of BUNGEE | Agreement, closure and availability of openings, deterministic consolidation and coverage, plan generation, the migration escrow and the public verifier. BUNGEE's privacy/merge policies, HTTP endpoints and connector strategies are not protocol steps. |

BUNGEE's time interval is not a block height. A connector-produced snapshot
can be used only if its caller can establish the cut-off height and supply
openings against the source commitment for that height. Neither a BUNGEE
signature nor its Merkle root over proof metadata is such an opening.
Native KV readers supply no transaction history; they do not synthesize one.

For example, a consumer with a height-pinned BUNGEE view can pass
`view.getSnapshot()` as `snapshot` to `signBungeeSnapshot`. The other inputs
are the source ledger ID, cut-off height, independently obtained state root,
and `openingFor(key)`, which supplies an Ares inclusion path or notarization.
For a referenced domain, the snapshot must already contain the value
commitment rather than the private value. The resulting signed header and
its opening are separate artifacts; transport never publishes the snapshot
itself to the public log.

An explicit migration application names `application.contracts` and
`application.domains` (non-empty arrays of distinct identifiers). Each scoped
key is `<domain>/<local-key>`; the domain cannot contain a slash. For example,
`referencePolicy: { records: "referenced" }` references every scoped key in
`records`; other domains default to `"migrated"`. Without an application or
policy, existing key strings remain opaque and all scoped values migrate.

A referenced bin contains `merkleValueHash(sourceValue)` rather than plaintext.
Its `kind: "reference"` and `pointer` (a locator for the source ledger, cut-off
and qualified key) are authenticated by the signed view and retained in `c*`.
The opening proves existence, not future availability of the value. Only
migrated bins get target transactions. A complete **all-reference** scope can
consolidate but fails planning explicitly: the escrow cannot stage an empty plan.

**Target Audience:**
- [x] Developers
- [x] Researchers

## Table of Contents <!-- omit in toc -->

- [1. What the package holds](#1-what-the-package-holds)
- [2. Prerequisites](#2-prerequisites)
- [3. Building](#3-building)
- [4. Demos](#4-demos)
- [5. Tests](#5-tests)
- [6. Evaluation cells](#6-evaluation-cells)
- [7. The operation log](#7-the-operation-log)
- [8. Migration granularity](#8-migration-granularity)
- [9. Migratable contracts](#9-migratable-contracts)
- [10. Using the core as a library](#10-using-the-core-as-a-library)
- [11. Known limits](#11-known-limits)
- [12. Running a campaign](#12-running-a-campaign)
- [13. The campaign from one command](#13-the-campaign-from-one-command)
- [14. Chains and their RPC endpoints](#14-chains-and-their-rpc-endpoints)
- [15. Reproducing the evaluation](#15-reproducing-the-evaluation)

## 1. What the package holds

The paths below are relative to `src/main/typescript/`. Library consumers
should import from `@hyperledger-cacti/cactus-plugin-ares-migration`, not
from an internal module path.

| Provider | Component | Package paths |
|---|---|---|
| Ares | Engine (views; plan) | `views/`, `migration/` |
| Ares | Ares plugin, with orchestrator `AresMigrationRun` | `plugin-ares-migration.ts`, `protocol/` |
| Ares | Verifier (blame) | `evidence/` |
| Ares | EVM client (JSON-RPC) | `ledgers/evm/` |
| Ares | Migrator, `AresEscrow`, read through `IMigratedState` | `contracts/AresEscrow.sol`, `contracts/IMigratedState.sol`, and `chaincode/ares-kv/` on Fabric |
| Hyperledger Cacti | BUNGEE view model | Projected by `views/bungee-view.ts` |
| Hyperledger Cacti | Ledger connectors (Besu; Fabric) | Reached through the facades of `ledgers/besu/` and `ledgers/fabric/` |
| Evaluation | Evaluation harness, `AresPlainStore` baseline, and evaluation ledgers | `src/test/typescript/experiments/`, `contracts/AresPlainStore.sol`, `ledgers/besu/simulated-besu-ledger.ts`, `ledgers/fabric/simulated-fabric-ledger.ts`, `src/test/typescript/utils/local-evm-node.ts` |
| User application | Source contracts implementing `IMigratable` and target applications reading `IMigratedState` | Sample contracts `AresMigrationToken`, `AresKVStore`, and `AresMigratedToken` |

The plan-generator and simulated-escrow pins identify an exact build, including
its implementation files. Use the pins from the build that will run the
migration; pins from before the module move are not interchangeable.

| Test and evaluation paths (relative to the package root) | Content |
|---|---|
| `src/test/typescript/unit/` | Fast unit suites covering the protocol core, escrow rules, public verifier, BUNGEE projection, chains, chaincode parity and plugin lifecycle. |
| `src/test/typescript/integration/` | Integration suites against a local EVM node (`anvil`) and the optional Besu all-in-one container. |
| `src/test/typescript/experiments/` | Evaluation cell suites, scenario builders (`scenarios/`), reporter/CSV/fault/manifest utilities (`utils/`), and the campaign orchestrator (`eval-campaign/`). |
| `src/test/typescript/demo/` | Runnable end-to-end migration transcripts (`yarn demo:*`). |
| `src/test/solidity/` | Foundry suites for the Solidity escrow, Merkle tree and gas accounting. |
| `scripts/eval/`, `scripts/eval-bun/` | Unified Bun campaign CLI (`eval.ts`), chunk runner, CSV post-processing, OLS extrapolation, and `aresfig/` figure and table renderers. |

## 2. Prerequisites

- Node.js 24 or newer and Yarn 4. Use Node.js 24.22.1 for reproducible
  campaign runs ([Section 13](#13-the-campaign-from-one-command)).
- Foundry, for the Solidity suites, the compiled contracts and the suites that run on a local node: `forge` and `anvil` must be on the `PATH`.
- No Docker required on the host when tools are installed locally.
  The simulated facades need none, the one suite that needs a Besu image skips itself when the image is absent, and `eval-runner.Dockerfile` packages the full campaign toolchain for containerized runs ([Section 13](#13-the-campaign-from-one-command)).
- Bun, for the command of the campaign alone ([Section 13](#13-the-campaign-from-one-command)): `bun` on the `PATH`.
  The cells run with Node, as every suite does.

## 3. Building

```bash
# once, at the root of the repository: install the workspaces
yarn install
# then enter the package
cd packages/cactus-plugin-ares-migration
# compile the TypeScript of the package into dist/
yarn build
# compile the Solidity contracts with Foundry, into dist/foundry/
yarn build:contracts
```

## 4. Demos

Three demos run one migration in one process, over the simulated facades, and print a transcript.
The three-member demo committee requires all three endorsements.
The exit code is 0 when the run ends in a clean commit.

```bash
# the SATP oracle (records and a nonce) from Besu to Fabric
yarn demo:besu-to-fabric
# the oracle from Fabric to Besu; the target meters gas
yarn demo:fabric-to-besu
# migration tokens, ERC-20 contracts that implement IMigrationCapable, from Besu to Fabric
yarn demo:token-besu-to-fabric
```

The transcript of the token demo, shortened:

```text
=== Ares demo: migrating migration tokens (besu→fabric; simulated ledgers) ===
committee n=3 Q_e=3; scope 10 balances across 1 token(s), 10 holders each; granularity packed
token           : ares-token at 0x98be…b97, 10 holder(s), snapshot at height 11
P (cfg)         : M1, M2, M3
c*              : 21b9f15d5917500da8c972a2062ccc9d7e2fa9f22c286a6e65dc0f6b81ded47d
P* (c*)         : M1, M2, M3 (Q_e=3 met)
d*              : 43dd360ecafcf0e778f3b8622c46f0551559f3bbb945a0d2561db259829ca335
E_d (d*)        : M1, M2, M3 (Q_e=3 met)
staged          : 10 transactions (1 tx and 1 checkpoint each), 3 approval(s) (1 tx each), then 1 commit tx
approvals       : M1, M2, M3 (3 on the escrow, Q_e=3 met)
activationCount : 1
final state     : 10 keys, matches identity-mapped source scope: true
burn-on-source  : namespace ares-token frozen=true tx=tx-00000011-decommission furtherWriteRefused=true
judge           : verifies=true blamed=0 (clean=true)
operations      : 145 (escrow-call 72, escrow-receipt 17, checkpoint-recorded 10, …)
escrow gas      : prepare: 3 tx, no gas metered; stage: 10 tx, no gas metered; …; total not metered
=== demo result: CLEAN COMMIT ===
```

The lines `operations` and `escrow gas` come from the operation log of the run ([Section 7](#7-the-operation-log)).
The Fabric chaincode meters no gas, so the demo says so; the Fabric to Besu demo prints the gas of each entry point and its total.
For a protocol run, `endorsementQuorumSize` must equal `ceil((2n + 1) / 3)`, where `n` is the committee size. Both smaller and larger values are rejected. A stand-alone escrow can still be deployed with any quorum from one through its committee size.

## 5. Tests

```bash
# fast protocol, escrow, verifier, chain and plugin unit suites (Node only)
yarn test:unit
# Solidity escrow, tree and gas suites (forge test)
yarn test:solidity
# integration suites on a local EVM node (anvil) and optional Besu container
yarn build:contracts && yarn test:integration
# opt-in evaluation cells and campaign/renderer suites
yarn build:contracts && yarn test:experiments
```

Evaluation cells and campaign harness suites live under
`src/test/typescript/experiments/` (`jest.config-experiments.js`) so `yarn test:unit`
and `yarn test:integration` stay focused on protocol and adapter verification.
The Besu container suite skips itself when the image is absent.

Cacti's root TypeScript build includes Ares. The affected-package CI job
uses Node.js 24 and runs lint, Solidity tests, unit tests, and integration
tests on simulated ledgers and Anvil. The Docker-backed Besu suite and the
experiment suites (`yarn test:experiments`) are opt-in and excluded from fast PR CI.

Jest writes a separate `reports/junit/ares-<tier>-<commit>-<tree>-<coverage>-*.xml`
for each invocation. The suite name records the same provenance. `whole-tier`
requires every suite in the tier exactly once, no test-name filter, and no skipped or
pending tests. A `partial` run, including an explicit Docker exclusion, is
not a whole-tier count. For a release, require an unchanged clean revision
and check the XML for failures. Record the Foundry summary and any
Docker exclusion separately. Neither an earlier report nor a commit message
certifies counts for a later revision.

The Foundry gas suite measures the call and adds transaction overhead
separately. Use the package's Foundry configuration rather than `--isolate`,
which would add overhead to the calls themselves.

The Fabric chaincode is compiled by the unit suite `ares-chaincode-escrow.test.ts`, against declarations of the Fabric libraries it uses (`src/test/typescript/chaincode/libraries.d.ts`), and runs the rules of the core.
The hashing and the tree of the chaincode run against the library the plugin installs (`ares-chaincode-hashing.test.ts`).
To build the chaincode for a network, install its dependencies in `src/main/typescript/chaincode/ares-kv/chaincode-typescript` and run `yarn build` in that directory.

## 6. Evaluation cells

A cell is one configuration of a migration, measured over a number of runs.
Each run builds a fresh scenario, executes the migration, times it, and checks it on its post-conditions.
The invariant guardrail runs in one twin run per cell, outside every timed run.
The report carries the statistics of the measured runs: the median of every figure, its 95% interval by order statistics, and its coefficient of variation.

A cell is set through environment variables:

| Variable | Meaning | Default |
|---|---|---|
| `ASSET` | `oracle`: the SATP oracle, records and a nonce; `token`: migration tokens | `oracle` |
| `HOLDERS` | Balances per token contract; the token only | `10` |
| `KEYS` | Records of the oracle; counts nothing for the token | `10` (`0` for the token) |
| `CONTRACTS` | Contracts on the source | `1` |
| `N`, `QUORUM` | Committee size and required endorsement quorum | `1`, `ceil((2N + 1) / 3)` |
| `RUNS`, `WARMUP` | Measured runs, and warm-up runs that are discarded | `1`, `0` |
| `SEED` | Seed of the order in which the runs execute | `1` |
| `CONFLICTS` | Fabricated views, which acceptance rejects | `0` |
| `ABORT_AT` | `agree` or `consolidation`: the run is meant to abort there | off |
| `FAULT` | A violation of the catalogue (`src/test/typescript/experiments/utils/eval-faults.ts`), by its id, such as `fabricated-value`, `withheld-signature` or `withheld-signature/on-d-star`; every run of the cell is built with it, on the last members of the committee | off |
| `FAULTY_MEMBERS` | Members at fault: `1` through `n-Q`. Only `withheld-signature/on-c-star` also accepts 2 at `(n,Q)=(4,3)`, or 3 and 4 at `(7,5)`. These omissions leave too few endorsements to proceed. | `1` |
| `WAIT_S` | The bounded wait of a run under a fault, in seconds: the budget of a call to a ledger port and of a round | the default budget of a call, ten minutes |
| `GRANULARITY` | What the escrow stores for each entry ([Section 8](#8-migration-granularity)): `packed`, `digest` or `packed-digest` | `packed` |
| `LEDGER` | Real ledger pair: `evm-evm` (`EVM–EVM`), `evm-fabric` (`EVM–Fabric`), `fabric-evm` (`Fabric–EVM`), or `fabric-fabric` (`Fabric–Fabric`) | `evm-fabric` |

Across all reports, CSVs, figures, and tables, **EVM** always denotes Foundry `anvil` `1.5.1` in Docker (`ghcr.io/foundry-rs/foundry:v1.5.1@sha256:3a70bfa9bd2c732a767bb60d12c8770b40e8f9b6cca28efc4b12b1be81c7f28e`, explicit `--cpus` and `--memory` caps, `--cache-path` on container `tmpfs`, reset via `anvil_reset` between runs), and **Fabric** always denotes `FabricTestLedgerV1` (`ghcr.io/hyperledger-cacti/cactus-fabric2-all-in-one:v2.1.0`, Hyperledger Fabric `2.5.6`, 1 org `Org1MSP`, 1 peer, 1 orderer, LevelDB, `cryptogen` X.509 identities without CA, quiet container logs, and single multi-tenant `ares-kv` deployment per block via `PluginLedgerConnectorFabric`).

A cell runs one fault: `FAULT` beside `CONFLICTS` or `ABORT_AT` is refused, since each of the three injects a fault of its own, and so is `WAIT_S` without `FAULT`.
A cell that names a violation sets neither `CONFLICTS` nor `ABORT_AT`.
The wait takes a hand in two faults alone, the delayed transaction and the silent view.
The members at fault are the last of the committee. Every member is reached
unless the round deadline expires. Silence is recorded as absence, not blame.
The deployment uses the returned target bindings. A member can return a binding and still fail to endorse the configuration; it then has no role in the subsequent rounds of this run.

The token asset (`AresMigrationToken`) runs on EVM-source pairs (`evm-evm` and `evm-fabric`); the `oracle` asset runs across all four pairs (`evm-evm`, `evm-fabric`, `fabric-evm`, `fabric-fabric`).

```bash
# an oracle cell on EVM–Fabric: 100 records in four contracts, three members, ten measured runs after one warm-up
LEDGER=evm-fabric KEYS=100 CONTRACTS=4 N=3 QUORUM=3 RUNS=10 WARMUP=1 \
  yarn exec jest src/test/typescript/experiments/ares-eval-besu-to-fabric.test.ts \
    --config=jest.config-experiments.js --runInBand
# a token cell on EVM–EVM: two tokens of 100 holders
LEDGER=evm-evm ASSET=token HOLDERS=100 CONTRACTS=2 N=3 QUORUM=3 RUNS=10 WARMUP=1 \
  yarn exec jest src/test/typescript/experiments/ares-eval-besu-to-fabric.test.ts \
    --config=jest.config-experiments.js --runInBand
# the oracle on Fabric–EVM, where the EVM target meters gas
LEDGER=fabric-evm KEYS=100 N=3 QUORUM=3 RUNS=10 WARMUP=1 \
  yarn exec jest src/test/typescript/experiments/ares-eval-fabric-to-besu.test.ts \
    --config=jest.config-experiments.js --runInBand
```

Each cell writes three files under `local/reports/eval/` at the root of the repository, named `<ledger-pair>[-token-H<holders>]-K<keys>-C<contracts>-N<n>-Q<quorum>[-<granularity>][-bs<batchSize>][-wc<callers>][-dup][-vc-<viewCheck>][-mp[-delay-<ms>ms]][-D<conflicts>][-abort-<phase>][-<fault>-F<members at fault>[-wait-<seconds>s]]`: every report stem begins with its unambiguous ledger pair (`evm-evm`, `evm-fabric`, `fabric-evm`, or `fabric-fabric`), and the granularity is part of the name when a level other than `packed` is given.

- `<name>.json`, the report: `meta` (the variables, the runs, the order of the sweep, the guardrail, the name of the operation log), `runs` (one entry per measured run: the latency of each phase, the calls to the ledgers, the throughputs, the costs, the sizes of the artifacts, the verifier, the rounds of endorsements, the post-conditions, the operations counted by kind, the claims of the users at packed digest and what they cost, the single-operator baseline of a cell on the node, and what the run showed of its fault under `fault`), `statistics`, `median`, `guardrail` and `notes`.
- `<name>.operations.jsonl`, the operation log of every run of the cell, the warm-up runs included ([Section 7](#7-the-operation-log)).
- `<name>.manifest.json`: what the report was measured on, and how, with one entry per run, the warm-up runs included ([Section 12](#12-running-a-campaign)).

The same cells run without environment variables through `runEvalCell` in `src/test/typescript/experiments/utils/eval-reporter.ts`, which takes the cell configuration as a typed object.

## 7. The operation log

Ledger time limits belong in `config.budgets`, not in run options. Set
`portCallMs`, `roundMs`, or `stagingMs` to an integer from 1 to 2,147,483,647
milliseconds. Each omitted limit defaults to 600,000 ms. `digestConfig` signs
all three effective values, so signatures made before budget binding must be
regenerated. A source reader waits until the observed tip is at least
`cutoffHeight + confirmationBufferDepth`, then reads **at the cut-off**, not at
the tip. Waiting uses the smaller of one call's limit and the remaining
extraction-round budget. Mock ledgers must actually advance; time alone never
confirms a block.

A run logs one operation for everything it does, in the order it does it: every event it emits and every call it makes to a ledger.
The log is one JSON value per line, in this order of keys: `{ seq, timestamp, run, kind, … }`.
`seq` counts the operations of the run from 1, `timestamp` is in milliseconds since the epoch, and `run` is the name of the run, which tells the runs of a sweep apart.
Durations are in milliseconds, to the microsecond.

| `kind` | What the line carries |
|---|---|
| The events of the run: `phase-started`, `phase-finished`, `view-accepted`, `view-rejected`, `conflict-resolved`, `plan-endorsed`, `member-prepared`, `escrow-prepared`, `layer-staged`, `batch-staged`, `checkpoint-recorded`, `member-approved`, `member-absent`, `commit-recorded`, `aborted` | The fields of the event; an artifact is told by what identifies it, never carried whole. `member-absent` carries `round` (`extraction`, `prepare` or `approval`), `memberId` and the `budgetMs` the call of the member was given. |
| `escrow-call`, `reader-call`, `anchor-call` | `method`, `member` (the member the call is in the name of, or `null`), `durationMs`, and `outcome`: `answered`, `refused` (with the violation under `refusal`), `expired` or `failed` (with the message under `failure`). `evidence` is `true` of the two reads that assemble the evidence at the end of the run. |
| `late-answer` | The answer of a call the run gave up at its budget, when it comes after: `method`, `member`, `durationMs`, and `outcome`: `answered`, `refused` (with the violation under `refusal`) or `failed` (with the message under `failure`). It changes nothing. |
| `escrow-receipt` | A transaction of the escrow, when the ledger reads its receipt: `entryPoint`, `transactionHash`, `status` (`mined` or `reverted`), `gasUsed` where the ledger meters gas, and `receiptMs`, from the send to the read. |

Historical log excerpt from a Fabric-to-Besu oracle cell (the former `N3-Q2` configuration is no longer valid):

```text
{"seq":1,"timestamp":1796412771205,"run":"fabric-to-besu-K100-C1-N3-Q2/run-2","kind":"phase-started","phase":"agreement"}
{"seq":4,"timestamp":1796412771229,"run":"fabric-to-besu-K100-C1-N3-Q2/run-2","kind":"reader-call","method":"extractView","member":"M1","durationMs":22.015,"outcome":"answered"}
{"seq":38,"timestamp":1796412771382,"run":"fabric-to-besu-K100-C1-N3-Q2/run-2","kind":"escrow-receipt","entryPoint":"stage","transactionHash":"tx-00000003-stage","status":"mined","gasUsed":72728}
{"seq":39,"timestamp":1796412771382,"run":"fabric-to-besu-K100-C1-N3-Q2/run-2","kind":"escrow-call","method":"stage","member":null,"durationMs":0.473,"outcome":"answered"}
{"seq":584,"timestamp":1796412771442,"run":"fabric-to-besu-K100-C1-N3-Q2/run-2","kind":"anchor-call","method":"decommission","member":null,"durationMs":0.327,"outcome":"answered"}
```

The run keeps no file.
It takes a sink, `operationLog` in its options, as it takes `invariantObserver`; the evaluation driver writes the lines of a cell to its `.operations.jsonl` file, and `inMemoryOperationLog()` keeps them for a transcript or a test.
On a node, staging is sent without waiting for its receipts, so the line of a `stage` call comes first and its receipt when the ledger reads it.
A call that outlives its budget is logged `expired` when the run gives it up, with the budget it was given; its member is recorded absent of its round, and the round goes on.
No call is made on a budget that is spent: the round, or the run, ends on its budget instead.

## 8. Migration granularity

On the EVM escrow (`AresEscrow`), only bound member accounts can call `prepare` and
`approve`. Any account can call `storeBatch`, `commit` (while `block.number <= globalTimeout`),
and `claim` (after commit at `packed-digest`): the tuple must match what the quorum prepared
and each aligned batch must prove membership in `P_root` (`dStar`).
Final reads are gated by commit; the diagnostic staged-content getters are
not confidential and remain a deviation from the paper.

The configuration names what the escrow stores for each plan entry under `migrationGranularity`,
and how many plan entries a batch holds at most under `batchSize` (a power of two, `16` by default).

| Level | Stored for each plan entry | Entry points |
|---|---|---|
| `packed` (the default) | The key and the value, stored in aligned batches up to `batchSize`. | `storeBatch` |
| `digest` | The key identifier and the 32-byte leaf digest, stored in aligned batches up to `batchSize`. | `storeBatch` |
| `packed-digest` | One staged mark per leaf during the run; the user writes `(key, value)` after commit. | `storeBatch`, `claim` |
| `full` | The whole history. Refused: no history is replayed. | none |

An aligned batch starts at a multiple of its power-of-two size and holds at most `batchSize` plan entries.
At `packed` and `digest` a batch carries the body of each of its plan entries (with the value at `packed` and the digest of the value at `digest`); the escrow hashes each body and checks that the leaves build the subtree root verified against `P_root`.
At `packed-digest` the batch carries its subtree root and sibling path only, and users call `claim` after commit.
Use `node -r ts-node/register/transpile-only scripts/eval/plan-batches.ts` to inspect calldata bytes, estimated gas, and the largest fitting `batchSize` under target block gas limits and EIP-7825 (`16,777,216` gas).

## 9. Migratable contracts

### 9.1 The source: implementing `IMigratable`

A contract on the source takes part in a migration by implementing `IMigratable` (`IMigrationCapable` is retained as a compatibility alias), as illustrated by the sample contracts `AresMigrationToken` and `AresKVStore`:

```solidity
error WriteWhileFrozen();
error WriteAfterDecommission();

interface IMigratable {
    event Frozen(uint64 height);
    event Unfrozen(uint64 height);
    event SnapshotTaken(bytes32 indexed root, uint256 entryCount, uint64 height);
    event Decommissioned(uint64 height);
    function freeze() external;
    function unfreeze() external;
    function freezeHeight() external view returns (uint64);
    function isFrozen() external view returns (bool);
    function snapshot() external returns (bytes32 root, uint256 entryCount);
    function snapshotState() external view returns (bytes32 root, uint256 entryCount, uint64 height);
    function decommission() external;
    function isDecommissioned() external view returns (bool);
}
```

- `snapshot()` commits the Merkle root and count of the contract's entries at the transaction height; readers extract the entries (`getAll()`) at the cut-off height against `snapshotState()`.
- `freeze()` and `unfreeze()` pause (`WriteWhileFrozen()`) and resume user writes around a migration; `AresMigrationRun` itself never freezes the source, and lifts a deployment's freeze only once `globalTimeout` (`δ_G`) has passed without a commit.
- `decommission()` (`decommissionSource`, Protocol 3 step 3.9) closes the source contract permanently after the commit record is published, verified by a probe write that reverts (`WriteAfterDecommission()` / `NamespaceMigrated()`).

### 9.2 The target: reading `IMigratedState`

After `commit()`, `AresEscrow` serves the migrated table through the read-only interface `IMigratedState` (mirrored on Fabric by `FinalGet`, `FinalHas`, and `FinalVerify` on `AresKV`):

```solidity
interface IMigratedState {
    function isCommitted() external view returns (bool);
    function granularity() external view returns (uint8);
    function commitRecord()
        external
        view
        returns (bytes32 cStar, bytes32 dStar, address[] memory approvers, uint256 transactionCount);
    function finalGet(bytes calldata key) external view returns (bytes memory);
    function finalHas(bytes calldata key) external view returns (bool);
    function finalVerify(bytes calldata key, uint32 layer, bytes calldata value) external view returns (bool);
}
```

`AresMigratedToken` demonstrates the target-application pattern without bulk copying:
- At `packed` (`0`), and at `packed-digest` (`2`) once a holder's entry is claimed on `AresEscrow`, `balanceOf` reads `finalGet(key)` when `finalHas(key)` holds, and the holder's migrated balance is imported into `_balances` once (`_imported[holder] = true`), preserving any tokens already received locally.
- At `digest` (`1`), a holder proves its plaintext balance once via `activateDigestBalance(holder, layer, rawDecimalBalance)`, which checks `finalVerify(key, layer, rawDecimalBalance)` in `O(1)` and adds the proven balance to `_balances[holder]`.

## 10. Using the core as a library

The core talks to the ledgers through three ports, `ILedgerReader`, `ISourceLedgerAnchor` and `ITargetLedger`, which the package's adapters implement.
The shortest migration uses the in-memory ledger and the in-memory escrow of the package; this example runs as a unit test (`ares-readme-example.test.ts`):

```ts
import {
  AresMigrationRun,
  InMemoryLedger,
  InMemoryTargetLedger,
  bindTargetKey,
  collectAuditContext,
  controllerAddress,
  digestConfig,
  generateMemberKeyPair,
  inMemoryOperationLog,
  judgeVerifies,
  migrationInvitation,
  planGeneratorCodeDigest,
  simulatedRuntimeCodeDigest,
} from "@hyperledger-cacti/cactus-plugin-ares-migration";

/** One migration of two keys, from an in-memory source to an in-memory escrow. */
async function migrate(): Promise<boolean> {
  // Four members with a quorum of three: one of them may be Byzantine.
  const memberIds = ["M1", "M2", "M3", "M4"];
  const members = memberIds.map((memberId) => ({
    memberId,
    keyPair: generateMemberKeyPair(memberId),
    targetKey: controllerAddress(generateMemberKeyPair(memberId).publicKey),
  }));
  const pubKeyring = Object.fromEntries(
    members.map((member) => [member.memberId, member.keyPair.publicKey]),
  );

  // The source holds two keys; height 1 is the cut-off height.
  const source = new InMemoryLedger({ ledgerId: "source" });
  source.appendBlock({ k1: "value-1", k2: "value-2" });

  // Provision the invitation and code pins before receiving a proposal.
  const instance = {
    migrationId: "example-1",
    sourceLedgerId: source.ledgerId,
    targetLedgerId: "target",
    migratorAddress: "target/escrow",
    committee: memberIds,
    scope: ["k1", "k2"],
    cutoffHeight: 1,
    confirmationBufferDepth: 0,
    endorsementQuorumSize: 3,
    identityMap: {},
  };
  const invitation = migrationInvitation(instance);
  const expectedCode = simulatedRuntimeCodeDigest();
  // The model attaches to a fresh escrow; it routes member IDs to controller
  // addresses. On an EVM node, each vote is a transaction signed by that key.
  const target = new InMemoryTargetLedger({
    ledgerId: instance.targetLedgerId,
    migratorAddress: instance.migratorAddress,
    controllerKeys: Object.fromEntries(members.map((m) => [m.memberId, m.targetKey])),
    committee: memberIds,
    quorum: 3,
  });

  // Every member reads the source with a reader of its own.
  const readers = members.map((member) => ({
    ...member,
    expectedInstance: invitation,
    expectedRuntimeCodeDigest: expectedCode,
    reader: source.createReader({
      readerId: member.memberId,
      keyPair: member.keyPair,
      visibility: { kind: "public" },
    }),
  }));

  // The operations of the run are kept in memory here.
  const { log, operations } = inMemoryOperationLog("example");
  const config = {
    ...instance,
    targetKeyBindings: members.map((m) => bindTargetKey(invitation, m.keyPair, m.targetKey)),
    escrowCodeDigest: expectedCode,
    planGeneratorDigest: planGeneratorCodeDigest(),
  };
  const cfgDigest = digestConfig(config);
  const run = new AresMigrationRun({
    config,
    members: readers,
    pubKeyring,
    sourceAnchor: source,
    targetLedger: target,
    operationLog: log,
  });

  const outcome = await run.execute();
  if (outcome.status !== "committed") return false;
  const { context } = await collectAuditContext({
    invitation, expectedRuntimeCodeDigest: expectedCode, cfgDigest,
    cutoffHeight: config.cutoffHeight, sourceAnchor: source, target,
    claimedPair: outcome,
  });
  return judgeVerifies(outcome.evidence, pubKeyring, undefined, context) && operations.length > 0;
}
```

To migrate a real ledger, give the run an adapter of that ledger in place of the in-memory objects: `JsonRpcTargetLedger` for an escrow deployed on an EVM node, `CapabilityReader` and `CapabilityAnchor` for a contract that implements `IMigrationCapable`, or a `LedgerAdapterSet` built from a ledger descriptor.
In Agreement each member inspects the target before signing. An invitation mismatch, invalid source-to-target binding, wrong controller set or threshold, used instance, or code-pin mismatch leaves that member out of the endorsement set. An external B1 audit needs the trusted invitation, source keyring and an authenticated controller readback; a readback copied from untrusted evidence is not a ledger proof.

The scenarios **pre-provision** invitation responses: `bindingMembers` selects which invitees returned source-signed target keys before `execute()`; it defaults to all. There is no network invitation/return round or timeout for collecting keys. Agreement deploys for exactly those returned keys and the original committee threshold. Fewer than `Q` returns abort before deployment; an invalid binding in the proposal cannot be ignored even if `Q` others are valid. A config signer must have a valid returned binding. On the local EVM node the leader's target account deploys, stages and commits; each prepare and approval is a raw transaction signed by its own controller, not by a common writer key. This models signing and relaying in one process, not distributed key custody.
**Binding rule (steps 1.2, 1.4 and B1).** A key is required from every
participating signer, not from every invitee. Every returned binding must
be valid, controller keys must be distinct, and the escrow must have exactly
those controllers with threshold `Q` of the original consortium. A defective
binding table implicates its verified configuration signers; an unbound
member's signature on an otherwise valid configuration is attributable
only to that signer. An invitee that returned nothing and signed nothing is
not blamed.

**Verifier inputs.** `judgeVerifies` is the strict verdict: a missing
independent observation is not a pass. `judgeReport(...).checks` retains the
status and attributed members for each check; `judgeVerifiesBundle` checks
bundle consistency only. For B4/B5, obtain accepted controller actions and
the committed record independently from the configured migrator. Controller
membership alone is not a vote. Ledger-recorded votes are attributed through
the verified `targetKeyBindings`, not a relayer's labels or a voluntary signature.
For packed digest, a committed plan and an unclaimed value are distinct;
verify materialized delivery from the settled target after the claims.
B2 can take additional signed configuration proposals in `configWitnesses`.
Each proposal must verify in its own digest context against the same
independently identified invitation. The auditor can detect equivocation in
the evidence supplied, not discover a proposal no party publishes.

Under `proofFormat: "notarization"` the signed configuration requires
`notary: { memberId, publicKey }`. The ID designates an invited member;
`publicKey` is its notarization key in lower-case SEC1 hex (no `0x`).
The key can differ from its member endorsement key. An optional legacy
`notaryPublicKey` argument must match; it cannot substitute a trust anchor.
The identity map must be injective over the *effective* destination of
every scoped key, including keys that are unchanged.

`options.operationLog` may be left out; a run without that diagnostic sink does not emit operation-log lines.

### Through the Cacti plugin

`PluginAresMigration` is the Cacti plugin of the package: it implements `ICactusPlugin`, and `runMigration` takes the options of `AresMigrationRun` and runs one migration to its outcome.

```ts
import { PluginImportType } from "@hyperledger-cacti/cactus-core-api";
import { createPluginFactory } from "@hyperledger-cacti/cactus-plugin-ares-migration";

const factory = await createPluginFactory({
  pluginImportType: PluginImportType.OrgHyperledgerCactusPluginImportTypeLocal,
});
const plugin = await factory.create({
  instanceId: "ares-migration-1",
  logLevel: "INFO",
});

// The options are those of the example above: config, members, pubKeyring, sourceAnchor, targetLedger.
const outcome = await plugin.runMigration(options);

// No migration starts from here on, and those in flight end first.
await plugin.shutdown();
```

| Option | Meaning |
|---|---|
| `instanceId` | The identifier of this instance of the plugin; required. |
| `logLevel` | The level of the log of the plugin, `INFO` when left out. A run logs its start, and its commit or its abort. |

The API server instantiates the plugin from a plugin import, through `createPluginFactory`:

```json
{
  "packageName": "@hyperledger-cacti/cactus-plugin-ares-migration",
  "type": "org.hyperledger.cactus.plugin_import_type.LOCAL",
  "action": "org.hyperledger.cactus.plugin_import_action.INSTANTIATE",
  "options": { "instanceId": "ares-migration-1" }
}
```

The plugin serves no HTTP endpoint and has no OpenAPI specification.
A migration is given its ledgers as adapters of the three ports, which are objects of the process and not the body of a request, so a migration is started by code of the process that holds the plugin.
When the API server owns the plugin, it calls `shutdown()` through
`ICactusPluginWithShutdown`. In-process callers that create their own instance
call `shutdown()` themselves.

## 11. Known limits

- By default, the committee runs in one process (`memberExecutionMode: "in-process"`); the evaluation harness also ships a child-process committee mode (`memberExecutionMode: "multiprocess"`, `multiprocess-runner.ts`) that spawns one OS process per member over IPC with configurable one-way wire delays (`messageDelayMs`). Distributed P2P networking across remote hosts and distributed key generation / threshold signature schemes (DKG/TSS) remain out of scope for this PoC: joint target control is realized via the `Q`-of-`N` multisignature `AresEscrow` contract (Invariant I2).
- At `packed-digest`, `AresEscrow.sol` keeps per-leaf `mapping(uint256 => bool)` slots rather than bit-packing 256 leaves per EVM word; the `256x` slot-compression bound is reported analytically in `extrapolation-batching.csv`.
- The evaluation campaign runs exclusively on real containerized ledgers across all four pairs (`evm-evm`, `evm-fabric`, `fabric-evm`, `fabric-fabric`): Foundry `anvil` `1.5.1` in Docker (`DockerAnvilNode`) on EVM sides and `FabricTestLedgerV1` `v2.1.0` (Hyperledger Fabric `2.5.6`, LevelDB) driven through `ConnectorFabricLedgerFacade` and `@hyperledger-cacti/cactus-plugin-ledger-connector-fabric` on Fabric sides. In-memory and simulated facades (`SimulatedBesuLedger`, `SimulatedFabricLedger`, `InMemoryLedger`) are retained strictly for fast unit test suites and demos, and are never used by the evaluation campaign.
- Real Hyperledger Fabric serves current world state rather than historical state tries at arbitrary past block heights. On Fabric-source pairs (`fabric-evm` and `fabric-fabric`), the source namespace invokes `Snapshot(namespace)` on `ares-kv` before extraction, freezing writes and recording `{ root, entryCount }` on-chain; `ConnectorFabricLedgerFacade` verifies the snapshot transaction's committed block number via `qscc.GetBlockByTxID` (`PluginLedgerConnectorFabric.getBlock`) and verifies `GetAll` against the snapshot root without substituting BUNGEE timestamps or proof-metadata roots for Ares heights or inclusion proofs.
- Fabric latency includes orderer block cutting (`Orderer.BatchTimeout`, configured to `50ms` by default in `fabric-aio-ledger.ts` with `MaxMessageCount=100`, `AbsoluteMaxBytes=98 MB`, `PreferredMaxBytes=4 MB`); the exact orderer batch settings, container images, digests, and per-run ledger instance IDs are recorded in every `<block>.manifest.json`. Fabric meters no gas, so Fabric costs are reported as transaction counts, payload bytes, and call/commit latency.
- Multi-tenant `ares-kv` chaincode (`ares-kv.ts`) prefixes all composite keys by an explicit `namespace` parameter (`PutBatch`, `Snapshot`, `GetSnapshot`, `Unfreeze`, `InitEscrow`, `Prepare`, `StoreBatch`, `IsStagedBatch`, `Claim`, `Approve`, `Commit`, `CommitAtHeight`, `FinalGet`, `FinalGetAll`, `Decommission`), allowing a single chaincode deployment per block to serve every warm-up, measured run, and invariant twin run with zero cross-run state leakage (including across suspended/resumed sweeps, which receive a fresh `sessionTag` prefix). `escrow-rules.ts` and `plan-digest.ts` remain byte-identical to `src/main/typescript/migration/`.
- Batch submission (`applyBatch`) is an open procedure: if the primary writer stalls past `deltaWMs`, a backup committee member in `Migrating` takes over remaining batches (including partial-block overlap) under `deltaMMs`, and `Commit` is bounded on-chain by `globalTimeoutHeight` (`deltaGHeight`). Source freezes (`IMigratable.unfreeze`) may only be lifted after an abort once target height strictly exceeds `deltaGHeight`.
- The source anchor decommissions the application **once**, after the target
  commit. The sample token and key-value store allow anyone to call
  `freeze()`, `unfreeze()`, `snapshot()`, and `decommission()`. They are
  demonstration contracts, not a production access-control design. Source
  operators must supply their own authorization and per-member policy.
- Identical **staging** replays are idempotent. A **claim** is one-shot:
  a second claim at the same leaf is refused, even if its body is identical.
- The escrow does not record who staged a block, and the abort of a run on a refused block names the member whose turn it was to write.
  At `digest` the escrow binds each identifier to the leaf whose digest it stores under it, and refuses a block whose keys are exchanged among its entries, so a run that delivered another state than the plan's means a fault of the check of the escrow itself.
  An escrow refusal is not a member signature. A proven false *delivery*
  after a commit is a separate B5 finding against the authenticated approvers.
  The self-check, where a run carries it, names each key that holds another digest.

## 12. Running a campaign

A campaign is an experiment of the evaluation run from one command, so that a run can be repeated and every figure traced to the code, the machine and the order of runs that measured it.
Three commands of the package carry it: the runner, which runs the cells; the tables, which turn the reports into CSV; and the figures, which draw the tables.
Each runs from the directory of the package.

For figures reported in the paper, start from a clean checkout and a new
report directory. Record the full commit ID and retain the operation logs
and manifests. A manifest that records a modified tree does not identify a
reproducible revision. Do not combine pre-binding runs with runs that pay
for binding, closure and member verification. A small functional validation
may exercise the same reporter and renderer, but it does not supply a
release latency, price, prediction interval or throughput claim.

### The experiments

The experiments are data in `src/test/typescript/experiments/utils/experiments.ts`: one constant per experiment, a list of what its cells vary, and nothing else in the package names a cell of a grid.
A cell of the campaign is a cell of [Section 6](#6-evaluation-cells) on one of the four real ledger pairs (`EVAL_LEDGERS`): `evm-evm` (`EVM–EVM`), `evm-fabric` (`EVM–Fabric`), `fabric-evm` (`Fabric–EVM`), or `fabric-fabric` (`Fabric–Fabric`).
By default (`CAMPAIGN`), every block executes `1` warm-up run, `10` measured runs, and `1` invariant-checked twin run with `SEED=1` and target `--confidence 0.95` (`[X_(2), X_(9)] = 97.85%` exact coverage at `n=10`); a block whose line in the grid says nothing of the committee assembles four members with a quorum of three.
Each block owns its containerized ledger session (`BlockLedgerSession`): one `FabricTestLedgerV1` container (with `ares-kv` deployed once) per Fabric side and one Docker `anvil` container (reset via `anvil_reset` between runs) per EVM side, started before the block's probe, reused across its warm-up, measured runs, and twin run, and destroyed in `finally` when the block ends or suspends. No container is ever shared between two blocks.
The reference block, where the committee and faults are varied, is 1,000 entries in ten contracts of 100 holders (`token`) or 1,000 records + 10 nonces across ten contracts (`oracle`), at `packed`.

| Experiment | What its blocks vary | Pairs & block count |
|---|---|---|
| `1`, cost by state size and by level | Nine state shapes (1; 10; 100 in 1 or 10 contracts; 1,000 in 1, 10, or 100 contracts; 10,000 in 1 or 100 contracts; 3,000-entry shapes omitted) at the three levels (`packed`, `digest`, `packed-digest`), plus batch-size/caller/view-check sub-sweeps at the reference block | `evm-evm`, `evm-fabric` (`49 × 2 = 98` blocks) |
| `2`, cost by committee size | Committees `N ∈ {1, 3, 4, 7, 10, 13, 16, 19, 25, 31}` at the reference block, plus child-process IPC committee sweeps (`N ∈ {4, 7}`, `messageDelayMs ∈ {0, 10, 50}`) | `evm-evm`, `evm-fabric` (`16 × 2 = 32` blocks) |
| `3`, exit under violations | Fault-detection overhead on `evm-evm`: `1` fault-free control (`N=4, Q=3`), all `26` catalogue faults at `(N=4, F=1)`, wait points `[1, 15]` s on `delayed-transaction` and `silent-view`, and `1` `withheld-signature/on-c-star` availability block at `(N=4, F=2)` | `evm-evm` (`32` blocks) |
| `4`, 4-pair oracle comparison by level | Comparable `oracle` asset at the 10-contract reference shape (`1,000` records + `10` nonces = `1,010` entries, seeded in `PutBatch` chunks on Fabric sources) across all three levels (`packed`, `digest`, `packed-digest`) on `N=4, Q=3` | `evm-evm`, `evm-fabric`, `fabric-evm`, `fabric-fabric` (`3 × 4 = 12` blocks) |

Across all four experiments there are 174 defined blocks (`98 + 32 + 32 + 12`), of which 172 are distinct (`Experiments 1 and 2` share the reference block on `evm-evm` and `evm-fabric`, and `Experiments 1 and 3` share the reference block on `evm-evm` when already measured in the same `--report-dir`).
The first regime has `f ≤ n-Q`. The three G4c availability cells per ledger
cover `n-Q < f < Q`: the remaining members cannot reach the unchanged quorum
of three or five. The prescribed outcome is a signed abort at c\*; the source
remains authoritative and the target uncommitted. No member signs a false
statement. G4d (a false commitment by a Byzantine quorum) is **unmeasured**:
registry entry 4 is the oracle workload, and a read-only B5 verifier test on
supplied evidence is not an end-to-end campaign.
The standard grid uses Merkle proofs, zero confirmation depth, one implicit
migrated domain, and an identity map that leaves the enumerated state keys
unchanged. It does not measure notarization, references or identity remapping.
In the first-regime grid, with complete coverage from the other readers,
eight of the nine evidence-fault categories prescribe a commit. An unsigned
header is excluded at closure; the off-plan staging category prescribes an
abort on the escrow's refusal. Missing coverage or a missing opening of an
already-closed header also precludes commit. These are expected outcomes;
report the actual status of each run separately.
The leader attempts every member's Prepare and Approve until the round deadline.
A silent call consumes its budget even after the quorum is reached. Pre-revision
reports, in which those calls were skipped, are not comparable.
The experiment uses the protocol quorum at every size: one member needs one endorsement, three need three, four need three, and seven need five.
An experiment is changed, or another is added, in that module alone: the runner takes the cells of an experiment as it finds them.

### Running an experiment

```bash
# one invocation of Experiment 1 on EVM–EVM: blocks run while they fit the chunk
yarn eval:run --experiment 1 --ledger evm-evm --report-dir ../../local/reports/eval/campaign --chunk-minutes 60
# the invocation that follows takes up where this one stopped; repeat it until nothing remains
yarn eval:run --experiment 1 --ledger evm-evm --report-dir ../../local/reports/eval/campaign --chunk-minutes 60
# the blocks whose name contains a text: here the block of 1,000 entries in one contract, at its three levels
yarn eval:run --experiment 1 --ledger evm-fabric --report-dir ../../local/reports/eval/campaign --only token-H1000-K0-C1-N4-Q3
# cap one runner invocation to at most 4 blocks or 1 sweep batch
yarn eval:run --experiment 4 --report-dir ../../local/reports/eval/campaign --max-blocks 4 --max-batches 1
```

A campaign has a directory of its own, given to the runner by `--report-dir`.
The tables and the figures take every report the directory holds, so the directory of the single cells of [Section 6](#6-evaluation-cells) would mix theirs in.
Left out, the flag is `local/reports/eval/` at the root of the repository.
`--only` keeps the cells whose name contains the text, on both ledgers unless `--ledger` says one: `token-H1000-K0-C1-N4-Q3` takes the three levels of the cell of 1,000 entries in one contract, and a text that is the whole name of one cell takes that cell alone.

The runner takes the cells of the experiment in the order of its grid, the cheapest first, one band at a time.
It runs in the foreground, in its own process, and exits when the chunk is spent, or nothing remains: the minutes of `--chunk-minutes`, ten when the flag is left out.
A campaign is a series of invocations of the same command.

A band runs in two steps.
First its probes: one run of each cell of the band, which writes nothing and says how long a run takes.
A cell whose probe runs past 30 minutes is recorded `too-long` and left for good, since no run may take longer.
Then its sweep: the probed cells that fit what remains of the chunk are handed to the reporter in one call, which interleaves their runs, a run of one cell then a run of the next, so that a drift of the machine does not align with a cell, and writes the report of each.
A band that does not fit the chunk is swept in as many sweeps as it takes.
Before anything is started, the runner estimates it: from the probe of the cell, or from the cells that ran before it on its ledger, those of its band first.
A cell is swept even when its runs do not fit what remains of the chunk: a sweep does not have to fit a chunk.
Only a cell whose probe alone is estimated longer than the whole chunk is never started, since no invocation of that chunk would ever finish that probe: the invocation ends with the code `4`.

The state of an experiment is in `<report-dir>/experiment-<n>-state.json`, written after every step and after every run of a sweep, so that an invocation that is stopped loses no more than the run it was in.
Every run of a sweep is also kept as it ends in a journal beside the reports, `<report-dir>/experiment-<n>-sweep-<k>.journal.jsonl`: what it measured, how long its slot took, and where its lines end in the operation log of its cell.
When the budget of the chunk is spent the runner takes no slot more, the slot that runs is allowed to end, and the invocation ends with the code `5`: the sweep is suspended.
The invocation that follows resumes it after the run that ended last, and a run that was in flight is measured again.
A sweep is resumed only under the code and options it began with. The fingerprint includes the Ares sources, scripts, package manifest and Foundry recipe, and the source and compiled BUNGEE view model that its readers consume. The journal separately binds the experiment, cells, repetitions, warm-ups, seed, ledger and scenario options.
Under others the sweep starts again from its first run, and its journal is kept under `<report-dir>/superseded/`.
A sweep that kept no journal, or whose journal cannot be read, is closed as `interrupted` or `superseded` and its cells are measured again from their first run; the probes are kept, and no invocation after that says so again.
A sweep resumes whole or not at all: an invocation that selects only some of its cells leaves it waiting.
A cell is done when the state says it was measured as its cell asks, with the number of runs and of warm-ups the campaign gives it; a cell measured with another number is measured again.
A cell that failed is tried again by the invocation that follows, once in each, until it succeeds.
A cell is also kept when the directory holds its report and its manifest already, measured as its cell asks: two experiments that share a cell measure it once.
To measure everything again, give the campaign a new directory.
To measure some cells again, name them with `--remeasure <text>`.
What each left in the directory (its report, its manifest, the log of its runs, and the journal of a sweep of theirs that is suspended) is moved under `<report-dir>/superseded/<UTC time stamp>/`, never deleted, and the state of the experiment records where it went.
The runner notes the load of the machine.
`--max-load <n>` is the 1-minute load average at or above which a measured run that began under it is named in a line of the log and in a note of its report and of its manifest; it is the number of processors of the machine when the flag is left out.
No run is skipped and none is measured again for its load.

As it goes, the runner prints a line per step to the standard error.
At the end, the standard output holds a table of the cells of the invocation (their band, ledger, level, status, measured runs, probe and duration), why it stopped, and what it took of its chunk.

| Exit code | Meaning |
|---|---|
| `0` | No cell failed: cells may remain that fit a later invocation. |
| `1` | A cell failed in this invocation; it is recorded failed with what failed, and the invocation went on with the next. |
| `2` | The arguments were refused (an unknown flag, an experiment that is not one of the four, a filter that takes no cell, two cells that would write one report), or the state file is not one this runner reads. |
| `3` | A ledger selected cannot run in this build and its cells wait. |
| `4` | A cell remains whose probe is estimated longer than the whole chunk: give the invocation a larger `--chunk-minutes`. |
| `5` | A sweep is suspended: the budget of the chunk was spent over it, the runs that ended are in its journal, and the invocation that follows resumes it. |

Every block requires Docker on the host: EVM sides run Foundry `anvil` `1.5.1` in Docker with `--cache-path` mounted on container `tmpfs` (`/anvil-cache`, so no gigabyte-scale state caches accumulate on the host disk), and Fabric sides run `FabricTestLedgerV1` (`v2.1.0`) on an isolated per-block bridge network (`ares-fabric-net-*`).
If an invocation is killed (`SIGKILL`) before its `finally` block runs, `yarn campaign:clean` lists any leftover `ares-anvil-*`, `ares-fabric-*`, or exited `cactus-connector-fabric-cli` containers, `ares-fabric-net-*` Docker networks, and legacy Anvil disk caches, and `--apply` removes them ([Section 13](#13-the-campaign-from-one-command)).
Select a specific pair with `--ledger <evm-evm|evm-fabric|fabric-evm|fabric-fabric>` to measure it alone.

### What a cell leaves behind

Every cell that wrote its report leaves three files in the directory of the report, a line in a fourth that the cells of the directory share, and its lines in the journal of the sweep that measured it:

- `<name>.json` and `<name>.operations.jsonl`: the report and the operation log ([Section 6](#6-evaluation-cells)).
- `<name>.manifest.json`: what the report was measured on, and how.
- `registry.jsonl`: one line per cell that finished, in the order they finished; appended to, never rewritten.
- `experiment-<n>-sweep-<k>.journal.jsonl`: one line per run of the sweep that ended, from which an invocation resumes the sweep (Running an experiment).

The manifest holds the version of its shape; the variables of the cell as it ran; its ledger pair; the containerized ledger instances (`ledgers`, recording image, digest, CPU/memory limits, Fabric orderer `BatchTimeout` / batch settings, start time, and chaincode deploy latency) and per-run `ledgerInstances` mapping (so resumed sweeps that start a new container session record which ledger instance and `sessionTag` namespace prefix each run used); the order in which its runs executed; the software; the hardware; and one entry per run, the warm-up runs included.
Each run also carries the load averages of the machine (1, 5 and 15 minutes) when the slot of the run began and when the run was over, and the memory free when the slot began.
The manifest holds the median of the 1-minute load over the measured runs (`medianLoad1m`) and its notes (`notes`), one per measured run that began at or above the threshold of the load.
The manifest reads no environment variable but `PATH`, and no file of the environment.
A line of the registry holds the time, the name of the cell, its direction, asset, ledger and level, its variables, the names of its files, its number of measured runs, the median of its main figures and the commit it ran on.
A slot of a cell that took ten times the median slot of its cell, and half a minute at least, is named in a note of the report of that cell, with what its run measured inside its timed window: the machine stalled, and that run stands in the statistics like any other; the note is what tells it apart.

### The tables

```bash
yarn eval:post-process --report-dir ../../local/reports/eval/campaign
```

The command reads the files of every cell whose name contains the text of `--only` (of every cell when the flag is left out) and writes six tables under `csv/` in the directory of the reports, replacing them whole at each run.
Left out, `--report-dir` is the default directory of the runner.

| Table | One row per | Read off |
|---|---|---|
| `runs.csv` | A measured run: the variables of its cell, its fault included, the latency of each phase, the throughputs, the costs with the price in USD of their gas beside it, the gas of each entry point of the escrow, the claims of the users with the price of their gas, the verifier, the sizes of the artifacts, the baseline with the price of its gas (empty where the run took none) and its operations counted by kind | The report |
| `calls.csv` | A call to a ledger port: its method, the member it is in the name of, its duration, its outcome, and what refused or failed it | The operation log |
| `receipts.csv` | A transaction of the escrow: its entry point, its hash, its status, and the gas of its receipt where the ledger meters gas | The operation log |
| `events.csv` | An event of a run: its kind and its fields, and what it carries that no column names | The operation log |
| `cells.csv` | A cell: its ledger, level, size, committee and fault, how many of its runs committed and how many aborted, how many hold the post-conditions of its level, and whether a twin run checked its invariants | The report |
| `exit.csv` | A cell that ran with a fault: the fault, the members at fault and the wait; what the catalogue prescribes; how many runs ended as prescribed, saw the fault and exited cleanly; the time to see the fault and the time to the outcome, each with its median, the interval of its median and its 95th percentile; the time of the whole run, with its median and its interval; the time of the same cell without the fault, when the directory holds it, and the overhead; what the run spent on the target and what the members at fault spent in their own name; and the blame | The report |

**Observation fields.** Each run's `phaseLatencyMs` contains the following exclusive
durations, in milliseconds. `subphase-started` / `subphase-finished` in `events.csv`
identify each interval by `phase` (and `memberId` for verification).

| Phase / `runs.csv` | Measured boundary |
|---|---|
| Closure / `closureMs` | Build and sign the ordered header closure and publish it to the authenticated log. `extractMs` excludes this interval. The consumer's closure check, opening retrieval and merge remain in `consolidateMs`. |
| Prepare / `prepareMs` | Open the prepare round through its last quorum check, including member calls and reads; not just the first quorum or the sum of transaction latencies. |
| Verification / `verificationMs` | Sum of the executed per-member pre-approval checks, including a complaint if published, before the approval call. Includes checks on a prepared-but-unexpected pair. Not the post-run `judgeVerificationMs`. |

`migrationOtherMs` excludes prepare, stage, verification, approve and commit.
`approvalRoundMs` is the overlapping checkpoint-to-last-approval diagnostic;
do **not** add it to the stack. A measured run that never reached a subphase
has zero time in it. A legacy report without a measurement gets `unavailable`
in the new CSV columns, not zero. Its extraction and migration remainder keep
their original inclusive meanings.

- `artifactSizes.authenticatedLogBytes` (`authenticatedLogBytes`): sum of UTF-8
  `JSON.stringify` byte lengths of **individual** `evidence.logRecords` envelopes,
  in publication order. No array delimiters, opening/mailbox traffic, evidence
  copies or operation-log lines. This is serialized application data, **not**
  network or storage-engine bytes. `viewJsonBytes` still sizes accepted whole views.
- `vetted` is the run's actual outcome flag, independent of `status`;
  `complaintCount` counts signed complaint publications. Both appear in `runs.csv`.
  `cells.csv` sums them as `vettedRuns` and `complaintCount` over its measured runs;
  an aggregate is unavailable if any contributing run lacks that observation.
- `B1Status` through `B5Status` record each check's result. The corresponding
  `B1Members` through `B5Members` are JSON arrays; an empty array means no one
  was named, not that the check passed. `verdictClean` requires a complete
  audit; `bundleConsistent` alone does not. `commitObservation` identifies
  the receipt used, and `targetStateAt` distinguishes the post-commit read
  from the post-claim read. Historical rows without these observations say
  `unavailable`.
- `costs.deploymentGas` and `costs.deploymentTxHash` (`deploymentGas` and
  `deploymentTxHash` in `runs.csv`) belong only to Agreement's EVM escrow CREATE.
  The signed transaction hash must match the receipt, the receipt must succeed
  at the configured confirmation depth, and the created address must match the
  reserved address. Simulation, attachment and missing receipts yield `null`
  (`unavailable` in CSV). No deployment is inferred from entry points, estimates,
  seeding or the baseline. `targetGasTotal` and the gas stack remain entry-point
  costs; they do not include CREATE.

The campaign's `render-figures.py` (`scripts/eval/aresfig/`) phase stacks and
phase fits use the measured split; their index notes identify legacy rows
omitted from those panels. `extrapolate.py` and `render-tables.py` retain
their phase lists where historical phase grouping applies.

Each table has a header and a fixed order of columns, and follows RFC 4180: a field is quoted when it holds a comma, a double quote or a line break. Except for the explicit `unavailable` observations above, a field with no value is empty.
The logs are read line by line, never held whole; the tables are written to temporary files and renamed once every line is in them.
The warm-up runs are in the three tables that come off the logs, under names that say what they are (`<cell>/warmup-N`), and in none of the statistics.
A cost in USD stands beside each gas of `runs.csv`: the gas at 0.061 gwei per gas and 1,437 USD per ETH, read on Etherscan at 09:16 UTC (https://etherscan.io/gastracker and https://etherscan.io/stat/etherprice), the two constants `GAS_PRICE_GWEI` and `ETH_USD` of `src/test/typescript/experiments/utils/eval-csv.ts`, and nowhere else; the figure in gas reads the price off the table and holds none of its own.
A table written at earlier prices is written again by `eval:post-process`.

Every figure of a run in `exit.csv` is what the reporter measured as the run ran, under `fault` of the run in the report: the table counts and takes medians, and measures nothing of its own.
The time to see a fault runs from the arrival of the fault to the first reaction of the run that marks it, and the time to the outcome from the arrival of the fault to the commit or the abort; a delay the run commits under leaves no mark, and the time to see it is empty.
A silent prepare or approve never arrives on the cells of the catalogue: the run commits without the member as prescribed, saw nothing, and both times are empty; the note of the report of its cell says in how many runs the call was made.
The time of the whole run is that of its phases, and the overhead is its median less the median of the same cell without the fault, read off the report of that cell in the directory when the directory holds it.
The interval of a median is by order statistics at 95%, and empty under six runs, where no interval reaches that level.
A report whose fault is not of the catalogue, whose members at fault are more than the committee tolerates, or whose runs say nothing of their fault is refused by its name, and no table is written.
A directory without a fault holds the header of `exit.csv` alone, and a cell that is meant to abort holds none of the post-conditions: what its runs must show is in `exit.csv`.

### The fit against the entries and the extrapolation

```bash
yarn eval:extrapolate --report-dir ../../local/reports/eval/campaign
```

The command reads `runs.csv` of the directory and writes a seventh table under `csv/`, `extrapolation.csv`, replacing it whole at each run.
It keeps the measured, committed runs of the cells that ran without a fault, a conflict or an abort, and fits one line per ledger, asset, level, direction, committee and phase: a fixed cost and a cost per entry, through the median of each cell at its number of entries, by ordinary least squares.
Each coefficient carries its 95% interval of Student's t.
For each measured size, and for each multiple of the largest one that `--beyond` names (2, 5 and 10 by default), a row holds the latency of the line and its 95% prediction interval for one new observation.
A row beyond every measured size says so under `beyond`, with its multiple: an extrapolated figure is labelled as such and is never a measurement.
A group with fewer than three distinct sizes gets no line, is refused with a line on the standard output, and keeps the other groups from nothing.
Two columns give the cost per entry fitted on the smaller half of the sizes and on the larger half, with an interval where the sizes and the cells allow one, so that a reader sees whether the cost per entry stays flat as the cells grow.
Every row carries the same note: each checkpoint is one hash of the checkpoint before it and of the batch it closes, back to c*, so a linear fit carries the checkpoints and their cost grows no faster than the entries.
A checkpoint is `digest({ previous: P, batch: B_i })`, where `B_i` is the digest of the batch and `P` is c* for the first batch and the checkpoint before it after: the chain commits to c*, to the order of the batches and to each of their digests.
Evidence recorded before the chain replaced the digest of the whole prefix, on 2026-12-06, does not verify under the verifier of this package, and evidence recorded since does not verify under the verifier before it.
The module `scripts/eval/fit.py` holds the fit and its intervals; the unit suite `ares-eval-extrapolation` recomputes the fits of a table made for that test, and skips when the environment of Python is not there.

### Figures, paper tables, and Python environment

Once at the repository root with Python 3.14, create `local/venv` (or pass `--install` to `campaign:setup`):

```bash
python3 -m venv local/venv
local/venv/bin/pip install -r packages/cactus-plugin-ares-migration/scripts/eval/requirements.txt
```

`scripts/eval/render-figures.py` and `scripts/eval/render-tables.py` (`scripts/eval/aresfig/`, invoked together by `campaign:render` in [Section 13](#13-the-campaign-from-one-command)) read `csv/` and write three 7.0-inch multi-panel frames at 300 DPI (`figures/{cost,exit,appendix}.{pdf,png}`), per-panel source CSVs (`figures/data/*.csv`) plus `figures/index.md`, and six formatted paper tables in Markdown and LaTeX (`tables/*.{md,tex}`).
Cells with faults appear exclusively in `exit.csv` and the `exit` frame; gas panels and tables draw from EVM-target pairs (`evm-evm`, `fabric-evm`) without ever pooling two pairs, priced directly from `runs.csv`. Both `figures/index.md` and `tables/index.md` record the exact container images and versions of `EVM` and `Fabric`.
`ares-eval-frames.test.ts` and `ares-eval-tables.test.ts` verify all panels and tables against synthetic CSV fixtures when `local/venv` is installed.

## 13. The campaign from one command

`scripts/eval-bun/eval.ts` (run with Bun, or via `yarn campaign:*`) orchestrates setup, chunked experiment execution, progress reporting, cache/container cleanup, and full CSV/extrapolation/figure/table rendering from a single entry point and resumes cleanly across interruptions.

```bash
# the whole campaign: setup, then run, then render
yarn campaign:all --report-dir ../../local/reports/eval/campaign

# or one step at a time
yarn campaign:setup --report-dir ../../local/reports/eval/campaign
yarn campaign:run --report-dir ../../local/reports/eval/campaign --experiment 1 --ledger evm-evm
# run with explicit parallelism / CPU core allocation and bounded block / batch counts
yarn campaign:run --report-dir ../../local/reports/eval/campaign --experiment 1 --ledger evm-fabric --workers 3 --cores 8 --max-blocks 12 --max-batches 3
yarn campaign:render --report-dir ../../local/reports/eval/campaign
yarn campaign:report --report-dir ../../local/reports/eval/campaign

# leftover Anvil state caches and Ares Docker containers/networks: listed; --apply removes them
yarn campaign:clean
yarn campaign:clean --apply
```

Parallel `--workers` are automatically capped from measured container footprints (`FabricTestLedgerV1` ~0.5 GiB steady/peak RSS + ~0.45 GiB transient compiler container; Docker `anvil` ~14 MiB RSS) and host RAM (`maxWorkersForSelection` in `hardware.ts`): `4.5 GiB/worker` on single-Fabric pairs (`evm-fabric`, `fabric-evm`, i.e. max `3` workers on 15.8 GB WSL 2 and `4` on 20 GB), `5.0 GiB/worker` on `fabric-fabric`, `2.0 GiB/worker` (up to `8`) on `evm-evm`, and `1` worker whenever `memberExecutionMode === "multiprocess"` (Experiment 2's IPC blocks) is in the selection. Experiments 1, 3, and 4 may run with parallel workers up to the RAM cap; Experiment 2's multiprocess blocks run sequentially (`--workers 1`).

| Subcommand | What it does | Options |
|---|---|---|
| `setup` | Checks what the campaign needs and reports it; makes the directory of the reports and writes `setup.json` there | `--report-dir`, `--install`, `--smoke`, `--python` |
| `run` | Runs the experiments chunk after chunk, until every experiment asked for is settled | `--report-dir`, `--experiment`, `--ledger`, `--chunk-minutes`, `--max-hours`, `--max-blocks`, `--max-batches`, `--workers`, `--cores`, `--only`, `--remeasure`, `--max-load`, `--warmups`, `--runs`, `--confidence` |
| `render` | Writes the tables of CSV, the extrapolation, the figures and the tables of the paper | `--report-dir`, `--out-dir`, `--skip-post-process`, `--confidence`, `--python` |
| `report` | Prints, per experiment and per ledger, a markdown table of where its blocks stand: the blocks done, those that remain and the time they are estimated at from their probes; it starts nothing | `--report-dir`, `--experiment`, `--ledger`, `--only`, `--warmups`, `--runs` |
| `clean` | Lists leftover Anvil disk state caches and Ares Docker containers/networks (`ares-anvil-*`, `ares-fabric-*`, exited `cactus-connector-fabric-cli`, `ares-fabric-net-*`); with `--apply`, stops orphan Anvil processes and removes unheld caches, containers, and networks | `--apply` |
| `all` | `setup`, then `run`, then `render` | the options of the three |

The six scripts of `package.json` are `campaign:setup`, `campaign:run`, `campaign:render`, `campaign:report`, `campaign:clean` and `campaign:all`.
`--report-dir` names the directory of the reports, `D`: `local/reports/eval` at the root of the repository when left out.
The paper and the tables and figures that `render` writes call a group of runs of one configuration a block; the names of the code and of the data files keep the older word (`cells.csv`, `eval-runner.ts` and its messages).
The blocks run in the runner alone (`scripts/eval/run-experiment.ts`), with the `node` that comes first on the `PATH`.
The table of `setup` names that Node: through Yarn it is the Node of Yarn, and the command run directly takes the one the shell selected.
A campaign keeps one Node from its first block to its last; the manifest of each block records it.
The command starts one chunk after the other and reads the state of each experiment between two chunks, so an invocation that was stopped is taken up where it stopped.
A block that fails does not stop the others: it is tried once more at the end.
`--warmups <n>` (default `1`), `--runs <n>` (default `10`), and `--confidence <level>` (default `0.95`) configure the per-block warm-up count, measured repetition count, and target confidence level (also settable via `ARES_WARMUPS`, `ARES_RUNS`, and `ARES_CONFIDENCE` in Docker).
Because order-statistic confidence intervals over `n` finite runs have discrete binomial coverage `1 - 2 * sum_{i=0}^{k-1} C(n, i) / 2^n`, every output (`<block>.json`, `csv/cells.csv`, `csv/exit.csv`, `tables/*.{md,tex}`, and `figures/`) reports the **actual interval and exact confidence obtained from the runs**: with the default `1` warm-up and `10` measured runs at target `0.95`, the interval is `[X_(2), X_(9)]` (2nd and 9th sorted runs) with exact coverage `1002/1024 = 97.85%`; when fewer than 6 runs are available (e.g. `3` runs -> `75.0%`, `4` runs -> `87.5%`, `5` runs -> `93.75%`), `[X_(1), X_(n)]` is still emitted alongside its exact obtained coverage rather than discarded.
`--max-hours` bounds one invocation by wall-clock hours, `--max-blocks <n>` caps how many blocks (cells) settle in one invocation, and `--max-batches <n>` caps how many chunk batches execute in one invocation; when any budget is reached while selected blocks remain, the command exits with `4` and resumes from the saved state when repeated.
`--workers <n>` (`>= 1`, default `1`) partitions pending blocks across `n` parallel worker processes and merges their reports, manifests, operation logs, `registry.jsonl`, and `experiment-<k>-state.json` back into `D`.
`--cores <n>` (`>= 1`) selects up to `n` calibrated logical processors (fastest cores first on hybrid CPUs), pinning the runner via `taskset` on Linux/WSL 2 and splitting those cores disjointly across `--workers`.
It is looked at before each chunk, and a chunk that began is allowed to end.
`--only` keeps the blocks whose name holds a text, which is how one block runs alone.
A sweep takes the blocks of the line while their runs fit what remains of the chunk, and the first block even when its runs do not fit.
A sweep that does not fit is suspended when the budget is spent, and the chunk that follows resumes it.
A chunk that ends with the code `5` suspended a sweep: the campaign goes on from it, and the command ends with the code of what stopped it.
A block costs its probe once per slot: two warm-up runs, twenty measured runs and the twin run.
A block in a suspended sweep is estimated for the share of its slots that remain.
`--remeasure <text>` starts over for selected blocks whose names match the
text ([Section 12](#12-running-a-campaign)). It applies once per experiment
and refuses a filter that matches no selected block.
If the invocation stops at its time budget, repeat it with the same selection
and `--remeasure` value to resume without clearing its progress.
Every invocation adds its lines to `D/campaign.log` and records its outcome in `D/campaign-state.json`.

`setup --smoke` runs the smallest block once, into a temporary directory that is removed after: the shortest proof that the campaign can run on the machine.
`--install` makes the environment of Python and compiles the contracts when they are missing.
It downloads from the network, and nothing else in the command does.

`render` runs four steps in order: the post-processing, which writes the tables under `D/csv`; `extrapolate.py`; `render-figures.py`, which condenses the plots into three frames of several panels each, 7.0 inches wide, with the numbers of each panel in a CSV beside it; and `render-tables.py`, which writes six tables in LaTeX and in markdown.
The figures and the tables go under `--out-dir`, or under `D/output` when left out.
`--skip-post-process` keeps the tables under `D/csv` as they are.
A step that fails ends the rendering with its code.

`clean` reads two places: the directory of anvil under the home directory, `~/.foundry/anvil/tmp`, where anvil keeps a directory named `anvil-state-*` for each of its runs when it is given no `--cache-path`; and the temporary directory of the system, where each node of the package has a directory named `ares-anvil-*` made for it ([Section 12](#12-running-a-campaign)).
It lists the directories with their size and what holds each: the anvil that names the directory with `--cache-path`; every directory of the first place while an anvil runs without `--cache-path`, since it writes in one of them; a directory that changed within the last minute, which belongs to a run; or nothing.
Nothing is removed without `--apply`.
With it, the anvils of the package whose parent is gone are stopped first, then the directories that nothing holds are removed: no file outside the two places, and no directory whose name is not one of the two.
Nothing is removed when the processes of the system could not be listed or one of the two places could not be read, and the command ends with the code `2`.
A directory that could not be removed is said, and the code is `1`.

| Exit code | Meaning |
|---|---|
| 0 | Every experiment asked for is settled; with `all`, the figures and the tables are written too; with `clean`, the cleaning asked for is done |
| 1 | A block still failed after it was tried once more; with `clean`, a directory of states could not be removed |
| 2 | The arguments were refused, a check does not pass, or a step of the rendering failed; a block that remains and that no chunk of the size given can hold is a refusal of the arguments; with `clean`, the processes of the system could not be listed or one of the two places could not be read |
| 3 | A ledger cannot run in this build, and its blocks wait |
| 4 | The time budget was spent before the end |

`bun run scripts/eval-bun/eval.ts --help` prints the usage, the options of each subcommand, and every command that the command starts.

### Running in Docker

`eval-runner.Dockerfile` builds a self-contained `linux/amd64` and `linux/arm64` image with the pinned campaign toolchain (Node.js 24.22.1 with compiled native C `secp256k1`, Bun 1.4.4, Foundry 1.5.1 `forge`/`anvil` at `$HOME/.foundry/bin` and on `PATH`, cached offline `solc` 0.8.20, precompiled contracts, and Python 3.14.6 with `scripts/eval/requirements.txt`).
BuildKit automatically pairs `eval-runner.Dockerfile.dockerignore` (~15 MB context, excluding `local/reports/`, `.git/`, `.yarn/cache/`, `dist/`, and unrelated workspaces) and preserves the exact `codeFingerprint` of the host tree so suspended sweeps can resume across bare metal and Docker ([Section 15](#15-reproducing-the-evaluation)).

```bash
# build from the repository root, recording the commit SHA in OCI image labels
DOCKER_BUILDKIT=1 docker build \
  --build-arg VCS_REF="$(git rev-parse HEAD)" \
  -f packages/cactus-plugin-ares-migration/eval-runner.Dockerfile \
  -t cacti-ares-eval-runner .

# verify all six setup checks and run the smoke block
docker run --rm cacti-ares-eval-runner setup --smoke

# run or resume a campaign chunk with reports persisted on the host
# (experiments, runs, parallelism/cores, and block/batch caps can be passed via
# CLI flags or container env ARES_EXPERIMENTS / ARES_RUNS / ARES_WORKERS /
# ARES_CORES / ARES_MAX_BLOCKS / ARES_MAX_BATCHES)
mkdir -p local/reports/campaign
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e ARES_EXPERIMENTS="3" \
  -e ARES_RUNS="3" \
  -e ARES_WORKERS="2" \
  -e ARES_CORES="4" \
  -v "$(pwd)/local/reports:/opt/cacti/local/reports" \
  cacti-ares-eval-runner \
  run --report-dir /opt/cacti/local/reports/campaign \
  --ledger simulated --chunk-minutes 15 --max-blocks 10 --max-batches 2 --max-load 5

# inspect campaign progress (read-only) or clean orphaned anvil state caches
docker run --rm \
  -v "$(pwd)/local/reports:/opt/cacti/local/reports:ro" \
  cacti-ares-eval-runner \
  report --report-dir /opt/cacti/local/reports/campaign

# render CSVs, extrapolations, PDF/PNG frames, and paper tables
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v "$(pwd)/local/reports:/opt/cacti/local/reports" \
  cacti-ares-eval-runner \
  render --report-dir /opt/cacti/local/reports/campaign
```

## 14. Chains and their RPC endpoints

A chain is defined by data, never in code.
The package holds one definition, Ethereum mainnet, and the registry finds it under the name `ethereum`.

```ts
interface ChainDefinition {
  name: string;                 // the registry finds the chain by this name
  network: NetworkId;           // { id: "ETHEREUM", ledgerType: "ETHEREUM" }
  chainId?: number;             // a positive integer, stated for a chain whose ledger is an EVM one
  kind?: "mainnet" | "testnet" | "local" | "fork";
  endpoints: RpcEndpoint[];     // in the order a call tries them
  credentials?: Record<string, string>; // points an endpoint at another variable
}

interface RpcEndpoint {
  provider: string;             // one endpoint per provider in a tier
  tier: "public" | "account";   // an endpoint with an account is used only when its variable is set
  url: string;                  // {credential} where the credential goes
  limit: string;                // as the provider documents it: for the reader, never read by the pool
  credentialEnv?: string;       // the name of the variable of the environment that holds the credential
  credentialHeader?: { name: string; value: string }; // when the credential travels in a header
}
```

A JSON file adds chains and overrides the endpoints of a built-in one by name.
`loadChains("chains.json")` validates everything in it before installing it.
Every refusal is reported at once, with the field and the name of the chain, and nothing is installed when the file is refused.

```json
{
  "chains": [
    {
      "name": "my-chain",
      "network": { "id": "MY-NETWORK", "ledgerType": "ETHEREUM" },
      "chainId": 42,
      "kind": "local",
      "endpoints": [
        { "provider": "My node", "tier": "public", "url": "http://127.0.0.1:8545", "limit": "None." }
      ]
    },
    {
      "name": "ethereum",
      "endpoints": [
        {
          "provider": "Ankr",
          "tier": "account",
          "url": "https://rpc.ankr.com/eth/{credential}",
          "credentialEnv": "MY_ANKR_CREDENTIAL",
          "limit": "Freemium plan: 200 million API credits a month; an account without a top-up."
        }
      ]
    }
  ]
}
```

An entry that carries the name of a chain the registry knows keeps the rest of that chain and replaces its endpoints.
A chain new to the registry states its `kind`, and its `chainId` when its ledger is an EVM one.
A URL is HTTPS, or HTTP to a loopback host.
A URL that states a password is refused, and so is one that carries a user or a password before its host, because no request can be sent to such an address.
Give such files keyless addresses: a file may hold an address with a credential in its path, and nothing in the package can tell it for every provider.

A configuration written for a gateway of the SATP Hermes plugin loads here too.
Every `{ network_name, rpc_url }` of its `networksConfig` becomes a chain with one public endpoint, and nothing else of the file is read.
A network that names a chain the registry knows, or its network id, replaces the endpoints of that chain with the one it states.

### The endpoints of Ethereum mainnet

| # | Provider | Tier | URL | Limit, as the provider documents it | Documentation |
| --- | --- | --- | --- | --- | --- |
| 1 | PublicNode | public | `https://ethereum-rpc.publicnode.com` | No limit published. | https://ethereum.publicnode.com |
| 2 | dRPC | public | `https://eth.drpc.org` | Free tier: 50 million compute units per 30 days, 25 requests a second, 2 seconds at most per call, batches of 3 at most. | https://drpc.org/docs/howitworks/ratelimiting |
| 3 | 1RPC | public | `https://public.1rpc.io/eth` | Public plan: 200 requests a day. | https://www.1rpc.io/ |
| 4 | BlockPI | public | `https://ethereum.public.blockpi.network/v1/rpc/public` | Free allotment: 50 million request units a month for registered users; no figure published for the public endpoint. | https://blockpi.io/chain/ethereum |
| 5 | BlockMachine | public | `https://rpc-eth.blockmachine.io` | Keyless tier: 60 request units a minute per IP address; no monthly cap; no archive access. | https://blockmachine.io/public-rpc-endpoints |
| 6 | Alchemy | public | `https://eth-mainnet.g.alchemy.com/public` | Public tier without a key; no figure published. | https://www.alchemy.com/rpc/ethereum |
| 7 | Ankr | account | `https://rpc.ankr.com/eth/{credential}` | Freemium plan: 200 million API credits a month; an account without a top-up. | https://www.ankr.com/docs/rpc-service/service-plans |
| 8 | Chainstack | account | `https://ethereum-mainnet.core.chainstack.com/{credential}` | Developer plan: 3 million request units a month, 25 requests a second; 1 unit per request of a full node, 2 per archive request. | https://chainstack.com/pricing |
| 9 | Alchemy | account | `https://eth-mainnet.g.alchemy.com/v2/{credential}` | Free plan: 30 million compute units a month, 300 compute units a second (15 requests a second). | https://www.alchemy.com/pricing |

The URL with a credential is the one each provider documents: the last segment of the path in all three cases.
Chainstack documents no endpoint without a credential.
Ankr has a public plan whose address is not stated on the pages read, and Alchemy lists the public endpoint of the sixth row beside the one with an account.
Every page was read on 2026-12-06.
The public endpoints keep the state of the latest blocks only: a read at an old height needs an endpoint that keeps the archive, which none of them promises.

The three variables of the environment are `ANKR_API_KEY`, `CHAINSTACK_ENDPOINT_ID` and `ALCHEMY_API_KEY`.
Each is read at the time of a call, and never from a file.
No error, description or statistic of the pool prints the value of a credential.
`describe()` prints each URL as its definition writes it, with a segment of the path, or the value of a parameter, that has the length of a credential or more replaced by an ellipsis: an endpoint that declares none can still carry one.

### The rules of the failover

1. A call goes to the first endpoint of the order that is not set aside: the public ones first by default, or those with an account first with `order: "account-first"`; `only` narrows the pool to one tier.
2. An endpoint with an account is tried only when its variable is set.
3. An endpoint that answers with a limit (HTTP 429, 401, 403, 402, 408; JSON-RPC -32005 or a message that says a limit is reached) is set aside for 60 seconds.
4. An endpoint that cannot be reached or answers nothing usable (a network error, a fault of TLS, an attempt longer than 15 seconds, HTTP 500, 502, 503, 504, a body that is not JSON, a redirect) is set aside for 10 seconds.
5. A redirect is never followed.
6. An endpoint that cannot answer the method (JSON-RPC -32601, a method that is not supported, a state that is not kept) is set aside for 30 seconds.
7. Every other answer goes back to the caller as it is: a revert or an invalid input never changes endpoint.
8. A `Retry-After` header wins over the default cooldown, and never asks for less than a second.
9. When every endpoint is set aside, the call waits for the earliest cooldown if that fits in its 30 seconds; otherwise it fails naming every endpoint, its tier, its host and its last failure.
10. An aborted signal ends the call at once; `statistics()` and `lastEndpoint()` tell what every endpoint did.

```ts
import { clientForChain, poolForChain } from "@hyperledger-cacti/cactus-plugin-ares-migration";

const client = clientForChain("ethereum", { order: "public-first" });
const pool = poolForChain("ethereum");
```

### The check of the endpoints and the relay

```bash
# every active endpoint, five reads each, then one read through the pool
yarn chains:check
# the public endpoints alone; --only also keeps a provider by its name
yarn chains:check --network ethereum --reads 5 --only public
# a relay on the loopback interface, for a node that forks and takes one address
yarn chains:relay --port 8546 --network ethereum --order public-first
anvil --fork-url http://127.0.0.1:8546
```

The check sends five reads to each endpoint, one at a time, then one read through the pool, and prints a table.
It prints "not set, skipped" for an endpoint with an account whose variable is not set.
Its exit code is 0 when every endpoint answered and they agree, 1 otherwise, and 2 when an argument is refused.
The relay listens on `127.0.0.1` only, prints one line per request that changes endpoint, and prints its statistics when it is stopped.
It runs in the foreground: whoever starts it keeps it there.

## 15. Reproducing the evaluation

This section gives end-to-end instructions for reproducing the Ares evaluation ([Section 12](#12-running-a-campaign) and [Section 13](#13-the-campaign-from-one-command)), either inside the self-contained Docker image (requiring only Docker with BuildKit on Linux or macOS) or directly on bare metal.

### Pinned toolchain and campaign constants

Every binary and library version in `eval-runner.Dockerfile`, `setup.ts`, `foundry.toml`, and `scripts/eval/requirements.txt` is pinned:

| Component | Pinned value | Source of truth |
| --- | --- | --- |
| Node.js | `24.22.1` (with native C `secp256k1`) | `CAMPAIGN_NODE_VERSION` in `src/test/typescript/experiments/eval-campaign/setup.ts` |
| Bun | `1.4.4` | `eval-runner.Dockerfile` (`BUN_VERSION`) |
| Foundry (`forge`, `anvil`) | `1.5.1` (`ghcr.io/foundry-rs/foundry:v1.5.1@sha256:3a70bfa9bd2c732a767bb60d12c8770b40e8f9b6cca28efc4b12b1be81c7f28e` in Docker, plus `$HOME/.foundry/bin` for contract compilation) | `src/test/typescript/utils/docker-anvil-node.ts`, `eval-runner.Dockerfile` |
| Hyperledger Fabric test ledger | `FabricTestLedgerV1` `v2.1.0` (`ghcr.io/hyperledger-cacti/cactus-fabric2-all-in-one:v2.1.0`, Fabric `2.5.6`, LevelDB, 1 org `Org1MSP`, `BatchTimeout=50ms`) | `src/test/typescript/utils/fabric-aio-ledger.ts` |
| Solidity compiler | `0.8.20` (`evm_version = "paris"`, `optimizer = true`, `optimizer_runs = 200`, `isolate = false`) | `foundry.toml` |
| Python & plotting stack | `3.14.6` (`matplotlib==3.11.2`, `numpy==2.5.5`, `pillow==13.0.0`) | `scripts/eval/requirements.txt` |
| Per-block schedule & CI | `SEED=1`, `--warmups 1` + `--runs 10` + `1` invariant-checked twin run; `--confidence 0.95` target (`[X_(2), X_(9)]` = `97.85%` exact coverage at `n=10`, with obtained intervals & coverage emitted for any `n >= 2`) | `CAMPAIGN` in `src/test/typescript/experiments/utils/experiments.ts`, `MEDIAN_INTERVAL_LEVEL` in `eval-statistics.ts` |
| Gas & USD reference constants | `0.061 gwei` per gas, `1,437 USD` per ETH (read on Etherscan at 09:16 UTC) | `GAS_PRICE_GWEI`, `ETH_USD` in `src/test/typescript/experiments/utils/eval-csv.ts` |

### Deterministic vs. hardware-dependent measurements

- **Deterministic across machines and containers**: for a fixed git revision and `SEED=1`, EVM gas consumption (`deploymentGas`, `gasPrepare`, `gasStage`, `gasStageBatch`, `gasApprove`, `gasCommit`, `claimGasTotal`, `baselineGas`), call/receipt/event counts, serialized artifact sizes (`viewJsonBytes`, `perKeyProofBytesAvg`, `evidenceJsonBytes`, `authenticatedLogBytes`), and all five verifier predicates (`B1Status`–`B5Status`, `verdictClean`, `blamed`) are deterministic across `linux/amd64`, `linux/arm64`, and `darwin/arm64`.
- **Hardware-dependent**: wall-clock phase latencies (`agreeMs`, `extractMs`, `closureMs`, `consolidateMs`, `endorseCStarMs`, `endorseDStarMs`, `prepareMs`, `stageMs`, `verificationMs`, `approveMs`, `commitMs`, `migrationOtherMs`) and throughput depend on CPU, memory, and disk I/O. When measuring latency:
  1. Run one heavy process at a time on an otherwise idle machine (1-minute load `< 5.0` before starting, swap `< 2 GB`).
  2. Pass `--max-load 5` so any measured run that starts at or above a 1-minute load of `5.0` is flagged in `campaign.log` and `<block>.manifest.json` (`notes`).
  3. Keep at least **6 GB** of free disk space per full campaign (covering up to 10,000-entry shapes and 31-member committees), and verify `eval.ts clean` reports `0B` of orphaned Anvil state caches before starting. On Windows + WSL 2, keep both the checkout and `--report-dir` on native Linux `ext4` (`~/...`), never under `/mnt/c` (`setup` warns if a 9P mount is detected, and writes `hardware.json` + `hardware-setup.md` with calibrated P/E processor pinning). You may pass `--workers <n>` and `--cores <n>` to `eval.ts run` to partition disjoint blocks across parallel worker processes pinned to calibrated CPU slices, and `--max-blocks <n>` / `--max-batches <n>` to bound each invocation by block or chunk-batch count.
  4. Start from a clean git tree (`git status --porcelain` prints nothing) so manifests record a reproducible revision (`software.dirty: false`).

### Option A: Containerized reproduction (Docker)

1. **Verify clean checkout and build the runner image** from the repository root:

```bash
test -z "$(git status --porcelain)" && echo "clean checkout: $(git rev-parse HEAD)"

DOCKER_BUILDKIT=1 docker build \
  --build-arg VCS_REF="$(git rev-parse HEAD)" \
  -f packages/cactus-plugin-ares-migration/eval-runner.Dockerfile \
  -t cacti-ares-eval-runner .
```

2. **Verify toolchain, Solidity suite, and smoke block**:

```bash
# checks Node 24.22.1, Foundry 1.5.1, compiled contracts, Python 3.14.6, matplotlib, and runs the smallest block
docker run --rm cacti-ares-eval-runner setup --smoke

# optional: run the Foundry contract & gas differential tests inside the container
docker run --rm --entrypoint forge cacti-ares-eval-runner test
```

3. **Quick functional validation (~1 minute)** — runs one 10-entry block across its three granularity levels on `evm-evm` and renders all CSVs, figures, and tables into `local/reports/smoke-validation`:

```bash
mkdir -p local/reports/smoke-validation
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$(pwd)/local/reports:/opt/cacti/local/reports" \
  cacti-ares-eval-runner \
  all --report-dir /opt/cacti/local/reports/smoke-validation \
  --experiment 1 --ledger evm-evm --only H10-K0-C1-N4-Q3 --max-load 5
```

4. **Full campaign (Experiments 1–4 across `evm-evm`, `evm-fabric`, `fabric-evm`, and `fabric-fabric`)** — runs in bounded, crash-safe chunks that resume automatically from `<report-dir>/experiment-<n>-state.json` and sweep journals until exit code `0` (settled):

```bash
mkdir -p local/reports/repro-campaign
while true; do
  set +e
  docker run --rm \
    --user "$(id -u):$(id -g)" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$(pwd)/local/reports:/opt/cacti/local/reports" \
    cacti-ares-eval-runner \
    run --report-dir /opt/cacti/local/reports/repro-campaign \
    --experiment all --chunk-minutes 30 --max-hours 1 --max-load 5
  rc=$?
  set -e
  [ "$rc" -eq 4 ] || break
done

# render CSV tables, OLS extrapolations, three PDF/PNG frames, and six LaTeX/Markdown tables
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v "$(pwd)/local/reports:/opt/cacti/local/reports" \
  cacti-ares-eval-runner \
  render --report-dir /opt/cacti/local/reports/repro-campaign
```

To record `software.commit` and `software.dirty` inside `<block>.manifest.json` during a containerized run, you may additionally mount the clean host checkout read-only (`-v "$(pwd)/.git:/opt/cacti/.git:ro"`); without `.git` inside the container, `software.commit` and `software.dirty` are recorded as `null` while the OCI image label `org.opencontainers.image.revision` holds `VCS_REF`.

### Option B: Bare-metal reproduction

1. Install Node.js `24.22.1`, Yarn 4 (via the repository's `.yarn/releases/yarn-4.13.0.cjs`), Bun `1.4.4`, Foundry `1.5.1` (`~/.foundry/bin`), and Python `3.14.6`.
2. Put Node `24.22.1`, Bun, and Foundry **first** on `PATH` and invoke `bun` directly (not through `yarn`, so every chunk uses the same Node binary):

```bash
export PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$HOME/.bun/bin:$HOME/.foundry/bin:$PATH"
yarn install
cd packages/cactus-plugin-ares-migration
yarn build

# creates ../../local/venv with scripts/eval/requirements.txt, compiles contracts, and runs the smoke block
bun run scripts/eval-bun/eval.ts setup --install --smoke --report-dir ../../local/reports/repro-campaign
```

3. Check machine load (`uptime`, swap, disk, `bun run scripts/eval-bun/eval.ts clean`) and run chunks in the foreground (`caffeinate -i` on macOS prevents idle sleep), repeating while exit code is `4`:

```bash
caffeinate -i bun run scripts/eval-bun/eval.ts run \
  --report-dir ../../local/reports/repro-campaign \
  --experiment all --chunk-minutes 30 --max-hours 1 --max-load 5

# once all blocks settle (exit code 0), clean ephemeral caches and render outputs
bun run scripts/eval-bun/eval.ts report --report-dir ../../local/reports/repro-campaign
bun run scripts/eval-bun/eval.ts clean --apply
caffeinate -i bun run scripts/eval-bun/eval.ts render \
  --report-dir ../../local/reports/repro-campaign
```

### Auditing outputs and verifying provenance

After `render` exits `0`, inspect `<report-dir>` (and `<report-dir>/output`, or `--out-dir`):

| Artifact | Verification check |
| --- | --- |
| `<report-dir>/setup.json` | `"passes": true` across all six checks (`Node`, `Foundry`, `Contracts`, `Python`, `matplotlib`, `Reports`). |
| `<report-dir>/campaign-state.json` | Final outcome `"settled"`, `failed === 0`, `remaining === 0`. |
| `<report-dir>/*.manifest.json` | `software.node === "v24.22.1"`, `software.solc === "0.8.20"`, `software.dirty === false` (on git-backed runs), `notes` empty (no `load:` warnings above `--max-load`), and `runs` showing 2 warm-ups + 20 committed/aborted measured runs. |
| `<report-dir>/csv/cells.csv` | Every expected cell present with `measuredRuns == 20`, invariant twin `guardrailPassed == true`, and prescribed `verdictClean` / `B1Status`–`B5Status` outcomes. |
| `<report-dir>/output/figures/{cost,exit,appendix}.{pdf,png}` | Three 7.0-inch frames at 300 DPI, accompanied by `figures/index.md` and per-panel `figures/data/*.csv` tracing every plotted mark and bar back to its source CSV rows. |
| `<report-dir>/output/tables/*.{md,tex}` | Six formatted tables (blocks, post-conditions, exit under violations, gas breakdown, committee scaling, and OLS extrapolation). |

Never edit files under `src/`, `scripts/`, `foundry.toml`, `package.json`, or `cactus-plugin-bungee-hermes` `view-model` mid-campaign: `codeFingerprint()` binds suspended sweep journals to the SHA-256 of those files and sets aside partial sweeps under `<report-dir>/superseded/` if any file changes.

