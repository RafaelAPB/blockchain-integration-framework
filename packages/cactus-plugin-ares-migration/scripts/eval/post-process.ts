/*
 * Writes the reports and the operation logs of a directory of cells as
 * six CSV tables under csv/ in that directory: runs.csv, calls.csv,
 * receipts.csv, events.csv, cells.csv and exit.csv. The tables are read
 * off the files, line by line for the logs, so that the cells need not run
 * again; the frames read them. The tables themselves live in
 * src/test/typescript/experiments/utils/eval-csv.ts; this file is the command.
 *
 *   yarn eval:post-process
 *   yarn eval:post-process --report-dir ../../local/reports/eval/campaign
 *   yarn eval:post-process --only token-H1000-K0-C1-N4-Q3
 *
 * The tables hold the cells whose name contains the text of --only, and
 * every cell of the directory when it is left out; a run replaces the six
 * tables whole. The exit code is 0 when the tables are written, and 2 when
 * the arguments are refused, no cell is matched, a log cannot be read, or
 * a report names a fault the exit table cannot read.
 */

import {
  formatTablesSummary,
  parsePostProcessArguments,
  writeCsvTables,
} from "../../src/test/typescript/experiments/utils/eval-csv";
import { defaultReportDir } from "../../src/test/typescript/experiments/utils/eval-reporter";

async function main(): Promise<void> {
  const args = parsePostProcessArguments(process.argv.slice(2), {
    reportDir: defaultReportDir(),
  });
  process.stdout.write(
    formatTablesSummary(
      await writeCsvTables({
        reportDir: args.reportDir,
        only: args.only,
        confidence: args.confidence,
      }),
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
});
