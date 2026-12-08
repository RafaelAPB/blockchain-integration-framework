/*
 * A relay for a node that forks: it listens on the loopback interface and
 * forwards every request to the pool of a chain, so that a node that
 * takes one URL to fork from fails over through the pool. It runs in the
 * foreground of whoever started it.
 *
 *   yarn chains:relay
 *   yarn chains:relay --port 8546 --network ethereum --order public-first
 *
 * and the node is given the URL the relay prints:
 *
 *   anvil --fork-url http://127.0.0.1:8546
 *
 * Each request that changes endpoint prints one line on the standard
 * error: the provider it left, how that endpoint failed, and the provider
 * it goes to; never a credential. When the relay is stopped, the
 * statistics of every endpoint come out as a markdown table on the
 * standard output. The exit code is 0 when it is stopped, and 2 when the
 * arguments are refused, the chain is not one the registry holds, or the
 * port cannot be listened on.
 */

import {
  formatFailover,
  formatStatistics,
  parseRelayArguments,
  startRpcRelay,
} from "../../src/main/typescript/chains/rpc-relay";

async function main(): Promise<void> {
  const args = parseRelayArguments(process.argv.slice(2));
  const relay = await startRpcRelay({
    port: args.port,
    network: args.network,
    poolOptions: {
      order: args.order,
      onFailover: (event) => console.error(formatFailover(event)),
    },
  });
  console.error(`rpc relay for "${relay.chain}" listening on ${relay.url}`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(formatStatistics(relay.statistics()), () => {
      relay.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
});
