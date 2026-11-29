// SPDX-License-Identifier: Apache-2.0

/*
 * Demo entrypoint: migrating the SATP oracle from fabric -> besu over the
 * (simulated) ledger adapters, printing a readable transcript of the
 * protocol run. Usage: yarn demo:fabric-to-besu
 */

import { runDemoTranscript } from "./ares-demo";

// The run awaits its ledgers; a rejected demo fails the process with its
// error (Node exits 1 on an unhandled rejection).
runDemoTranscript({ direction: "fabric-to-besu" }).then((exitCode) => {
  process.exitCode = exitCode;
});
