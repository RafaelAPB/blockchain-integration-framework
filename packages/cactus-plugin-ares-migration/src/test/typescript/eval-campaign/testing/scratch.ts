/*
 * The directories the tests make under the temporary directory of the
 * system, and their removal. A test file removes them once its tests are
 * over, whether they passed or failed: no run of the tests leaves a
 * directory behind.
 *
 * The module is loaded once for each test file that asks for it, and
 * remembers the directories for that file alone. Only a directory directly
 * under the temporary directory of the system, named as the tests name
 * theirs, is remembered or removed: nothing else is touched.
 */

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** What the name of every directory of the tests begins with. */
const PREFIX = "ares-eval-bun-";

/**
 * The directories made since the module was loaded, with those a test asked
 * to be removed.
 */
const made: string[] = [];

/**
 * Whether a directory is one of the tests: directly under the temporary
 * directory of the system, and named as the tests name theirs.
 */
function isOneOfTheTests(directory: string): boolean {
  return (
    path.dirname(directory) === path.resolve(os.tmpdir()) &&
    path.basename(directory).startsWith(PREFIX)
  );
}

/**
 * Makes a directory under the temporary directory of the system, named
 * with the label, and remembers it.
 */
export function makeScratchDirectory(label: string): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), `${PREFIX}${label}-`));
  rememberScratchDirectory(directory);
  return directory;
}

/**
 * Remembers a directory a test made in another way (the entry made it, in
 * a process of its own), so that it is removed with the others. A
 * directory that is not one of the tests is refused.
 */
export function rememberScratchDirectory(directory: string): void {
  if (!isOneOfTheTests(directory)) {
    throw new Error(
      `${directory} is not a directory of the tests: only a directory under ${os.tmpdir()}, named ${PREFIX}…, is removed`,
    );
  }
  made.push(directory);
}

/**
 * Removes every directory remembered since the module was loaded, and
 * forgets them. A test file calls it once its tests are over, whether they
 * passed or failed.
 */
export function removeScratchDirectories(): void {
  for (const directory of made.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}
