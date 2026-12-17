/*
 * Runs one invocation of an experiment of the evaluation campaign: band by
 * band, the cells of a band probed and then swept together while they fit
 * the chunk, and the state of the experiment written after every step and
 * after every run of a sweep, so that the next invocation takes up where
 * this one stopped. The decisions live in
 * src/test/typescript/experiments/utils/eval-runner.ts; this file is the
 * command.
 *
 *   yarn eval:run --experiment 1 --ledger simulated
 *   yarn eval:run --experiment 2 --chunk-minutes 30
 *   yarn eval:run --experiment 1 --only digest
 *
 * The cells are run in this process, in the foreground. What the runner
 * does as it goes goes to the standard error; the table of what ran, to
 * the standard output once the invocation is over. The exit code is 0 when
 * no cell failed and no ledger blocked the invocation, 1 when a cell
 * failed, 3 when a ledger the invocation selected cannot run in this build
 * (its cells wait), 4 when a cell remains whose probe the chunk is too
 * small to ever hold, 5 when a sweep is suspended (the chunk that follows
 * resumes it after the run that ended last), and 2 when the arguments are
 * refused or the state file is not one this runner reads.
 *
 *   --remeasure <text>   the cells whose name holds the text are measured
 *                        again as if they had never run
 *   --max-load <n>       a measured run that began under a 1-minute load
 *                        at or above n is noted
 */

import { defaultReportDir } from "../../src/test/typescript/experiments/utils/eval-reporter";
import {
  exitCodeOf,
  formatChunkTable,
  parseRunnerArguments,
  runChunk,
} from "../../src/test/typescript/experiments/utils/eval-runner";

async function main(): Promise<void> {
  const args = parseRunnerArguments(process.argv.slice(2), {
    reportDir: defaultReportDir(),
  });
  const report = await runChunk({
    experiment: args.experiment,
    reportDir: args.reportDir,
    chunkMinutes: args.chunkMinutes,
    only: args.only,
    ledger: args.ledger,
    remeasure: args.remeasure === "" ? undefined : args.remeasure,
    maxLoad: args.maxLoad,
    warmups: args.warmups,
    runs: args.runs,
    confidence: args.confidence,
    maxBlocks: args.maxBlocks,
    maxBatches: args.maxBatches,
    log: (line) => console.error(line),
  });
  const code = exitCodeOf(report);
  // The process ends once its table is out: a ledger or a reporter that
  // left a timer behind must not keep an invocation that is over alive.
  process.stdout.write(formatChunkTable(report), () => process.exit(code));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
});
