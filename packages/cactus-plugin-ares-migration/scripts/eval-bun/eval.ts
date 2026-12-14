/*
 * The command of the evaluation campaign, as one entry: setup, run,
 * render, report, clean, all. The entry is thin: it hands the words of the
 * command to the library (src/test/typescript/experiments/eval-campaign),
 * writes what the library gives it, and ends with the code.
 *
 *   bun run scripts/eval-bun/eval.ts --help
 *   bun run scripts/eval-bun/eval.ts setup [--install] [--report-dir D]
 *   bun run scripts/eval-bun/eval.ts run --experiment all --chunk-minutes 30
 *   bun run scripts/eval-bun/eval.ts render
 *   bun run scripts/eval-bun/eval.ts report
 *   bun run scripts/eval-bun/eval.ts clean [--apply]
 *   bun run scripts/eval-bun/eval.ts all
 *
 * The command runs under Bun; the cells never do: every chunk is the
 * runner, started with Node, the process the validation runs measured in.
 * D is the directory of the reports: local/reports/eval at the root of the
 * worktree, or the directory --report-dir names.
 */

import { evalCommand } from "../../src/test/typescript/experiments/eval-campaign/main";

/** Writes a line to a stream, with its end of line. A line with nothing in it is the space between two parts of the output, and is written as any other. */
const line = (stream: NodeJS.WriteStream, text: string): void => {
  stream.write(`${text}\n`);
};

evalCommand(process.argv.slice(2), {
  out: (text) => line(process.stdout, text),
  err: (text) => line(process.stderr, text),
})
  .then((code) => {
    // The code is left to the process, which ends once its output is out:
    // what is still in a pipe is delivered before. An explicit exit would
    // end the process at once and lose it.
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
