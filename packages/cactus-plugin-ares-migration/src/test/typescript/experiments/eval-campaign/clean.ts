/*
 * The caches of states that anvil keeps on the disk, and how they are
 * cleaned.
 *
 * Anvil keeps on the disk the state of a block once it no longer holds it
 * in memory, and reads a state back for a call at a block that far back: a
 * run of a cell reads its source at the cut-off height, hundreds of blocks
 * behind its head. Given no --cache-path, anvil makes a directory of its
 * own for each of its runs under ~/.foundry/anvil/tmp, named
 * anvil-state-<day>-<month>-<year>-<hour>-<8 characters>, and removes it
 * for none: from 0.5 to 2.4 GB for the runs of a cell of 1,000 entries. A
 * node of the package is given a directory made for it under the temporary
 * directory of the system, ares-anvil-<6 characters>, which goes with the
 * node (utils/local-evm-node.ts); a node killed before it ends leaves its
 * directory, and an anvil whose parent died keeps running and holding it.
 *
 * The cleaning lists the directories of the two places and says what holds
 * each:
 *
 *   - an anvil holds the directory it names with --cache-path. It is an
 *     orphan when the process that started it is gone, its parent being the
 *     first process of the system: this comes to the nodes of the package
 *     alone, and only once the run that started them died;
 *   - every directory of the place by default is held while an anvil runs
 *     without --cache-path, since it writes in one of them;
 *   - a directory that changed within the last minute is left alone: a
 *     node makes its directory before its anvil is among the processes,
 *     and a cache that grows belongs to a run.
 *
 * Without --apply nothing is removed. With it the orphans of the package
 * are stopped first, then the directories that nothing holds are removed.
 * A directory that could not be removed is said, and nothing else is
 * touched: no file outside the two places, and no directory whose name is
 * not one of the two.
 */

import { readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXIT } from "./codes";
import { Run, capture } from "./process";
import { formatTable, formatTime } from "./report";

/** The place a directory of states is under. */
export type Place = "by-default" | "package";

/** The two places where the states of anvil are kept on the disk, by the name of each. */
export interface CachePlaces {
  /**
   * Where anvil keeps them when it is given no --cache-path: a directory of
   * its own for each of its runs, which it removes for none.
   */
  readonly "by-default": string;
  /**
   * The temporary directory of the system, under which each node of the
   * package has a directory made for it, which goes with the node.
   */
  readonly package: string;
}

/** What the directories of a place are named after; the rest of the name is anvil's. */
const PREFIX_OF: Readonly<Record<Place, string>> = {
  "by-default": "anvil-state-",
  package: "ares-anvil-",
};

const PLACES: readonly Place[] = ["by-default", "package"];

/** The number of the first process of the system, which stands for a parent that is gone. */
export const FIRST_PROCESS = 1;

/**
 * The places of a system: the directory of anvil under the home directory,
 * which the data directory of Foundry does not move, and the temporary
 * directory of the system.
 */
export function placesOf(
  home: string = os.homedir(),
  temporary: string = os.tmpdir(),
): CachePlaces {
  return {
    "by-default": path.resolve(home, ".foundry", "anvil", "tmp"),
    package: path.resolve(temporary),
  };
}

/**
 * How the processes of the system are asked for: every process, with its
 * number, the number of its parent, and its command with its arguments.
 */
export const PS_ARGUMENTS: readonly string[] = ["-axo", "pid=,ppid=,command="];

/** An anvil that runs, as `ps` says it. */
export interface RunningAnvil {
  readonly pid: number;
  /** The process that started it; the first process of the system when that process is gone. */
  readonly ppid: number;
  /** What it was given as --cache-path, as it was given; undefined when it was given none. */
  readonly cachePath: string | undefined;
}

/** A line of `ps` as PS_ARGUMENTS asks for it: a number, a number, and a command. */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/;

/** What was given as --cache-path in the words that follow the executable: `--cache-path <directory>` or `--cache-path=<directory>`; undefined when neither is there. */
function cachePathOf(words: readonly string[]): string | undefined {
  const at = words.indexOf("--cache-path");
  if (at >= 0) {
    return words[at + 1];
  }
  const joined = words.find((word) => word.startsWith("--cache-path="));
  return joined === undefined
    ? undefined
    : joined.slice("--cache-path=".length);
}

/**
 * The anvils among the processes, read off what `ps` printed: a line per
 * process, in the form PS_ARGUMENTS asks for. A process is an anvil when
 * the name of its executable is anvil; a command that speaks of anvil in
 * its arguments is not one.
 */
export function anvilsAmong(psText: string): readonly RunningAnvil[] {
  const anvils: RunningAnvil[] = [];
  for (const line of psText.split("\n")) {
    const match = PS_LINE.exec(line);
    if (match === null) {
      continue;
    }
    const words = (match[3] ?? "").split(/\s+/);
    const executable = words[0];
    if (executable === undefined || path.basename(executable) !== "anvil") {
      continue;
    }
    anvils.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      cachePath: cachePathOf(words.slice(1)),
    });
  }
  return anvils;
}

/** A directory where anvil kept the states of its blocks. */
export interface Cache {
  /** The directory, as an absolute path. */
  readonly directory: string;
  readonly place: Place;
  /** The files it holds, and their size in bytes; a symbolic link is in neither. */
  readonly files: number;
  readonly bytes: number;
  /** When the directory last changed, in milliseconds since the epoch: a file was added to it or removed from it. */
  readonly changedAt: number;
}

/** What a directory holds, as far as it can be read: an entry that cannot be read is in neither number. */
function measured(directory: string): Pick<Cache, "files" | "bytes"> {
  let files = 0;
  let bytes = 0;
  const walk = (at: string): void => {
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const within = path.join(at, entry.name);
      if (entry.isDirectory()) {
        walk(within);
      } else if (entry.isFile()) {
        try {
          bytes += statSync(within).size;
          files += 1;
        } catch {
          // It was removed, or it cannot be read: it is in neither number.
        }
      }
    }
  };
  walk(directory);
  return { files, bytes };
}

/**
 * The directories of states under the two places: real directories, named
 * as anvil and as the package name theirs, and nothing else. A place that
 * is not there holds none; a place that cannot be read for another reason
 * is refused.
 */
export function cachesUnder(places: CachePlaces): readonly Cache[] {
  const caches: Cache[] = [];
  for (const place of PLACES) {
    const under = places[place];
    let entries;
    try {
      entries = readdirSync(under, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw new Error(
        `${under} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(PREFIX_OF[place])) {
        continue;
      }
      const directory = path.resolve(under, entry.name);
      let changedAt: number;
      try {
        changedAt = statSync(directory).mtimeMs;
      } catch (error) {
        // It went while it was read: the node that held it ended.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw error;
      }
      caches.push({
        directory,
        place,
        ...measured(directory),
        changedAt,
      });
    }
  }
  return caches.sort((left, right) =>
    left.place === right.place
      ? left.changedAt - right.changedAt
      : left.place === "by-default"
        ? -1
        : 1,
  );
}

/** Why a directory of states stays or goes. */
export type Verdict =
  | { readonly kind: "to-remove" }
  | { readonly kind: "held"; readonly pid: number; readonly orphan: boolean }
  | { readonly kind: "held-by-default"; readonly pid: number }
  | { readonly kind: "young"; readonly ms: number }
  | { readonly kind: "unknown"; readonly why: string };

/** A directory of states with the reason it stays or goes. */
export interface ListedCache extends Cache {
  readonly verdict: Verdict;
}

/**
 * How long after its last change a directory of states is left alone, in
 * milliseconds: a node makes its directory before its anvil is among the
 * processes, and a cache that grows belongs to a run.
 */
export const YOUNG_MS = 60_000;

/** How long an orphan is given to end after the signal of termination, and how long its end is waited for after the kill; in milliseconds. */
export const ORPHAN_GRACE_MS = 5_000;
export const ORPHAN_KILL_WAIT_MS = 1_000;

/** Whether two paths name one directory: as they resolve, or as they stand on the disk when both are there. */
function sameDirectory(left: string, right: string): boolean {
  if (path.resolve(left) === path.resolve(right)) {
    return true;
  }
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

/**
 * Says of every directory of states what holds it. The anvils are those
 * that run, or null when the processes could not be listed: then nothing
 * is known, and none is to be removed.
 */
export function judgeCaches(
  caches: readonly Cache[],
  anvils: readonly RunningAnvil[] | null,
  whyNotListed: string | null,
  now: number,
  youngMs: number = YOUNG_MS,
): readonly ListedCache[] {
  if (anvils === null) {
    return caches.map((cache) => ({
      ...cache,
      verdict: {
        kind: "unknown",
        why: whyNotListed ?? "the processes were not listed",
      },
    }));
  }
  const withoutPath = anvils.find((anvil) => anvil.cachePath === undefined);
  return caches.map((cache) => {
    const holder = anvils.find(
      (anvil) =>
        anvil.cachePath !== undefined &&
        sameDirectory(anvil.cachePath, cache.directory),
    );
    if (holder !== undefined) {
      return {
        ...cache,
        verdict: {
          kind: "held",
          pid: holder.pid,
          orphan: holder.ppid === FIRST_PROCESS,
        },
      };
    }
    if (cache.place === "by-default" && withoutPath !== undefined) {
      return {
        ...cache,
        verdict: { kind: "held-by-default", pid: withoutPath.pid },
      };
    }
    const ms = Math.max(0, now - cache.changedAt);
    return ms < youngMs
      ? { ...cache, verdict: { kind: "young", ms } }
      : { ...cache, verdict: { kind: "to-remove" } };
  });
}

/** A size in bytes, as `du -h` writes it: 2.4 GB, 157 KB, 0 B. */
export function formatSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/** The reason a directory stays or goes, as the table says it. */
function said(verdict: Verdict): string {
  switch (verdict.kind) {
    case "to-remove":
      return "to remove";
    case "held":
      return verdict.orphan
        ? `held by anvil ${verdict.pid}, an orphan`
        : `held by anvil ${verdict.pid}`;
    case "held-by-default":
      return `held: anvil ${verdict.pid} runs without --cache-path`;
    case "young":
      return `changed ${Math.ceil(verdict.ms / 1000)} s ago: left alone`;
    default:
      return `unknown: ${verdict.why}`;
  }
}

/** A directory that could not be removed, and why. */
export interface RemovalFailure {
  readonly directory: string;
  readonly why: string;
}

/** What the cleaning did, and what it says of it. */
export interface CleanOutcome {
  /** What is written on the standard output, a line at a time. */
  readonly lines: readonly string[];
  /** The directories removed, in the order they were. */
  readonly removed: readonly Cache[];
  /** The anvils of the package whose parent was gone, stopped before their directories were removed. */
  readonly stopped: readonly RunningAnvil[];
  readonly failures: readonly RemovalFailure[];
  /** Why the processes of the system could not be listed, when they could not; nothing is removed then. */
  readonly notListed: string | null;
  /** Why a place could not be read, when one could not; nothing is removed then. */
  readonly notRead: string | null;
  /** 0 when what was asked for is done, 1 when a directory could not be removed, and 2 when nothing could be known or done. */
  readonly code: number;
}

/** What the cleaning takes from its process; a test gives one of its own. */
export interface CleaningOptions {
  readonly places: CachePlaces;
  /** Whether the directories that nothing holds are removed; without it they are listed alone. */
  readonly apply: boolean;
  /** Lists the processes of the system; `ps` with PS_ARGUMENTS when omitted. */
  readonly run?: Run;
  /** The clock, in milliseconds since the epoch; Date.now when omitted. */
  readonly now?: () => number;
  /** Ends an anvil whose parent is gone; stopOrphan when omitted. */
  readonly stop?: (pid: number) => Promise<void>;
  /** Waits, in milliseconds; a pause of the system when omitted. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Removes a directory with what it holds; rmSync when omitted. */
  readonly remove?: (directory: string) => void;
  /** After what time without a change a directory is no longer left alone; YOUNG_MS when omitted. */
  readonly youngMs?: number;
}

/** Waits, in milliseconds. */
export type Sleep = (ms: number) => Promise<void>;

/** The pause of the system. */
export const pause: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Whether a number can be that of a process the cleaning ends: a whole
 * number above the first process. A number below stands for a group of
 * processes or for all of them, and is never signalled.
 */
function isAPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > FIRST_PROCESS;
}

/** Whether a process is gone: it is asked for with the signal 0, and answers nothing. */
function gone(pid: number): boolean {
  if (!isAPid(pid)) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Ends a process with a signal, as one ends a process that is already gone. */
function signal(pid: number, name: NodeJS.Signals): void {
  if (!isAPid(pid)) {
    throw new Error(`${pid} is not the number of a process to end`);
  }
  try {
    process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

/** Waits until a process is gone, asking for it every 100 milliseconds; returns whether it is when the time is spent. */
async function untilGone(
  pid: number,
  within: number,
  sleep: Sleep,
): Promise<boolean> {
  const until = Date.now() + within;
  while (!gone(pid)) {
    if (Date.now() >= until) {
      return false;
    }
    await sleep(100);
  }
  return true;
}

/**
 * Ends an anvil whose parent is gone: the signal of termination, then the
 * kill when it has not ended within its grace, and the wait for its end
 * either way.
 */
export async function stopOrphan(
  pid: number,
  sleeping: { readonly sleep: Sleep; readonly graceMs: number } = {
    sleep: pause,
    graceMs: ORPHAN_GRACE_MS,
  },
): Promise<void> {
  signal(pid, "SIGTERM");
  if (await untilGone(pid, sleeping.graceMs, sleeping.sleep)) {
    return;
  }
  signal(pid, "SIGKILL");
  await untilGone(pid, ORPHAN_KILL_WAIT_MS, sleeping.sleep);
}

/** The head of the table: the two places, and under which each is read. */
function headOf(places: CachePlaces): readonly string[] {
  return [
    "The caches of states that anvil kept on the disk, read under:",
    `  ${places["by-default"]}  (anvil, when it is given no --cache-path)`,
    `  ${places.package}  (the nodes of the package)`,
    "",
  ];
}

/** The table of the directories of states; or the line that says there is none. */
function tableOf(
  places: CachePlaces,
  listed: readonly ListedCache[],
): readonly string[] {
  if (listed.length === 0) {
    return [...headOf(places), "No directory of states is under either."];
  }
  // The table is a text of many lines, which the command writes a line at
  // a time.
  return [
    ...headOf(places),
    ...formatTable(
      ["Place", "Directory", "Files", "Size", "Last changed", "State"],
      listed.map((cache) => [
        cache.place === "by-default" ? "anvil" : "package",
        path.basename(cache.directory),
        cache.files.toLocaleString("en-US"),
        formatSize(cache.bytes),
        formatTime(cache.changedAt),
        said(cache.verdict),
      ]),
      { right: [2, 3] },
    ).split("\n"),
  ];
}

/** The size of directories together. */
function sizeOf(caches: readonly Cache[]): number {
  return caches.reduce((sum, cache) => sum + cache.bytes, 0);
}

/** One directory per line, as it stands under its place. */
function named(
  caches: readonly Cache[],
  places: CachePlaces,
): readonly string[] {
  return caches.map((cache) => {
    const under = places[cache.place];
    return `  ${cache.directory.startsWith(`${under}${path.sep}`) ? cache.directory.slice(under.length + 1) : cache.directory}`;
  });
}

/** A count with its noun: `1 directory`, `3 directories`; the plural is the singular with an s when none is given. */
function countOf(count: number, noun: string, plural?: string): string {
  return `${count} ${count === 1 ? noun : plural ?? `${noun}s`}`;
}

/** The anvil that holds a directory of states, as the table says it; undefined when nothing does. */
function holderOf(verdict: Verdict): number | undefined {
  return verdict.kind === "held" || verdict.kind === "held-by-default"
    ? verdict.pid
    : undefined;
}

/** Whether an anvil of the package holds a directory, and its parent is gone. */
function orphanHolder(
  anvil: RunningAnvil,
  listed: readonly ListedCache[],
): boolean {
  return (
    anvil.ppid === FIRST_PROCESS &&
    listed.some(
      (cache) =>
        cache.place === "package" &&
        cache.verdict.kind === "held" &&
        cache.verdict.pid === anvil.pid,
    )
  );
}

/**
 * The cleaning: lists the directories of states of the two places, says
 * what holds each, and removes those that nothing holds when apply is
 * asked for. An anvil of the package whose parent is gone is stopped
 * before its directory is removed. Nothing is removed when the processes
 * could not be listed or a place could not be read.
 */
export async function cleanCaches(
  options: CleaningOptions,
): Promise<CleanOutcome> {
  const run = options.run ?? capture;
  const now = options.now ?? Date.now;
  const remove =
    options.remove ??
    ((directory: string): void => {
      rmSync(directory, { recursive: true, force: true });
    });
  const removed: Cache[] = [];
  const stopped: RunningAnvil[] = [];
  const failures: RemovalFailure[] = [];

  let caches: readonly Cache[];
  try {
    caches = cachesUnder(options.places);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return {
      lines: [...headOf(options.places), "", `Nothing is done: ${why}.`],
      removed,
      stopped,
      failures,
      notListed: null,
      notRead: why,
      code: EXIT.refused,
    };
  }

  const listing = run("ps", PS_ARGUMENTS);
  const notListed =
    listing.exitCode === 0 && !listing.timedOut
      ? null
      : `the processes of the system could not be listed: ps ended with ${
          listing.exitCode ?? `the signal ${String(listing.signal)}`
        }${listing.timedOut ? " after its time" : ""}`;
  const anvils = notListed === null ? anvilsAmong(listing.stdout) : [];
  const judged = judgeCaches(
    caches,
    notListed === null ? anvils : null,
    notListed,
    now(),
    options.youngMs,
  );
  const orphans = anvils
    .filter((anvil) => orphanHolder(anvil, judged))
    .sort((left, right) => left.pid - right.pid);
  const stopping = options.apply && notListed === null ? orphans : [];
  // Once the orphans are stopped, their directories are as those nothing
  // holds: the table says what the cleaning is about to do.
  const afterStop = judged.map((cache): ListedCache => {
    const { verdict } = cache;
    return verdict.kind === "held" &&
      stopping.some((anvil) => anvil.pid === verdict.pid)
      ? { ...cache, verdict: { kind: "to-remove" } }
      : cache;
  });
  const toRemove = afterStop.filter(
    (cache) => cache.verdict.kind === "to-remove",
  );
  const kept = afterStop.filter(
    (cache) =>
      cache.verdict.kind === "held" || cache.verdict.kind === "held-by-default",
  );
  const young = afterStop.filter((cache) => cache.verdict.kind === "young");
  const lines = [...tableOf(options.places, afterStop), ""];

  if (!options.apply) {
    if (afterStop.length > 0) {
      lines.push(
        `${countOf(afterStop.length, "directory", "directories")}, ${formatSize(sizeOf(afterStop))}: ${countOf(toRemove.length, "directory", "directories")} to remove (${formatSize(sizeOf(toRemove))}).`,
      );
    } else {
      lines.push("Nothing to do.");
    }
    if (notListed !== null) {
      lines.push(`Nothing is known of what holds them: ${notListed}.`);
    } else if (orphans.length > 0) {
      lines.push(
        `${countOf(orphans.length, "anvil")} of the package whose parent is gone (${orphans.map((anvil) => anvil.pid).join(", ")}): --apply stops it before it removes its directory.`,
      );
    }
    if (toRemove.length > 0 && notListed === null) {
      lines.push("Nothing is removed without --apply.");
    }
    return {
      lines,
      removed,
      stopped,
      failures,
      notListed,
      notRead: null,
      code: notListed === null ? EXIT.settled : EXIT.refused,
    };
  }

  if (notListed !== null) {
    lines.push(`Nothing is removed: ${notListed}.`);
    return {
      lines,
      removed,
      stopped,
      failures,
      notListed,
      notRead: null,
      code: EXIT.refused,
    };
  }

  for (const anvil of stopping) {
    await (options.stop ?? stopOrphan)(anvil.pid);
    stopped.push(anvil);
  }
  for (const cache of toRemove) {
    try {
      remove(cache.directory);
      removed.push(cache);
    } catch (error) {
      failures.push({
        directory: cache.directory,
        why: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (stopped.length > 0) {
    lines.push(
      `Stopped ${countOf(stopped.length, "anvil")} of the package whose parent was gone: ${stopped.map((anvil) => anvil.pid).join(", ")}.`,
    );
  }
  if (removed.length > 0) {
    lines.push(
      `Removed ${countOf(removed.length, "directory", "directories")} (${formatSize(sizeOf(removed))}):`,
      ...named(removed, options.places),
    );
  } else {
    lines.push("Removed nothing.");
  }
  const left: string[] = [];
  if (kept.length > 0) {
    // The anvils are counted, not the directories: one anvil that runs
    // without --cache-path holds every directory of the place by default.
    const holders = new Set(
      kept
        .map((cache) => holderOf(cache.verdict))
        .filter((pid) => pid !== undefined),
    ).size;
    left.push(
      `${countOf(kept.length, "directory", "directories")} held by ${holders === 1 ? "an anvil that runs" : `${holders} anvils that run`} (${formatSize(sizeOf(kept))}):`,
      ...named(kept, options.places),
    );
  }
  if (young.length > 0) {
    left.push(
      `${countOf(young.length, "directory", "directories")} changed within the last minute (${formatSize(sizeOf(young))}):`,
      ...named(young, options.places),
    );
  }
  if (left.length > 0) {
    lines.push("Left as they are:", ...left);
  }
  for (const failure of failures) {
    lines.push(`Could not remove ${failure.directory}: ${failure.why}`);
  }
  return {
    lines,
    removed,
    stopped,
    failures,
    notListed: null,
    notRead: null,
    code: failures.length > 0 ? EXIT.cellFailed : EXIT.settled,
  };
}

/** A Docker container left behind by an Ares evaluation block. */
export interface LeftoverContainer {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  readonly status: string;
}

/** A Docker bridge network left behind by an Ares Fabric block. */
export interface LeftoverNetwork {
  readonly id: string;
  readonly name: string;
}

export interface DockerCleanOutcome {
  readonly lines: readonly string[];
  readonly removedContainers: readonly LeftoverContainer[];
  readonly removedNetworks: readonly LeftoverNetwork[];
  readonly code: number;
}

function isAresContainerName(name: string): boolean {
  return (
    name.startsWith("ares-anvil-") ||
    name.startsWith("ares-fabric-") ||
    name.startsWith("cactus-fabric2-aio-")
  );
}

/**
 * Lists and (with `apply: true`) removes leftover Ares Docker containers
 * (`ares.managed=true`, `ares-anvil-*`, `ares-fabric-*`, plus exited
 * `cactus-connector-fabric-cli` compiler containers) and `ares-fabric-net-*`
 * bridge networks.
 */
export function cleanDockerLeftovers(options: {
  readonly apply: boolean;
  readonly dockerExecutable: string;
  readonly run?: Run;
}): DockerCleanOutcome {
  const run = options.run ?? capture;
  const docker = options.dockerExecutable;
  const psManaged = run(docker, [
    "ps",
    "-a",
    "--filter",
    "label=ares.managed=true",
    "--format",
    "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}",
  ]);
  if (psManaged.exitCode !== 0 || psManaged.timedOut) {
    return {
      lines: [
        "",
        `Docker leftovers were not listed (${docker} ps exited with ${String(psManaged.exitCode ?? psManaged.signal)}).`,
      ],
      removedContainers: [],
      removedNetworks: [],
      code: EXIT.settled,
    };
  }
  const psAll = run(docker, [
    "ps",
    "-a",
    "--format",
    "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}",
  ]);
  const byId = new Map<string, LeftoverContainer>();
  const ingest = (text: string, filterByName: boolean): void => {
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line === "") continue;
      const [id = "", name = "", image = "", status = ""] = line.split("\t");
      if (!id) continue;
      const exitedCompiler =
        image.includes("cactus-connector-fabric-cli") &&
        status.toLowerCase().startsWith("exited");
      if (!filterByName || isAresContainerName(name) || exitedCompiler) {
        byId.set(id, { id, name, image, status });
      }
    }
  };
  ingest(psManaged.stdout, false);
  if (psAll.exitCode === 0 && !psAll.timedOut) {
    ingest(psAll.stdout, true);
  }
  const containers = [...byId.values()];

  const netLs = run(docker, [
    "network",
    "ls",
    "--format",
    "{{.ID}}\t{{.Name}}",
  ]);
  const networks: LeftoverNetwork[] = [];
  if (netLs.exitCode === 0 && !netLs.timedOut) {
    for (const raw of netLs.stdout.split("\n")) {
      const line = raw.trim();
      if (line === "") continue;
      const [id = "", name = ""] = line.split("\t");
      if (id && name.startsWith("ares-fabric-net-")) {
        networks.push({ id, name });
      }
    }
  }

  if (containers.length === 0 && networks.length === 0) {
    return {
      lines: [],
      removedContainers: [],
      removedNetworks: [],
      code: EXIT.settled,
    };
  }

  const lines: string[] = [
    "",
    "Docker containers and networks of the evaluation package:",
  ];
  if (containers.length > 0) {
    lines.push(
      ...formatTable(
        ["Container", "ID", "Image", "Status"],
        containers.map((c) => [c.name, c.id, c.image, c.status]),
      ).split("\n"),
    );
  }
  if (networks.length > 0) {
    lines.push(...networks.map((n) => `  network ${n.name} (${n.id})`));
  }

  if (!options.apply) {
    lines.push("No Docker container or network is removed without --apply.");
    return {
      lines,
      removedContainers: [],
      removedNetworks: [],
      code: EXIT.settled,
    };
  }

  const removedContainers: LeftoverContainer[] = [];
  const removedNetworks: LeftoverNetwork[] = [];
  let failed = false;

  for (const c of containers) {
    const rm = run(docker, ["rm", "-f", "-v", c.id]);
    if (rm.exitCode === 0 && !rm.timedOut) {
      removedContainers.push(c);
    } else {
      failed = true;
      lines.push(`Could not remove Docker container ${c.name} (${c.id}).`);
    }
  }
  for (const n of networks) {
    const attached = run(docker, ["ps", "-aq", "--filter", `network=${n.id}`]);
    if (attached.exitCode === 0 && !attached.timedOut) {
      for (const cid of attached.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)) {
        if (!removedContainers.some((c) => c.id === cid)) {
          const rmAttached = run(docker, ["rm", "-f", cid]);
          if (rmAttached.exitCode === 0 && !rmAttached.timedOut) {
            removedContainers.push({
              id: cid,
              name: cid,
              image: "attached-to-ares-fabric-net",
              status: "removed",
            });
          }
        }
      }
    }
    const rm = run(docker, ["network", "rm", n.id]);
    if (rm.exitCode === 0 && !rm.timedOut) {
      removedNetworks.push(n);
    } else {
      failed = true;
      lines.push(`Could not remove Docker network ${n.name} (${n.id}).`);
    }
  }
  if (removedContainers.length > 0 || removedNetworks.length > 0) {
    lines.push(
      `Removed ${countOf(removedContainers.length, "Docker container")} and ${countOf(removedNetworks.length, "Docker network")}.`,
    );
  }
  return {
    lines,
    removedContainers,
    removedNetworks,
    code: failed ? EXIT.cellFailed : EXIT.settled,
  };
}
