#!/usr/bin/env bash
#
# Compiles the Solidity contracts of the Ares migration plugin
# (src/main/typescript/contracts/: IMigratable.sol, IMigrationCapable.sol,
# AresKVStore.sol, AresMigrationToken.sol, AresEscrow.sol, the AresKvTree
# library shared by the two contracts that take a snapshot, and
# AresPlainStore.sol) with Foundry, for the ledger connectors that deploy the
# escrow and the Migratable contracts on an EVM node, and for the suites that
# measure the escrow against the plain store.
#
#   yarn run build:contracts
#
# The project is foundry.toml at the root of the package: the sources stay in
# place and the artifacts (ABI and bytecode of every contract) go to
# dist/foundry/out/, which git ignores. The compiler is the solc that Foundry
# caches locally (0.8.20); nothing is downloaded and no dependency is fetched.
# The tests of the escrow run with `yarn run test:solidity` (forge test).

set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v forge > /dev/null 2>&1; then
  echo "compile-contracts.sh: forge (Foundry) is not on PATH" >&2
  exit 1
fi

forge build
echo "Artifacts:"
find dist/foundry/out -name "*.json" -maxdepth 2 | sort
