# `@hyperledger-cacti/cactus-plugin-ares-migration` <!-- omit in toc -->

## Overview

Ares migrates the state of a source blockchain to a target blockchain through a committee of members, of which a quorum must be correct.
The members read the source at a cut-off height, consolidate what they read into one view, and endorse it.
They stage the view in an escrow on the target, approve it, and commit it; the source is then closed for writes.
Every step leaves signed evidence, which a verifier that trusts no member checks, naming whoever deviated.

This package holds the reference implementation: the protocol core in TypeScript, the escrow in Solidity and as Fabric chaincode, adapters for the ledgers, and an evaluation harness.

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
- [9. MigrationCapable contracts](#9-migrationcapable-contracts)
- [10. Using the core as a library](#10-using-the-core-as-a-library)
- [11. Known limits](#11-known-limits)
- [12. Running a campaign](#12-running-a-campaign)
- [13. The campaign from one command](#13-the-campaign-from-one-command)
- [14. Chains and their RPC endpoints](#14-chains-and-their-rpc-endpoints)

## 1. What the package holds

| Path | Content |
|---|---|
| `src/main/typescript/run.ts` | One migration, start to finish: Agreement, Initialization and Migration, with typed events, a budget on every call to a ledger, and an operation log. |
| `src/main/typescript/judge.ts` | The verifier: it checks the evidence of a run and names the members at fault. |
| `src/main/typescript/escrow-rules.ts`, `plan-digest.ts`, `merkle.ts`, `merge.ts` | The rules of the escrow, the plan and its proofs, the tree, and the consolidation of the views. The first two are shared, byte for byte, with the chaincode. |
| `src/main/typescript/contracts/` | Solidity: `IMigrationCapable`, `AresKVStore`, `AresMigrationToken`, `AresEscrow`, the `AresKvTree` library, and `AresPlainStore`, the store the escrow is measured against. |
| `src/main/typescript/chaincode/ares-kv/` | The Fabric chaincode `ares-kv`: the key-value store and the escrow. |
| `src/main/typescript/ledgers/` | The adapters: an EVM node over JSON-RPC (`evm/`), simulated Besu and Fabric facades (`simulated/`, `besu/`, `fabric/`), the reader and the anchor of a `MigrationCapable` contract (`capability.ts`), and the scenarios of the evaluation. |
| `src/main/typescript/demo/` | The three demos. |
| `src/test/typescript/` | The suites, the driver of the evaluation (`utils/eval-reporter.ts`), and the library of the command of a campaign (`eval-campaign/`). |
| `src/test/solidity/` | The Foundry suites of the escrow and of the tree. |
| `scripts/eval/`, `scripts/eval-bun/` | The evaluation: the runner of an experiment, the post-processing, the fit and the extrapolation, the figures and the tables of the paper, and the command of the campaign. |

## 2. Prerequisites

- Node.js 20 and Yarn 4, as the repository requires.
- Foundry, for the Solidity suites, the compiled contracts and the suites that run on a local node: `forge` and `anvil` must be on the `PATH`.
- No Docker.
  The simulated facades need none, and the one suite that needs a Besu image skips itself when the image is absent.
- Bun, for the command of the campaign alone (Section 13): `bun` on the `PATH`.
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
The committee is a worked example of three members with a quorum of two.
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
committee n=3 Q_e=2; scope 10 balances across 1 token(s), 10 holders each; granularity packed
token           : ares-token at 0x98be…b97, 10 holder(s), snapshot at height 11
P (cfg)         : M1, M2, M3
c*              : 21b9f15d5917500da8c972a2062ccc9d7e2fa9f22c286a6e65dc0f6b81ded47d
P* (c*)         : M1, M2, M3 (Q_e=2 met)
d*              : 43dd360ecafcf0e778f3b8622c46f0551559f3bbb945a0d2561db259829ca335
E_d (d*)        : M1, M2, M3 (Q_e=2 met)
staged          : 10 transactions (1 tx and 1 checkpoint each), 2 approval(s) (1 tx each), then 1 commit tx
approvals       : M1, M2 (2 on the escrow, Q_e=2 met)
activationCount : 1
final state     : 10 keys, matches identity-mapped source scope: true
burn-on-source  : namespace ares-token frozen=true tx=tx-00000011-decommission furtherWriteRefused=true
judge           : verifies=true blamed=0 (clean=true)
operations      : 137 (escrow-call 68, escrow-receipt 15, checkpoint-recorded 10, …)
escrow gas      : prepare: 2 tx, no gas metered; stage: 10 tx, no gas metered; …; total not metered
=== demo result: CLEAN COMMIT ===
```

The lines `operations` and `escrow gas` come from the operation log of the run (Section 7).
The Fabric chaincode meters no gas, so the demo says so; the Fabric to Besu demo prints the gas of each entry point and its total.
The approval round ends once the quorum is in: on a committee of three with a quorum of two, two members approve, as two prepare, and the third is not asked.

## 5. Tests

```bash
# the unit suites: the core, the rules of the escrow, the verifier, the models of the ledgers; Node alone is needed
yarn test:unit
# the Solidity suites of the escrow and of the tree (forge test)
yarn test:solidity
# the suites on a local node (anvil): the escrow, the target ledger, the MigrationCapable contracts
# they need the compiled contracts, and start their own node
yarn build:contracts && yarn test:integration
```

The integration tier also holds the two evaluation cells and the pair suite of the token.
The Besu container suite skips itself when the image is absent.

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
| `N`, `QUORUM` | Size of the committee, and its quorum | `1`, `1` (`2` when `N` is 3 or more) |
| `RUNS`, `WARMUP` | Measured runs, and warm-up runs that are discarded | `1`, `0` |
| `SEED` | Seed of the order in which the runs execute | `1` |
| `CONFLICTS` | Fabricated views, which acceptance rejects | `0` |
| `ABORT_AT` | `agree` or `consolidation`: the run is meant to abort there | off |
| `FAULT` | A violation of the catalogue (`src/test/typescript/utils/eval-faults.ts`), by its id, such as `fabricated-value`, `withheld-signature` or `withheld-signature/on-d-star`; every run of the cell is built with it, on the last members of the committee | off |
| `FAULTY_MEMBERS` | Members at fault: one at least, and at most the number the committee tolerates | `1` |
| `WAIT_S` | The bounded wait of a run under a fault, in seconds: the budget of a call to a ledger port and of a round | the default budget of a call, ten minutes |
| `GRANULARITY` | What the escrow stores for each entry (Section 8): `packed`, `digest` or `packed-digest` | `packed` |
| `LEDGER` | `simulated`: the pair of simulated facades; `node`: a local EVM node, which needs anvil (Foundry) on the `PATH` and the compiled contracts | `simulated` |

A cell runs one fault: `FAULT` beside `CONFLICTS` or `ABORT_AT` is refused, since each of the three injects a fault of its own, and so is `WAIT_S` without `FAULT`.
A cell that names a violation sets neither `CONFLICTS` nor `ABORT_AT`.
The wait takes a hand in two faults alone, the delayed transaction and the silent view.
The members at fault are the last of the committee, and a round of the escrow ends once its quorum is in: a silent prepare or a silent approve is never called, at no wait, and the run commits without the member.
The scenario of a fault on the configuration, which leaves its members outside the agreement record, is deployed for the members of the record, and its escrow takes them alone for approvers.

The token is the source of the Besu to Fabric direction only; the Fabric side deploys no token.

```bash
# an oracle cell: 100 records in four contracts, three members, ten measured runs after two warm-ups
KEYS=100 CONTRACTS=4 N=3 QUORUM=2 RUNS=10 WARMUP=2 \
  yarn exec jest src/test/typescript/integration/ares-eval-besu-to-fabric.test.ts \
    --config=jest.config-integration.js --runInBand
# a token cell: two tokens of 100 holders
ASSET=token HOLDERS=100 CONTRACTS=2 N=3 QUORUM=2 RUNS=3 \
  yarn exec jest src/test/typescript/integration/ares-eval-besu-to-fabric.test.ts \
    --config=jest.config-integration.js --runInBand
# the oracle from Fabric to Besu, where the target meters gas
KEYS=100 N=3 QUORUM=2 RUNS=3 \
  yarn exec jest src/test/typescript/integration/ares-eval-fabric-to-besu.test.ts \
    --config=jest.config-integration.js --runInBand
```

Each cell writes three files under `local/reports/eval/` at the root of the repository, named `<direction>[-token-H<holders>]-K<keys>-C<contracts>-N<n>-Q<quorum>[-<granularity>][-D<conflicts>][-abort-<phase>][-<fault>-F<members at fault>[-wait-<seconds>s]][-node]`: the granularity is part of the name when a level other than `packed` is given; a cell with a fault carries its id, the number of its members at fault after `F`, and its wait when it has one, with the slash of the second form of a fault written as a hyphen; and a cell on the node closes its name with `-node`, so that its report never covers that of the same cell on the simulated facades.

- `<name>.json`, the report: `meta` (the variables, the runs, the order of the sweep, the guardrail, the name of the operation log), `runs` (one entry per measured run: the latency of each phase, the calls to the ledgers, the throughputs, the costs, the sizes of the artifacts, the verifier, the rounds of endorsements, the post-conditions, the operations counted by kind, the claims of the users at packed digest and what they cost, the single-operator baseline of a cell on the node, and what the run showed of its fault under `fault`), `statistics`, `median`, `guardrail` and `notes`.
- `<name>.operations.jsonl`, the operation log of every run of the cell, the warm-up runs included (Section 7).
- `<name>.manifest.json`: what the report was measured on, and how, with one entry per run, the warm-up runs included (Section 12).

The same cells run without the environment, through the driver `runEvalCell` of `src/test/typescript/utils/eval-reporter.ts`, which takes the variables as an object; that is also where a level of granularity other than the default is given.

## 7. The operation log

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

Lines of a cell of the oracle from Fabric to Besu:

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

The configuration names what the escrow stores for each entry of the plan, under `migrationGranularity`.

| Level | Stored for each entry | Entry point |
|---|---|---|
| `packed` (the default) | The key and the value. | `stage` |
| `digest` | The key identifier and the digest of the entry, in a block with one proof. | `stageBatch` |
| `packed-digest` | One bit, in a block with one proof; the user writes the value by claiming the entry after the commit. | `stageBatch`, `claim` |
| `full` | The whole history. Refused: no history is replayed. | none |

A block is aligned and complete, and holds at most `stageBatchSize` entries, sixteen by default.
At `digest` a block carries the body of each of its entries, the bytes its leaf hashes: the layer, the key and the digest of the value.
The escrow hashes each body as it is and reads the key out of it, so that the identifier it stores is bound to the leaf whose digest it stores under it.
A block whose keys are exchanged among its entries does not build the root that its proof names, and is refused with `proof-invalid`.
At packed digest the users claim their entries after the run, outside its timed window and after its costs were taken: each claim is a transaction of its own, logged like a call of the run, and its cost stands apart from the costs of the run in the report.

## 9. MigrationCapable contracts

A contract of the source that implements the interface is a source of a migration:

```solidity
error WriteAfterDecommission();

interface IMigrationCapable {
    event SnapshotTaken(bytes32 indexed root, uint256 entryCount, uint64 height);
    event Decommissioned(uint64 height);
    function snapshot() external returns (bytes32 root, uint256 entryCount);
    function snapshotState() external view returns (bytes32 root, uint256 entryCount, uint64 height);
    function decommission() external;
    function isDecommissioned() external view returns (bool);
}
```

`snapshot()` commits the state of the contract as it stands, with the height of its transaction.
The members read the scope against that root, at the cut-off height.
`decommission()` closes the contract for writes for good; the anchor calls it once the target has committed, and proves the closure with a write the contract refuses.
After the decommission a write to the token reverts with `WriteAfterDecommission()`, and a `put` to the key-value store with `NamespaceMigrated()`: the anchor proves the closure with a transfer on the token and with a `put` on the store.

`AresKVStore` and `AresMigrationToken` implement the interface.
The token is a minimal ERC-20 whose transfers write a constant number of slots; its `getAll()` answers in the wire format of the key-value store, so that one reader serves both.

Several contracts may form one source.
The key of each entry is then qualified by the name of its contract, `<name>/<key>`, and the view commits to one root over all of them, each contract held to its own snapshot.

## 10. Using the core as a library

The core talks to the ledgers through three ports, `ILedgerReader`, `ISourceLedgerAnchor` and `ITargetLedger`, which the package's adapters implement.
The shortest migration uses the in-memory ledger and the in-memory escrow of the package; this example runs as a unit test (`ares-readme-example.test.ts`):

```ts
import {
  AresMigrationRun,
  InMemoryLedger,
  InMemoryTargetLedger,
  generateMemberKeyPair,
  inMemoryOperationLog,
  judgeVerifies,
} from "@hyperledger-cacti/cactus-plugin-ares-migration";

/** One migration of two keys, from an in-memory source to an in-memory escrow. */
async function migrate(): Promise<boolean> {
  // Four members with a quorum of three: one of them may be Byzantine.
  const memberIds = ["M1", "M2", "M3", "M4"];
  const members = memberIds.map((memberId) => ({
    memberId,
    keyPair: generateMemberKeyPair(memberId),
  }));
  const pubKeyring = Object.fromEntries(
    members.map((member) => [member.memberId, member.keyPair.publicKey]),
  );

  // The source holds two keys; height 1 is the cut-off height.
  const source = new InMemoryLedger({ ledgerId: "source" });
  source.appendBlock({ k1: "value-1", k2: "value-2" });

  // The escrow: the four members may act on it, and three of them are a quorum.
  const target = new InMemoryTargetLedger({
    ledgerId: "target",
    committee: memberIds,
    quorum: 3,
  });

  // Every member reads the source with a reader of its own.
  const readers = members.map((member) => ({
    ...member,
    reader: source.createReader({
      readerId: member.memberId,
      keyPair: member.keyPair,
      visibility: { kind: "public" },
    }),
  }));

  // The operations of the run are kept in memory here.
  const { log, operations } = inMemoryOperationLog("example");
  const run = new AresMigrationRun({
    config: {
      migrationId: "example-1",
      sourceLedgerId: "source",
      targetLedgerId: "target",
      committee: memberIds,
      scope: ["k1", "k2"],
      cutoffHeight: 1,
      confirmationBufferDepth: 0,
      endorsementQuorumSize: 3,
      adversaryModel: "byzantine",
      maxFaults: 1,
      identityMap: {},
      escrowCodeDigest: "the-digest-of-the-code-of-the-escrow",
    },
    members: readers,
    pubKeyring,
    sourceAnchor: source,
    targetLedger: target,
    operationLog: log,
  });

  const outcome = await run.execute();
  // The run committed, an independent verifier accepts its evidence, and the log holds every step.
  return (
    outcome.status === "committed" &&
    judgeVerifies(outcome.evidence, pubKeyring) &&
    operations.length > 0
  );
}
```

To migrate a real ledger, give the run an adapter of that ledger in place of the in-memory objects: `JsonRpcTargetLedger` for an escrow deployed on an EVM node, `CapabilityReader` and `CapabilityAnchor` for a contract that implements `IMigrationCapable`, or a `LedgerAdapterSet` built from a ledger descriptor.
`options.operationLog` may be left out; a run without a log does not number or hand over anything.

## 11. Known limits

- The committee runs in one process.
  Endorsements are assembled in that process; a committee spread over several nodes is not part of the package.
- The Besu and Fabric ledgers of the demos and of the evaluation cells are simulated facades, built over the shapes the connectors put on the wire.
  The gas they report is a documented model (the header of `simulated-besu-ledger.ts`), and a refused call burns none of it.
  The EVM node path is the real one: it sends signed transactions and reads their receipts.
- The adapters stop at simulation where the code says `TODO-MVP`: the registry constructs simulated facades where no facade is injected, the re-grant of `ORACLE_ROLE` at a redeploy is recorded rather than sent, and a real Fabric connector does not serve the roots of past heights cheaply.
- The Fabric chaincode is compiled by the suites, and its rules, its hashing and its tree are run against those of the core; it has not been deployed to a Fabric network by them.
- The escrow does not record who staged a block, and the abort of a run on a refused block names the member whose turn it was to write.
  At `digest` the escrow binds each identifier to the leaf whose digest it stores under it, and refuses a block whose keys are exchanged among its entries, so a run that delivered another state than the plan's means a fault of the check of the escrow itself.
  The verifier refuses the outcome of such a commit and names no member, because the escrow is not a member.
  The self-check, where a run carries it, names each key that holds another digest.

## 12. Running a campaign

A campaign is an experiment of the evaluation run from one command, so that a run can be repeated and every figure traced to the code, the machine and the order of runs that measured it.
Three commands of the package carry it: the runner, which runs the cells; the tables, which turn the reports into CSV; and the figures, which draw the tables.
Each runs from the directory of the package.

### The experiments

The experiments are data in `src/test/typescript/utils/experiments.ts`: one constant per experiment, a list of what its cells vary, and nothing else in the package names a cell of a grid.
A cell of the campaign is a cell of Section 6 on one of two ledgers, named by the variable `ledger`: `simulated`, the pair of simulated facades, or `node`, a local EVM node.
Every cell of the campaign gets 20 measured runs after 2 warm-up runs and runs with the seed 1; a cell whose line in the grid says nothing of the committee assembles four members with a quorum of three.
These are the constants of that module, `CAMPAIGN`.
Each cell belongs to a band, which names the size of its state (`1,000 entries`, for instance); the runner takes the band as an attribute of the cell and estimates a cell by the cells of its band.
The reference cell, where the committee and the fault are varied, is 1,000 entries in ten contracts of 100 holders, at `packed`.

| Experiment | What its cells vary | Cells, on both ledgers |
|---|---|---|
| `1`, cost by state size and by level | Seven shapes of the state, each at the three levels of Section 8: 1 entry; 10 entries and 100 entries in one contract; 100 entries in ten contracts; 1,000 entries in one contract, in ten and in a hundred | 21 × 2 = 42 |
| `2`, cost by committee size | The committee: 1, 3, 4, 7, 10, 13, 16 and 19 members, at the reference cell | 8 × 2 = 16 |
| `3`, exit under violations | The fault: the seventeen of the catalogue (`src/test/typescript/utils/eval-faults.ts`), each on a committee of four with one member at fault, and on a committee of seven with one and with two members at fault; the writer that delays a transaction and the view that never answers also at waits of 1, 5, 15 and 60 seconds on the committee of seven with two members at fault, and at the wait of 5 seconds on the other two | 57 × 2 = 114 |
| `4`, cost of the oracle by level | The oracle of 1,000 records in one contract, which are 1,001 entries with its nonce, at the three levels, on the committee of four | 3 × 2 = 6 |

Nothing above 1,000 entries is measured: 178 cells in all, of which 176 are distinct, since the first two experiments share the reference cell on the committee of four.
A silent prepare and a silent approve are measured at no wait: the rounds of the escrow end at their quorum before the members at fault, the last of the committee, so their call is never made and no wait takes a hand in them.
The quorum is that of the committee by rule: a committee of one needs its only member, three members take two, and every other committee of the design stands on 3f + 1 members and commits on 2f + 1.
An experiment is changed, or another is added, in that module alone: the runner takes the cells of an experiment as it finds them.

### Running an experiment

```bash
# one invocation of the first experiment on the simulated pair: bands of cells while they fit the chunk
yarn eval:run --experiment 1 --ledger simulated --report-dir ../../local/reports/eval/campaign --chunk-minutes 60
# the invocation that follows takes up where this one stopped; repeat it until nothing remains
yarn eval:run --experiment 1 --ledger simulated --report-dir ../../local/reports/eval/campaign --chunk-minutes 60
# the cells whose name contains a text: here the cell of 1,000 entries in one contract, at its three levels
yarn eval:run --experiment 1 --ledger simulated --report-dir ../../local/reports/eval/campaign --only token-H1000-K0-C1-N4-Q3
```

A campaign has a directory of its own, given to the runner by `--report-dir`.
The tables and the figures take every report the directory holds, so the directory of the single cells of Section 6 would mix theirs in.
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
A sweep is resumed only under the code and the options it began with, which its journal records: the fingerprint of every file under `src/`, `scripts/` and `foundry.toml`, and a digest of the experiment, its cells, the runs, the warm-ups, the seed, the ledger and the options of the scenarios.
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

A cell on the node needs anvil (Foundry) on the `PATH` and the compiled contracts (Section 3): every run builds a scenario of its own and starts a node for it.
The node keeps the states of its older blocks in a cache of its own under the temporary directory of the system, which goes with the node.
Anvil puts that cache under `~/.foundry/anvil/tmp` by default and removes it for no node: about 2 GB for a cell of 1,000 entries, which a campaign would leave behind a thousand times.
A node that was killed before it ended leaves its directory behind, and an anvil whose run died keeps running and holding its directory: `yarn campaign:clean` lists what is left and says what holds it, and `--apply` removes what no anvil holds (Section 13).
Select the simulated pair with `--ledger simulated` to measure it alone.

### What a cell leaves behind

Every cell that wrote its report leaves three files in the directory of the report, a line in a fourth that the cells of the directory share, and its lines in the journal of the sweep that measured it:

- `<name>.json` and `<name>.operations.jsonl`: the report and the operation log (Section 6).
- `<name>.manifest.json`: what the report was measured on, and how.
- `registry.jsonl`: one line per cell that finished, in the order they finished; appended to, never rewritten.
- `experiment-<n>-sweep-<k>.journal.jsonl`: one line per run of the sweep that ended, from which an invocation resumes the sweep (Running an experiment).

The manifest holds the version of its shape; the variables of the cell as it ran; its ledger; the order in which its runs executed; the software (the version of Node, the name and the version of the package, the commit of `HEAD`, whether the tree of the package differed from it, and the versions of forge and of the Solidity compiler when forge is on the `PATH`); the hardware (the platform, the release of its kernel, the architecture, the model and the number of its processors, and its memory); and one entry per run, the warm-up runs included: its name, when it started, how long it took and how it ended.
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

Each table has a header and a fixed order of columns, and follows RFC 4180: a field is quoted when it holds a comma, a double quote or a line break, and a field with no value is empty.
The logs are read line by line, never held whole; the tables are written to temporary files and renamed once every line is in them.
The warm-up runs are in the three tables that come off the logs, under names that say what they are (`<cell>/warmup-N`), and in none of the statistics.
A cost in USD stands beside each gas of `runs.csv`: the gas at 0.047 gwei and at 1,500 USD for an ether, the two constants `GAS_PRICE_GWEI` and `ETH_USD` of `src/test/typescript/utils/eval-csv.ts`, and nowhere else; the figure in gas reads the price off the table and holds none of its own.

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

### The figures

```bash
yarn eval:plots --csv-dir ../../local/reports/eval/campaign/csv --out-dir ../../local/reports/eval/campaign/figures
```

The command reads the tables and writes five figures under `--out-dir`, each as a PDF, as a PNG (300 dots per inch, or the number `--dpi` gives) and as a CSV of the numbers it drew (`<figure>.data.csv`), so that every bar traces to its row.
Left out, the two directories are `csv/` and `figures/` in `local/reports/eval/` at the root of the repository.

| Figure | What it draws |
|---|---|
| `fig-latency-by-entries` | The latency by phase against the number of entries, one panel per ledger, the levels side by side at each number of entries; the throughput as a line on the axis at the right; and the baseline of the single operator as a line on the panel of the node |
| `fig-latency-by-committee` | The latency by phase against the size of the committee, in three panels per ledger: the totals as stacked bars; the same per member, with the line fitted to them; and the fixed cost and the cost per member of each phase, with their 95% intervals |
| `fig-gas-per-entry` | The gas of an entry by entry point and by level, against the number of entries, with what it costs in USD on the axis at the right; the claims of the users, which a run at packed digest leaves to them, are a band apart over the bar of the run |
| `fig-staging-call` | The cost of a staging call by level: its duration, and the gas of its transaction where the ledger meters it |
| `fig-verifier` | The verifier against the number of entries: its time of verification and of blame, and the sizes of the artifacts |

Cells with faults (fabricated views, a run meant to abort, a fault of the catalogue) are in no figure: `exit.csv` is their table.
Gas is read from the cells on the node alone, since the simulated target meters none, and a ledger has a panel of its own wherever a latency is drawn.
The axis in USD of the figure in gas is the gas at the price of `runs.csv`, tick for tick with the axis in gas; a table written before it held a price gives no axis in USD, and a table whose rows disagree on the price is refused.
A cell of one asset is never pooled with a cell of another: a figure against the number of entries has a row of panels per asset when the tables hold more than one.
The cost of a committee is a line through the medians of a phase, one point per size of the committee, fitted by ordinary least squares: its intercept is the fixed cost of the phase and its slope its cost per member.
Each interval is the 95% interval of Student's t for the coefficient, and the band around the line per member is the 95% confidence band of the line fitted to the top of the stack.
The style is that of the paper: serif fonts, the palette of Okabe and Ito, no title inside a figure (the caption is in the paper), and the units on the axes.

### The environment of Python

The figures need matplotlib, pinned in `scripts/eval/requirements.txt`; the fit against the entries needs numpy, which matplotlib brings.
Once, at the root of the repository, with Python 3.14:

```bash
python3 -m venv local/venv
local/venv/bin/pip install -r packages/cactus-plugin-ares-migration/scripts/eval/requirements.txt
```

`eval:plots` runs the figures with the Python of that environment, `local/venv`.
The unit suite draws the figures once, from tables made for that test, and skips that test when the environment is not there.

## 13. The campaign from one command

Section 12 runs a campaign with the scripts `eval:run`, `eval:post-process`, `eval:extrapolate` and `eval:plots`, one at a time.
One command does the same in order and takes up where it stopped: `scripts/eval-bun/eval.ts`, run with Bun.

```bash
# the whole campaign: setup, then run, then render
yarn campaign:all --report-dir ../../local/reports/eval/campaign

# or one step at a time
yarn campaign:setup --report-dir ../../local/reports/eval/campaign
yarn campaign:run --report-dir ../../local/reports/eval/campaign --experiment 1 --ledger simulated
yarn campaign:render --report-dir ../../local/reports/eval/campaign
yarn campaign:report --report-dir ../../local/reports/eval/campaign

# what the nodes left on the disk: listed; --apply removes what no anvil holds
yarn campaign:clean
yarn campaign:clean --apply
```

| Subcommand | What it does | Options |
|---|---|---|
| `setup` | Checks what the campaign needs and reports it; makes the directory of the reports and writes `setup.json` there | `--report-dir`, `--install`, `--smoke`, `--python` |
| `run` | Runs the experiments chunk after chunk, until every experiment asked for is settled | `--report-dir`, `--experiment`, `--ledger`, `--chunk-minutes`, `--max-hours`, `--only`, `--remeasure`, `--max-load` |
| `render` | Writes the tables of CSV, the extrapolation, the figures and the tables of the paper | `--report-dir`, `--out-dir`, `--skip-post-process`, `--python` |
| `report` | Prints, per experiment and per ledger, a markdown table of where its blocks stand: the blocks done, those that remain and the time they are estimated at from their probes; it starts nothing | `--report-dir`, `--experiment`, `--ledger`, `--only` |
| `clean` | Lists the caches of states that anvil kept on the disk, under its directory by default and under the temporary directory of the system, and says what holds each; with `--apply`, stops the anvils of the package whose parent is gone and removes the directories that no anvil holds | `--apply` |
| `all` | `setup`, then `run`, then `render` | the options of the three |

The six scripts of `package.json` are `campaign:setup`, `campaign:run`, `campaign:render`, `campaign:report`, `campaign:clean` and `campaign:all`.
`--report-dir` names the directory of the reports, `D`: `local/reports/eval` at the root of the repository when left out.
The paper and the tables and figures that `render` writes call a group of runs of one configuration a block; the names of the code and of the data files keep the older word (`cells.csv`, `eval-runner.ts` and its messages).
The blocks run in the runner alone (`scripts/eval/run-experiment.ts`), with the `node` that comes first on the `PATH`.
The table of `setup` names that Node: through Yarn it is the Node of Yarn, and the command run directly takes the one the shell selected.
A campaign keeps one Node from its first block to its last; the manifest of each block records it.
The command starts one chunk after the other and reads the state of each experiment between two chunks, so an invocation that was stopped is taken up where it stopped.
A block that fails does not stop the others: it is tried once more at the end.
`--max-hours` bounds one invocation.
It is looked at before each chunk, and a chunk that began is allowed to end.
`--only` keeps the blocks whose name holds a text, which is how one block runs alone.
A sweep takes the blocks of the line while their runs fit what remains of the chunk, and the first block even when its runs do not fit.
A sweep that does not fit is suspended when the budget is spent, and the chunk that follows resumes it.
A chunk that ends with the code `5` suspended a sweep: the campaign goes on from it, and the command ends with the code of what stopped it.
A block costs its probe once per slot: two warm-up runs, twenty measured runs and the twin run.
A block in a suspended sweep is estimated for the share of its slots that remain.
`--remeasure <text>` measures the blocks whose name holds the text again, as if they had never run (Section 12).
It is asked of the first chunk of each experiment that holds a block so named; a text that names no block of the experiments asked for is refused.
Every invocation adds its lines to `D/campaign.log` and records its outcome in `D/campaign-state.json`.

`setup --smoke` runs the smallest block once, into a temporary directory that is removed after: the shortest proof that the campaign can run on the machine.
`--install` makes the environment of Python and compiles the contracts when they are missing.
It downloads from the network, and nothing else in the command does.

`render` runs four steps in order: the post-processing, which writes the tables under `D/csv`; `extrapolate.py`; `render-figures.py`, which condenses the plots into three frames of several panels each, 7.0 inches wide, with the numbers of each panel in a CSV beside it; and `render-tables.py`, which writes six tables in LaTeX and in markdown.
The figures and the tables go under `--out-dir`, or under `D/output` when left out.
`--skip-post-process` keeps the tables under `D/csv` as they are.
A step that fails ends the rendering with its code.

`clean` reads two places: the directory of anvil under the home directory, `~/.foundry/anvil/tmp`, where anvil keeps a directory named `anvil-state-*` for each of its runs when it is given no `--cache-path`; and the temporary directory of the system, where each node of the package has a directory named `ares-anvil-*` made for it (Section 12).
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
          "limit: "Freemium plan: 200 million API credits a month; an account without a top-up."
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
