/*
 * The codes of the command, and the fingerprint of its code.
 *
 * The exit codes are the same for every subcommand, so that a script that
 * calls the command branches on one set of numbers: a code says what became
 * of the work, never which subcommand ran.
 *
 * A process the command starts (the runner, a renderer) may end with a
 * code of its own; the command never passes it on as it is. The codes of
 * the runner mean the same as those of the command, with the one
 * exception of its 4, which the command reports as 2: no chunk of the
 * size given can hold a cell that remains, which is a refusal of the
 * arguments. Any other code is a failure of the process, and gives 2.
 *
 * The fingerprint says whether two invocations ran the same code. A sweep
 * that was suspended is resumed by the invocation that follows only when
 * the fingerprint it began under is the one of the tree it finds: the runs
 * that ended are stood beside the runs to come, and nothing may have
 * changed what a run measures in between. It covers every file under the
 * two trees that hold the code of the package, src and scripts, the
 * contracts and the tests included, and the recipe the contracts are
 * compiled with. BUNGEE is imported through its compiled model entry point,
 * so a rebuild of that dependency can also change the measured path.
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** The root of the package, where its src, its scripts and its Foundry project are: four directories above this file. */
export const PACKAGE_ROOT = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
);

export const EXIT = {
  /**
   * Every experiment asked for is settled; for all, the figures and the tables
   * are written too.
   */
  settled: 0,
  /**
   * A cell is still failed after it was tried once more; for clean, a
   * directory of states could not be removed.
   */
  cellFailed: 1,
  /**
   * The arguments were refused, the setup does not pass, a step of the
   * rendering failed, the runner ended a chunk with a code that is not its
   * own, or, for clean, the processes of the system could not be listed or
   * a place of the caches could not be read.
   */
  refused: 2,
  /** A ledger cannot run in this build, and its cells wait. */
  ledgerBlocked: 3,
  /** The time budget was spent before the end. */
  budgetSpent: 4,
  /**
   * A sweep is suspended: the budget of its chunk was spent over it, the
   * runs that ended are in its journal, and the chunk that follows resumes
   * it. A chunk ends with this code and the campaign goes on from it; the
   * command itself ends with the code of what stopped it, the budget spent
   * or a signal.
   */
  sweepSuspended: 5,
} as const;

/**
 * The code of a process that a signal ended: 128 and the number of the
 * signal, as a shell gives it (130 for an interrupt, 143 for a
 * termination). A signal the system does not number gives 128.
 */
export function exitOfSignal(signal: string): number {
  const numbers: Readonly<Record<string, number | undefined>> =
    os.constants.signals;
  return 128 + (numbers[signal] ?? 0);
}

/**
 * What the fingerprint covers, relative to the root of the package: the
 * tree of the sources, the tree of the scripts, and the file that says how
 * the contracts are compiled.
 */
export const CODE_ROOTS: readonly string[] = [
  "src",
  "scripts",
  "foundry.toml",
  "package.json",
  "../cactus-plugin-bungee-hermes/view-model/package.json",
  "../cactus-plugin-bungee-hermes/src/main/typescript/view-model.ts",
  "../cactus-plugin-bungee-hermes/src/main/typescript/view-creation",
  "../cactus-plugin-bungee-hermes/dist/lib/main/typescript/view-model.js",
  "../cactus-plugin-bungee-hermes/dist/lib/main/typescript/view-creation",
];

/**
 * The name of the directories a tool makes beside the sources it reads,
 * which hold what it built and follow the sources: left out of the
 * fingerprint, since they change when a tool runs and not when the code
 * does.
 */
const BUILT_DIRECTORIES: ReadonlySet<string> = new Set(["__pycache__"]);

/** Whether a file is one a tool built from a source, which the fingerprint passes over. */
function isBuilt(name: string): boolean {
  return name.endsWith(".pyc") || name.endsWith(".pyo");
}

/** Two texts by their characters, as every system compares them: the order of the fingerprint does not depend on the locale. */
function byCharacters(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Every file under a root of the package, or the root itself when it is a
 * file, by its path relative to the root of the package, in the order of
 * their paths whatever the file system returns: two trees that hold the
 * same files fingerprint the same on every system. A root that is not
 * there holds none.
 */
function filesUnder(packageRoot: string, relative: string): readonly string[] {
  const at = path.join(packageRoot, relative);
  const files: string[] = [];
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of [...entries].sort((left, right) =>
      byCharacters(left.name, right.name),
    )) {
      const within = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!BUILT_DIRECTORIES.has(entry.name)) {
          walk(within);
        }
      } else if (entry.isFile() && !isBuilt(entry.name)) {
        files.push(within);
      }
    }
  };
  if (statSync(at, { throwIfNoEntry: false })?.isFile() === true) {
    return [at];
  }
  walk(at);
  return files.sort(byCharacters);
}

/**
 * The fingerprint of the code of the package: the SHA-256, in hexadecimal,
 * of the path and the content of every file under its roots, in the order
 * of the paths. A file added, removed or edited, under src or under
 * scripts, or a change to the recipe of the contracts, gives another
 * fingerprint; a report, a build or a cache gives the same.
 */
export function codeFingerprint(packageRoot: string = PACKAGE_ROOT): string {
  const hash = createHash("sha256");
  for (const root of CODE_ROOTS) {
    for (const file of filesUnder(packageRoot, root)) {
      hash.update(path.relative(packageRoot, file));
      hash.update("\0");
      hash.update(readFileSync(file));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}
