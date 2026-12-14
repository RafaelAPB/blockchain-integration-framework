# AGENTS.md — `@hyperledger-cacti/cactus-plugin-ares-migration`

Machine-readable guidance for AI coding and evaluation agents working in
`packages/cactus-plugin-ares-migration`.

Inherits all repository-wide rules from [`../../AGENTS.md`](../../AGENTS.md)
(no `git commit`, `git push`, `git rebase`, `git tag`, `git clean -f`,
`--no-verify`, `HUSKY=0`, or DCO trailers without explicit human authorization).

## Live Campaign & Measurement Guardrails

Always check whether an evaluation chunk is running before building, testing,
or editing files:

```bash
ps -axo pid,ppid,etime,command | grep -E 'eval\.ts|run-experiment|anvil' | grep -v grep
```

1. **Protect `CODE_ROOTS` during active/suspended campaigns**:
   `codeFingerprint()` (`src/test/typescript/experiments/eval-campaign/codes.ts`) hashes
   every file under:
   - `src/`
   - `scripts/`
   - `foundry.toml`
   - `package.json`
   - `../cactus-plugin-bungee-hermes/view-model/package.json`
   - `../cactus-plugin-bungee-hermes/src/main/typescript/view-model.ts`
   - `../cactus-plugin-bungee-hermes/src/main/typescript/view-creation/`
   - `../cactus-plugin-bungee-hermes/dist/lib/main/typescript/view-model.js`
   - `../cactus-plugin-bungee-hermes/dist/lib/main/typescript/view-creation/`

   Any byte change, addition, or deletion under `CODE_ROOTS` changes the
   fingerprint and forces any suspended sweep (`experiment-<n>-sweep-<k>.journal.jsonl`)
   to be set aside under `superseded/` and restarted from run 0.
2. **Keep the tree clean for paper-grade runs**:
   `readSoftware()` (`src/test/typescript/experiments/utils/eval-environment.ts`) executes
   `git status --porcelain --untracked-files=normal -- .` inside the package
   when writing `<block>.manifest.json`. Modified or untracked files mark
   `software.dirty: true`.
3. **One heavy process at a time**:
   Never run `tsc`, `jest`, `forge`, `docker build`, or a second measurement
   while an evaluation chunk is running. Before starting a measurement (only on
   explicit user instruction), verify `uptime` 1-minute load `< 5.0`, swap
   `< 2 GB` (`sysctl vm.swapusage` / `free -h`), `~/.foundry/anvil/tmp` empty
   (`eval.ts clean`), and ~3 GB free disk space.
4. **Never get explicit measurements or Docker containers started by assumption**:
   Long campaigns, remeasurements, and the Docker-backed Besu integration suite
   (`ares-besu-all-in-one.test.ts`) require explicit human confirmation.
5. **Shell-guard safety on report directories and suite names**:
   Never run `ls` on a campaign report directory or inline raw block/demo names
   that trigger secret-pattern guards in shell one-liners. Inspect progress with
   `bun run scripts/eval-bun/eval.ts report --report-dir <D>`, read JSON/JSONL
   manifests via scripts, and filter blocks with substrings such as
   `--only H1000-K0-C1-N4-Q3`.

## Architecture & Non-Negotiable Invariants

| Area | Invariant | Key Files |
|------|-----------|-----------|
| **Escrow & plan parity** | Core TypeScript and standalone Fabric chaincode copies MUST stay byte-for-byte identical (`cmp`). | `src/main/typescript/migration/escrow-rules.ts` ↔ `src/main/typescript/chaincode/ares-kv/chaincode-typescript/src/escrow-rules.ts`<br>`src/main/typescript/migration/plan-digest.ts` ↔ `src/main/typescript/chaincode/ares-kv/chaincode-typescript/src/plan-digest.ts` |
| **Runtime code pins** | `planGeneratorCodeDigest()` and `simulatedRuntimeCodeDigest()` hash `require.resolve(...)` bytes of plan/escrow modules at load time; edits change protocol config pins. | `src/main/typescript/protocol/code-digests.ts` |
| **BUNGEE view projection** | Readers project height-pinned BUNGEE `Snapshot`/`State` bins at a ledger-verified cut-off height with source state-root openings. Never substitute BUNGEE timestamps or proof-metadata roots for Ares heights or inclusion proofs. | `src/main/typescript/views/bungee-view.ts`, `src/main/typescript/ledgers/kv-view.ts`, `src/main/typescript/ledgers/capability.ts` |
| **Quorum & accountability** | Protocol runs require `endorsementQuorumSize === Math.ceil((2 * n + 1) / 3)`. Silence/omission is recorded as absence, never Byzantine blame; `judge.ts` blames a member only on signed/attributable evidence. | `src/main/typescript/protocol/ares-cfg.ts`, `src/main/typescript/evidence/judge.ts` |
| **Solidity & EVM target** | `foundry.toml` pins `solc = "0.8.20"`, `evm_version = "paris"` (no `PUSH0`, preserving London-EVM Besu compatibility), and `isolate = false` (gas suite accounts for tx overhead explicitly). | `foundry.toml`, `src/main/typescript/contracts/*.sol`, `src/test/solidity/*.t.sol` |
| **Anvil binary resolution** | `findAnvil()` resolves `$HOME/.foundry/bin/anvil` directly, while `checkFoundry()` checks `forge` and `anvil` on `PATH`. Both locations must exist in host and container setups. | `src/test/typescript/utils/local-evm-node.ts`, `src/test/typescript/experiments/eval-campaign/setup.ts` |
| **Bun `export type` rule** | `scripts/eval-bun/eval.ts` runs under Bun (single-file transpilation). Always use `export type { ... }` when re-exporting interfaces or type aliases. | `src/main/typescript/public-api.ts`, `scripts/eval-bun/eval.ts` |
| **README invariants** | `ares-readme-example.test.ts` compiles and executes the `ts` snippet under `## 10. Using the core as a library` and asserts `## Table of Contents` matches every `## <N>. <Title>` heading in order. MkDocs (`docs/docs/cactus/packages/cactus-plugin-ares-migration.md`) snippet-includes `README.md` directly — never duplicate it. | `README.md`, `src/test/typescript/unit/ares-readme-example.test.ts` |
| **Figure encoding rule** | "Shape coded, granularity per colour": colour encodes migration granularity (`packed` deep purple, `digest` gold, `packed-digest` mauve); hatches/markers encode phases/entry points; line styles encode ledger (`simulated` solid, `node` dashed). Inspect 300/600 DPI crops before accepting figure changes. | `scripts/eval/aresfig/style.py`, `scripts/eval/aresfig/frames.py` |

## Toolchain & Non-Destructive Quality Gates

Pin Node.js `24.22.1` (`CAMPAIGN_NODE_VERSION` in `setup.ts`), Bun, and Foundry
first on `PATH` and invoke tools directly with `node`/`bun` (never `npx`, which
can fetch from the network; avoid `yarn` wrappers during campaigns so Node does
not drift):

```bash
export PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$HOME/.bun/bin:$HOME/.foundry/bin:$PATH"
cd packages/cactus-plugin-ares-migration

# 1. Type-check into /tmp so dist/ in the working tree is untouched
node ../../node_modules/typescript/bin/tsc -p tsconfig.json \
  --outDir /tmp/ares-gate/tsc-out \
  --tsBuildInfoFile /tmp/ares-gate/tsc.tsbuildinfo \
  --declarationDir /tmp/ares-gate/tsc-types
node ../../node_modules/typescript/bin/tsc -p scripts/eval-bun/tsconfig.json \
  --tsBuildInfoFile /tmp/ares-gate/eval-bun.tsbuildinfo

# 2. Lint, Prettier check, and spellcheck
node ../../node_modules/eslint/bin/eslint.js --config ./eslint.config.mjs 'src/**/*.ts' --quiet
node ../../node_modules/prettier/bin/prettier.cjs --check --config ../../.prettierrc.js --ignore-path .prettierignore "src/**/*.ts" "scripts/eval-bun/*.ts"
(cd ../.. && node node_modules/cspell/bin.mjs lint --no-progress "packages/cactus-plugin-ares-migration/src/**/*.{js,ts}")

# 3. Byte-for-byte parity of core and Fabric chaincode rules
cmp src/main/typescript/migration/escrow-rules.ts src/main/typescript/chaincode/ares-kv/chaincode-typescript/src/escrow-rules.ts
cmp src/main/typescript/migration/plan-digest.ts src/main/typescript/chaincode/ares-kv/chaincode-typescript/src/plan-digest.ts

# 4. Solidity build & Foundry tests
forge build && forge test

# 5. Jest unit / integration / experiment suites (run in small batches with --runInBand)
NODE_OPTIONS=--max-old-space-size=4096 node ../../node_modules/jest/bin/jest.js \
  src/test/typescript/unit/ares-readme-example.test.ts \
  --runInBand --forceExit --config=jest.config-unit.js
NODE_OPTIONS=--max-old-space-size=4096 node ../../node_modules/jest/bin/jest.js \
  src/test/typescript/experiments/ares-eval-bun-args.test.ts \
  --runInBand --forceExit --config=jest.config-experiments.js
```

## Campaign CLI & Docker Runner

Single campaign entry point: `bun run scripts/eval-bun/eval.ts <subcommand>`
(`setup`, `run`, `report`, `render`, `clean`, `all`).

- **Exit codes**: `0` settled, `1` block failed after retry, `2` bad args /
  failed setup or render step, `3` ledger unavailable in build, `4` `--max-hours`
  budget spent (re-run the exact same command to resume).
- **Foreground chunk pattern**:
  ```bash
  caffeinate -i bun run scripts/eval-bun/eval.ts run \
    --report-dir ../../local/reports/<campaign> \
    --experiment 1 --ledger node --chunk-minutes 8 --max-hours 0.02 --max-load 5
  ```
- **Containerized runner (`eval-runner.Dockerfile`)**:
  Builds from the repository root using `eval-runner.Dockerfile.dockerignore`
  (~15 MB context, excluding `local/reports/`, `.git/`, `.yarn/cache/`, `dist/`,
  and `node_modules/`), bundling Node `24.22.1` (with native C `secp256k1`),
  Bun `1.4.4`, Foundry `1.5.1` (`forge`/`anvil`), offline `solc` `0.8.20`, and
  Python `3.14.6` (`scripts/eval/requirements.txt`). See
  [`README.md` Sections 13 and 15](./README.md#15-reproducing-the-evaluation)
  for full reproducibility workflows.
