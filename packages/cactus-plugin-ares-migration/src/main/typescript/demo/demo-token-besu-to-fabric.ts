// SPDX-License-Identifier: Apache-2.0

/*
 * Demo entrypoint: migrating an ERC-20 token that implements
 * IMigrationCapable from besu -> fabric over the (simulated) ledger
 * adapters. The token takes a snapshot, the members read the balances
 * against its root, the escrow delivers them, and the token is closed by
 * its decommission, proven by a transfer that is refused.
 * Usage: yarn demo:token-besu-to-fabric
 */

import { runDemoTranscript } from "./ares-demo";

// The run awaits its ledgers; a rejected demo fails the process with its
// error (Node exits 1 on an unhandled rejection).
runDemoTranscript({
  direction: "besu-to-fabric",
  asset: "token",
}).then((exitCode) => {
  process.exitCode = exitCode;
});
