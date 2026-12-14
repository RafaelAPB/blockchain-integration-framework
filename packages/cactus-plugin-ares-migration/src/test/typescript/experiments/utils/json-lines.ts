/*
 * Reading a file of JSON lines without holding it: one line at a time, as
 * the operation logs of the evaluation are read (millions of lines for a
 * cell of many entries) by the manifest beside a report and by the CSV
 * tables of a directory of reports.
 */

import { createReadStream } from "fs";
import { createInterface } from "readline";

/** Hands every line of the file to `onLine`, in order, the empty lines left out. A file that cannot be read rejects. */
export async function streamLines(
  file: string,
  onLine: (line: string) => void,
): Promise<void> {
  const lines = createInterface({
    input: createReadStream(file),
    // A line ends at a line feed; a carriage return before one belongs to
    // the operating system that wrote the file, not to the line.
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (line !== "") {
      onLine(line);
    }
  }
}
