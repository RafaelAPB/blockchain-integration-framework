/*
 * Checks the endpoints of a chain: for each active one, the reads one at
 * a time, then one read through the pool. What each endpoint answered,
 * how long it took, and whether the endpoints agree come out as a markdown
 * table on the standard output. Nothing is sent but the reads.
 *
 *   yarn chains:check
 *   yarn chains:check --network ethereum --reads 5
 *   yarn chains:check --only public
 *   yarn chains:check --only account
 *
 * A public endpoint is always checked. An endpoint with an account is
 * checked when the variable of the environment that holds its credential
 * is set, and is one row that says "not set, skipped" when it is not.
 * The read through the pool goes to the endpoints that were kept.
 *
 * The exit code is 0 when every endpoint answered every read, the
 * endpoints agree, and the pool served its read; 1 otherwise, and 2 when
 * the arguments are refused or the chain is not one the registry holds.
 */

import {
  chainCheckExitCode,
  checkChainEndpoints,
  formatChainCheck,
  parseCheckArguments,
} from "../../src/main/typescript/chains/check-rpc";

async function main(): Promise<void> {
  const args = parseCheckArguments(process.argv.slice(2));
  const check = await checkChainEndpoints({
    network: args.network,
    reads: args.reads,
    only: args.only,
  });
  process.stdout.write(formatChainCheck(check));
  process.exitCode = chainCheckExitCode(check);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
});
