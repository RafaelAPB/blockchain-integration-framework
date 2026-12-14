---
description: "Use when working on the Ares blockchain migration plugin (cactus-plugin-ares-migration). Covers protocol modules, escrow/chaincode parity, BUNGEE view projection, Foundry contracts, evaluation campaigns, Docker runner, and reproducibility rules."
applyTo: "packages/cactus-plugin-ares-migration/**"
---
# Ares Migration Plugin (`cactus-plugin-ares-migration`)

Reference implementation of the Ares fault-tolerant blockchain state migration
protocol (Agreement, Initialization, Migration) over ledger seam interfaces,
with Besu/EVM and Fabric adapters, Solidity and Fabric chaincode escrows,
public-key accountability verifier (`judge.ts`), and reproducible evaluation
campaign runner.

Consult [`packages/cactus-plugin-ares-migration/AGENTS.md`](../../packages/cactus-plugin-ares-migration/AGENTS.md)
and [`packages/cactus-plugin-ares-migration/README.md`](../../packages/cactus-plugin-ares-migration/README.md)
before making code or evaluation changes.

## Package Layout

```text
packages/cactus-plugin-ares-migration/
  AGENTS.md                         — Agent guardrails, gates, and campaign rules
  README.md                         — Architecture, API, campaign, and reproducibility guide
  foundry.toml                      — Foundry config (solc 0.8.20, Paris EVM, isolate=false)
  eval-runner.Dockerfile            — Self-contained multi-arch campaign runner container
  eval-runner.Dockerfile.dockerignore — Scoped BuildKit context filter (~15 MB)
  scripts/
    compile-contracts.sh            — Compiles Solidity contracts into dist/foundry/out/
    write-escrow-fixture.ts         — Regenerates differential escrow test fixtures
    chains/                         — RPC endpoint health check and local relay scripts
    eval/                           — Runner (run-experiment.ts), CSV post-processor,
                                      OLS extrapolation, and aresfig PDF/PNG/table renderers
    eval-bun/eval.ts                — Unified Bun CLI (setup, run, report, render, clean, all)
  src/main/typescript/
    public-api.ts / index.ts        — Stable barrel exports (use `export type` for interfaces)
    plugin-ares-migration.ts        — ICactusPlugin wrapper and factory
    protocol/                       — AresMigrationRun, AresConfig, state machine, code pins
    views/                          — Cut-off readers, BUNGEE snapshot projection, merge
    migration/                      — Plan builder, plan-digest.ts, escrow-rules.ts, baseline
    cryptography/                   — Canonical encoding, Keccak-256, secp256k1, Merkle trees
    evidence/                       — Signed records, RunLog, operation log, judge.ts, invariants
    ledgers/                        — Simulated Besu/Fabric & JSON-RPC EVM adapters + oracle/token helpers
    chains/                         — Data-driven chain definitions and failover RpcPool
    contracts/                      — AresEscrow.sol, AresKVStore.sol, AresMigrationToken.sol,
                                      AresPlainStore.sol, AresKvTree.sol, IMigratable.sol,
                                      IMigrationCapable.sol
    chaincode/ares-kv/              — Standalone TypeScript Fabric chaincode
  src/test/
    solidity/                       — Foundry escrow, tree, and gas suites + differential fixtures
    typescript/demo/                — Runnable end-to-end migration transcripts (`yarn demo:*`)
    typescript/utils/               — Shared core test harnesses, fuzzers, fixtures, LocalEvmNode
    typescript/{unit,integration}/  — Fast Jest unit (57) and adapter integration (7) suites
    typescript/experiments/         — Evaluation cell suites, `scenarios/` (`eval-scenario.ts`,
                                      `eval-node-scenario.ts`), `utils/` (`eval-*`, `experiments.ts`),
                                      and `eval-campaign/` (`eval.ts` CLI implementation)
```

## Critical Invariants

1. **Byte-identical chaincode files**:
   - `src/main/typescript/migration/escrow-rules.ts` MUST equal `src/main/typescript/chaincode/ares-kv/chaincode-typescript/src/escrow-rules.ts`.
   - `src/main/typescript/migration/plan-digest.ts` MUST equal `src/main/typescript/chaincode/ares-kv/chaincode-typescript/src/plan-digest.ts`.
   - Always verify both pairs with `cmp` after any edit to either side.
2. **BUNGEE view-construction boundary**:
   - Ares projects BUNGEE `Snapshot`/`State` bins only at an independently verified source cut-off height and verifies inclusion openings against the anchored source state root.
   - Never substitute BUNGEE time intervals or BUNGEE proof-metadata Merkle roots for Ares heights or state-root proofs.
3. **Protocol quorum & blame attribution**:
   - Protocol runs require `endorsementQuorumSize === Math.ceil((2 * n + 1) / 3)`.
   - Member silence or omission is recorded as absence, never Byzantine blame; `judge.ts` attributes blame only from signed/verifiable conflicting or invalid records.
4. **Solidity EVM compatibility**:
   - Keep `solc = "0.8.20"`, `evm_version = "paris"` (avoids `PUSH0` for London-EVM Besu compatibility), and `isolate = false` in `foundry.toml`.
5. **Bun compatibility**:
   - `scripts/eval-bun/eval.ts` executes under Bun's single-file transpiler; re-export TypeScript interfaces and type aliases with `export type { ... }`.
6. **Anvil path resolution**:
   - `findAnvil()` (`src/test/typescript/utils/local-evm-node.ts`) checks `$HOME/.foundry/bin/anvil` directly, whereas `setup.ts` (`src/test/typescript/experiments/eval-campaign/setup.ts`) resolves `forge` and `anvil` on `PATH`. Container and host environments must provide both.
7. **README & MkDocs synchronization**:
   - `docs/docs/cactus/packages/cactus-plugin-ares-migration.md` uses `--8<-- "packages/cactus-plugin-ares-migration/README.md"`. Update `README.md` only, keep intra-document `#anchor` links valid, and keep `## Table of Contents` synchronized with numbered `## <N>.` headings (`ares-readme-example.test.ts` enforces both TOC parity and compilation of Section 10's TypeScript example).

## Evaluation & Reproducibility Discipline

- **Check for live runs first**: Never edit `CODE_ROOTS` (`src/`, `scripts/`, `foundry.toml`, `package.json`, or `cactus-plugin-bungee-hermes` `view-model`) or run builds/tests while a campaign chunk is executing; changing `codeFingerprint()` invalidates suspended sweep journals, and host CPU load `>= 5` taints measured runs (`--max-load 5`).
- **Clean git state for campaigns**: `eval-environment.ts` records `git rev-parse HEAD` and `git status --porcelain --untracked-files=normal -- .` in every `<block>.manifest.json`. Reproducible paper runs require `software.dirty === false`.
- **Docker runner**: Keep `eval-runner.Dockerfile` and `eval-runner.Dockerfile.dockerignore` aligned with `CAMPAIGN_NODE_VERSION` (`24.22.1` in `setup.ts`), `foundry.toml` (`solc = "0.8.20"`), `scripts/eval/requirements.txt` (Python `3.14.6`), and `CODE_ROOTS` so `codeFingerprint()` inside the container matches bare metal byte-for-byte.
