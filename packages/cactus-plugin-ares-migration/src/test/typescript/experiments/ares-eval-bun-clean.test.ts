/*
 * The cleaning of the caches of states that anvil kept on the disk
 * (src/test/typescript/experiments/eval-campaign/clean.ts): what is listed of
 * the two
 * places, what is read of the processes, what holds a directory and what
 * goes. The directories are made under the temporary directory of the
 * system, each set of them in a directory of its own, so that those of the
 * system are never read; the listings of the processes are texts the tests
 * give, and the two acts that change the system are given in the place of
 * those of the system; the processes the tests end are two they start, and
 * no other.
 */

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  Cache,
  CachePlaces,
  FIRST_PROCESS,
  PS_ARGUMENTS,
  Place,
  RunningAnvil,
  YOUNG_MS,
  anvilsAmong,
  cachesUnder,
  cleanCaches,
  formatSize,
  judgeCaches,
  pause,
  placesOf,
  stopOrphan,
} from "./eval-campaign/clean";
import { Run } from "./eval-campaign/process";
import {
  makeScratchDirectory,
  removeScratchDirectories,
} from "./eval-campaign/testing/scratch";

// The directories the tests of this file made are removed once they are
// over, whether they passed or failed.
afterAll(() => removeScratchDirectories());

/** A moment the clocks of the tests stand at. */
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);

/** An hour and a minute, in milliseconds. */
const HOUR = 3_600_000;
const MINUTE = 60_000;

/** The number of the process that started an anvil of the tests and still runs. */
const RUNNER = 48_000;

/** The number of an anvil of the tests whose parent runs, and of one whose parent is gone. */
const ANVIL = 48_121;
const ORPHAN = 48_233;

/** Two processes that are no anvil, as `ps` writes their lines: the first process, and one that started an experiment. */
const OTHERS =
  "    1     0 /sbin/launchd\n" +
  ` ${RUNNER} ${RUNNER - 1} node scripts/eval/run-experiment.ts\n`;

/** The text `ps` prints for the anvils given, after the two processes that are no anvil. */
function psOf(anvils: readonly RunningAnvil[]): string {
  return (
    OTHERS +
    anvils
      .map(
        (anvil) =>
          ` ${anvil.pid} ${anvil.ppid} /Users/someone/.foundry/bin/anvil --silent${
            anvil.cachePath === undefined
              ? ""
              : ` --cache-path ${anvil.cachePath}`
          }\n`,
      )
      .join("")
  );
}

/** A listing of the processes that answers the text given, and counts the times it was asked. */
function listingOf(text: string): Run & { readonly times: () => number } {
  let times = 0;
  const run: Run = (command, args) => {
    expect([command, ...args]).toEqual(["ps", ...PS_ARGUMENTS]);
    times += 1;
    return {
      exitCode: 0,
      signal: null,
      stdout: text,
      stderr: "",
      timedOut: false,
    };
  };
  return Object.assign(run, { times: () => times });
}

/** A listing of the processes that could not be made, by its three causes: a label, what the cleaning says of the cause, and the listing. */
const NOT_LISTED: readonly (readonly [string, string, Run])[] = [
  [
    "an exit",
    "ps ended with 1",
    () => ({
      exitCode: 1,
      signal: null,
      stdout: "",
      stderr: "ps: operation not permitted\n",
      timedOut: false,
    }),
  ],
  [
    "a signal",
    "ps ended with the signal SIGTERM",
    () => ({
      exitCode: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      timedOut: false,
    }),
  ],
  [
    "its time spent",
    "ps ended with the signal SIGKILL after its time",
    () => ({
      exitCode: null,
      signal: "SIGKILL",
      stdout: "",
      stderr: "",
      timedOut: true,
    }),
  ],
];

/** Why the processes could not be listed, as the cleaning says it. */
const notListedWhy = (cause: string): string =>
  `the processes of the system could not be listed: ${cause}`;

/** Two places of the tests under a directory made for them, and a directory beside them that no listing reads. */
interface Made {
  readonly caches: CachePlaces;
  readonly beside: string;
}

/** Makes the two places under a directory of the label. */
function makePlaces(label: string): Made {
  const root = makeScratchDirectory(`clean-${label}`);
  const byDefault = path.join(root, "home", ".foundry", "anvil", "tmp");
  const temporary = path.join(root, "temporary");
  mkdirSync(byDefault, { recursive: true });
  mkdirSync(temporary);
  return {
    caches: { "by-default": byDefault, package: temporary },
    beside: path.join(root, "beside"),
  };
}

/** A directory of states under a place, with a file of each size given, last changed at the moment given. */
function withStates(
  places: CachePlaces,
  place: Place,
  name: string,
  sizes: readonly number[],
  changedAt: number = NOW - HOUR,
): string {
  const directory = path.join(places[place], name);
  mkdirSync(directory, { recursive: true });
  sizes.forEach((size, at) => {
    writeFileSync(
      path.join(directory, `${at + 1}x${name}.json`),
      "s".repeat(size),
    );
  });
  utimesSync(directory, changedAt / 1000, changedAt / 1000);
  return directory;
}

/** A directory of states as the listing gives it, made without the disk. */
function cacheOf(
  place: Place,
  directory: string,
  changedAt: number = NOW - HOUR,
): Cache {
  return { directory, place, files: 1, bytes: 1_024, changedAt };
}

/**
 * The two acts of a cleaning that change the system, in the place of those
 * of the system: each records what it was asked, in the order of the two,
 * and does nothing.
 */
function acts(): {
  readonly stop: (pid: number) => Promise<void>;
  readonly remove: (directory: string) => void;
  readonly asked: readonly string[];
} {
  const asked: string[] = [];
  return {
    asked,
    stop: (pid) => {
      asked.push(`stop ${pid}`);
      return Promise.resolve();
    },
    remove: (directory) => {
      asked.push(`remove ${path.basename(directory)}`);
    },
  };
}

/**
 * Four directories of states and the anvils that run: one held by an anvil
 * whose parent runs, one held by an anvil whose parent is gone, one that
 * nothing holds, and one that changed within the minute.
 */
interface Scene {
  readonly places: CachePlaces;
  readonly listing: ReturnType<typeof listingOf>;
  readonly held: string;
  readonly lost: string;
  readonly loose: string;
  readonly fresh: string;
}

/** Makes the scene of the cleaning, under a directory of the label. */
function makeScene(label: string): Scene {
  const { caches } = makePlaces(label);
  const held = withStates(
    caches,
    "package",
    "ares-anvil-held123",
    [20],
    NOW - 3 * HOUR,
  );
  const lost = withStates(
    caches,
    "package",
    "ares-anvil-lost456",
    [30],
    NOW - 2 * HOUR,
  );
  const loose = withStates(
    caches,
    "by-default",
    "anvil-state-07-12-2026-11-99zzzzzz",
    [1_536, 0, 12],
  );
  const fresh = withStates(
    caches,
    "package",
    "ares-anvil-fresh789",
    [40],
    NOW - 20_000,
  );
  const listing = listingOf(
    psOf([
      { pid: ANVIL, ppid: RUNNER, cachePath: held },
      { pid: ORPHAN, ppid: FIRST_PROCESS, cachePath: lost },
    ]),
  );
  return { places: caches, listing, held, lost, loose, fresh };
}

/** The head of what the cleaning prints: the two places. */
function headOf(places: CachePlaces): readonly string[] {
  return [
    "The caches of states that anvil kept on the disk, read under:",
    `  ${places["by-default"]}  (anvil, when it is given no --cache-path)`,
    `  ${places.package}  (the nodes of the package)`,
    "",
  ];
}

/** The cells of the row of a directory of states in the table of the cleaning. */
function rowOf(lines: readonly string[], name: string): readonly string[] {
  const rows = lines.filter((line) => line.includes(` ${name} `));
  expect(rows).toHaveLength(1);
  return (rows[0] ?? "").trimEnd().split(/ {2,}/);
}

/** The head and the rule of the table of the cleaning, whatever the width of its columns. */
const TABLE_HEAD: readonly unknown[] = [
  expect.stringMatching(/^Place +Directory +Files +Size +Last changed +State$/),
  expect.stringMatching(/^-+( +-+){5}$/),
];

describe("The cleaning of the caches of states", () => {
  describe("knows the places", () => {
    it("of a system from its home directory and its temporary directory", () => {
      expect(placesOf("/home/someone", "/tmp/elsewhere/")).toEqual({
        "by-default": "/home/someone/.foundry/anvil/tmp",
        package: "/tmp/elsewhere",
      });
    });

    it("of this system when none are given", () => {
      expect(placesOf()).toEqual({
        "by-default": path.join(os.homedir(), ".foundry", "anvil", "tmp"),
        package: path.resolve(os.tmpdir()),
      });
    });
  });

  describe("reads the anvils among the processes", () => {
    it("by the name of their executable, with their parent and the directory each was given, in either spelling", () => {
      expect(
        anvilsAmong(
          OTHERS +
            ` ${ANVIL} ${RUNNER} /Users/someone/.foundry/bin/anvil --silent --cache-path /tmp/ares-anvil-abc123 --port 8545\n` +
            ` ${ORPHAN} ${FIRST_PROCESS} anvil --cache-path=/var/folders/x/ares-anvil-def456\n` +
            ` 48300 ${RUNNER} /opt/foundry/toolchains/nightly/bin/anvil\n`,
        ),
      ).toEqual([
        { pid: ANVIL, ppid: RUNNER, cachePath: "/tmp/ares-anvil-abc123" },
        {
          pid: ORPHAN,
          ppid: FIRST_PROCESS,
          cachePath: "/var/folders/x/ares-anvil-def456",
        },
        { pid: 48_300, ppid: RUNNER, cachePath: undefined },
      ]);
    });

    it("and none that is no anvil, nor a directory for an anvil whose --cache-path is followed by nothing", () => {
      expect(anvilsAmong(OTHERS)).toEqual([]);
      expect(
        anvilsAmong(OTHERS + ` ${ANVIL} ${RUNNER} anvil --cache-path\n`),
      ).toEqual([{ pid: ANVIL, ppid: RUNNER, cachePath: undefined }]);
    });
  });

  describe("lists the directories of states", () => {
    it("the real ones named as anvil and as the package name theirs, with what they hold, by place and by their last change", () => {
      const { caches, beside } = makePlaces("under");
      const held = withStates(
        caches,
        "package",
        "ares-anvil-abc123",
        [10, 25],
        NOW - 2 * HOUR,
      );
      const newest = withStates(
        caches,
        "by-default",
        "anvil-state-07-12-2026-12-14VE2jUx",
        [1_024],
        NOW - MINUTE,
      );
      const middle = withStates(
        caches,
        "by-default",
        "anvil-state-07-12-2026-11-99zzzzzz",
        [1, 2, 3],
      );
      // What is not one: a file, a symbolic link to a directory, a
      // directory of another name, and the name of a place under the
      // other place.
      mkdirSync(beside);
      writeFileSync(path.join(caches.package, "ares-anvil-file"), "x");
      symlinkSync(beside, path.join(caches.package, "ares-anvil-link"));
      withStates(caches, "by-default", "other", [1]);
      withStates(caches, "by-default", "ares-anvil-abc123", [1]);
      withStates(caches, "package", "anvil-state-07-12-2026-12-14VE2jUx", [1]);

      expect(
        cachesUnder(caches).map((cache) => [
          cache.directory,
          cache.place,
          cache.files,
          cache.bytes,
          Math.round(cache.changedAt / 1000),
        ]),
      ).toEqual([
        [middle, "by-default", 3, 6, (NOW - HOUR) / 1000],
        [newest, "by-default", 1, 1_024, (NOW - MINUTE) / 1000],
        [held, "package", 2, 35, (NOW - 2 * HOUR) / 1000],
      ]);
    });

    it("and none under a place that is not there", () => {
      const root = makeScratchDirectory("clean-absent");
      expect(
        cachesUnder({
          "by-default": path.join(root, "nowhere"),
          package: path.join(root, "not-there"),
        }),
      ).toEqual([]);
    });

    it("and refuses a place that cannot be read", () => {
      const root = makeScratchDirectory("clean-unreadable");
      const file = path.join(root, "a-file");
      writeFileSync(file, "");
      expect(() =>
        cachesUnder({
          "by-default": file,
          package: path.join(root, "empty"),
        }),
      ).toThrow(`${file} cannot be read:`);
    });
  });

  describe("says what holds a directory", () => {
    const verdictsOf = (
      caches: readonly Cache[],
      anvils: readonly RunningAnvil[],
      youngMs?: number,
    ) => judgeCaches(caches, anvils, null, NOW, youngMs);

    it("the anvil that names it with --cache-path, by the path it was given", () => {
      const directory = cacheOf("package", "/tmp/ares-anvil-abc123");
      expect(
        verdictsOf(
          [directory],
          [{ pid: ANVIL, ppid: RUNNER, cachePath: "/tmp/./ares-anvil-abc123" }],
        ),
      ).toEqual([
        { ...directory, verdict: { kind: "held", pid: ANVIL, orphan: false } },
      ]);
    });

    it("the anvil that names it by what the path resolves to, when the path it was given goes through a link", () => {
      const { caches, beside } = makePlaces("through-a-link");
      mkdirSync(beside);
      const link = path.join(caches.package, "ares-anvil-link123");
      symlinkSync(beside, link);
      expect(
        verdictsOf(
          [cacheOf("package", link)],
          [{ pid: ANVIL, ppid: RUNNER, cachePath: beside }],
        ),
      ).toEqual([
        expect.objectContaining({
          directory: link,
          verdict: { kind: "held", pid: ANVIL, orphan: false },
        }),
      ]);
    });

    it("an orphan when the process that started that anvil is gone", () => {
      const directory = cacheOf("package", "/tmp/ares-anvil-abc123");
      expect(
        verdictsOf(
          [directory],
          [
            {
              pid: ORPHAN,
              ppid: FIRST_PROCESS,
              cachePath: directory.directory,
            },
          ],
        ),
      ).toEqual([
        { ...directory, verdict: { kind: "held", pid: ORPHAN, orphan: true } },
      ]);
    });

    it("nothing, and so removes it, when the anvils that run name other directories", () => {
      expect(
        verdictsOf(
          [cacheOf("package", "/tmp/ares-anvil-abc123")],
          [{ pid: ANVIL, ppid: RUNNER, cachePath: "/tmp/ares-anvil-def456" }],
        ),
      ).toEqual([expect.objectContaining({ verdict: { kind: "to-remove" } })]);
    });

    it("an anvil that runs without --cache-path, for every directory of the place by default and for none other", () => {
      const byDefault = cacheOf(
        "by-default",
        "/home/someone/.foundry/anvil/tmp/anvil-state-07-12-2026-11-99zzzzzz",
      );
      const ofThePackage = cacheOf("package", "/tmp/ares-anvil-abc123");
      expect(
        verdictsOf(
          [byDefault, ofThePackage],
          [{ pid: ANVIL, ppid: RUNNER, cachePath: undefined }],
        ),
      ).toEqual([
        { ...byDefault, verdict: { kind: "held-by-default", pid: ANVIL } },
        expect.objectContaining({ verdict: { kind: "to-remove" } }),
      ]);
    });

    it("a run while the directory changed within the minute, and so leaves it alone", () => {
      const verdictAt = (changedAgo: number, youngMs?: number) =>
        verdictsOf(
          [cacheOf("package", "/tmp/ares-anvil-abc123", NOW - changedAgo)],
          [],
          youngMs,
        )[0]?.verdict;
      expect(verdictAt(20_000)).toEqual({ kind: "young", ms: 20_000 });
      expect(verdictAt(YOUNG_MS - 1)).toEqual({
        kind: "young",
        ms: YOUNG_MS - 1,
      });
      expect(verdictAt(YOUNG_MS)).toEqual({ kind: "to-remove" });
      // A directory changed ahead of the clock of the cleaning is one that changes now.
      expect(verdictAt(-5_000)).toEqual({ kind: "young", ms: 0 });
      // The minute is the one given.
      expect(verdictAt(20_000, 30_000)).toEqual({ kind: "young", ms: 20_000 });
      expect(verdictAt(20_000, 10_000)).toEqual({ kind: "to-remove" });
    });

    it("nothing, and says why, when the processes could not be listed: then none is to be removed", () => {
      const directory = cacheOf("package", "/tmp/ares-anvil-abc123");
      const why = notListedWhy("ps ended with 1");
      expect(judgeCaches([directory], null, why, NOW)).toEqual([
        { ...directory, verdict: { kind: "unknown", why } },
      ]);
    });
  });

  describe("writes a size as du writes it", () => {
    it.each([
      [0, "0 B"],
      [1, "1 B"],
      [1_023, "1023 B"],
      [1_024, "1.0 KB"],
      [153_600, "150 KB"],
      [1_048_576, "1.0 MB"],
      [2_576_980_378, "2.4 GB"],
      [171_798_691_840, "160 GB"],
      [1_099_511_627_776, "1.0 TB"],
      [1024 ** 5, "1024 TB"],
    ] as const)("%i bytes as %p", (bytes, written) => {
      expect(formatSize(bytes)).toBe(written);
    });
  });

  describe("without --apply", () => {
    it("lists what is there, says what is to remove and what stops an orphan, and removes nothing", async () => {
      const scene = makeScene("report");
      const given = acts();
      const outcome = await cleanCaches({
        places: scene.places,
        apply: false,
        run: scene.listing,
        now: () => NOW,
        stop: given.stop,
        remove: given.remove,
      });

      expect(outcome.code).toBe(0);
      expect(outcome.removed).toEqual([]);
      expect(outcome.stopped).toEqual([]);
      expect(given.asked).toEqual([]);
      expect(scene.listing.times()).toBe(1);
      expect(existsSync(scene.loose)).toBe(true);

      const { lines } = outcome;
      expect(lines).toHaveLength(14);
      expect(lines.slice(0, 4)).toEqual(headOf(scene.places));
      expect(lines.slice(4, 6)).toEqual(TABLE_HEAD);
      expect(rowOf(lines, "anvil-state-07-12-2026-11-99zzzzzz")).toEqual([
        "anvil",
        "anvil-state-07-12-2026-11-99zzzzzz",
        "3",
        "1.5 KB",
        expect.any(String),
        "to remove",
      ]);
      expect(rowOf(lines, "ares-anvil-held123")).toEqual([
        "package",
        "ares-anvil-held123",
        "1",
        "20 B",
        expect.any(String),
        `held by anvil ${ANVIL}`,
      ]);
      expect(rowOf(lines, "ares-anvil-lost456")).toEqual([
        "package",
        "ares-anvil-lost456",
        "1",
        "30 B",
        expect.any(String),
        `held by anvil ${ORPHAN}, an orphan`,
      ]);
      expect(rowOf(lines, "ares-anvil-fresh789")).toEqual([
        "package",
        "ares-anvil-fresh789",
        "1",
        "40 B",
        expect.any(String),
        "changed 20 s ago: left alone",
      ]);
      expect(lines.slice(10)).toEqual([
        "",
        "4 directories, 1.6 KB: 1 directory to remove (1.5 KB).",
        `1 anvil of the package whose parent is gone (${ORPHAN}): --apply stops it before it removes its directory.`,
        "Nothing is removed without --apply.",
      ]);
    });

    it.each(NOT_LISTED)(
      "says that nothing is known of what holds them when the processes could not be listed by %s, and gives the code 2",
      async (_label, cause, run) => {
        const { caches } = makePlaces("report-unlisted");
        withStates(caches, "package", "ares-anvil-abc123", [20]);
        const given = acts();
        const outcome = await cleanCaches({
          places: caches,
          apply: false,
          run,
          now: () => NOW,
          stop: given.stop,
          remove: given.remove,
        });

        const why = notListedWhy(cause);
        expect(outcome.code).toBe(2);
        expect(outcome.notListed).toBe(why);
        expect(outcome.removed).toEqual([]);
        expect(given.asked).toEqual([]);
        expect(outcome.lines.slice(0, 6)).toEqual([
          ...headOf(caches),
          ...TABLE_HEAD,
        ]);
        expect(rowOf(outcome.lines, "ares-anvil-abc123").at(-1)).toBe(
          `unknown: ${why}`,
        );
        expect(outcome.lines.slice(-3)).toEqual([
          "",
          "1 directory, 20 B: 0 directories to remove (0 B).",
          `Nothing is known of what holds them: ${why}.`,
        ]);
      },
    );

    it("does nothing when a place cannot be read, asks for no process, and gives the code 2", async () => {
      const root = makeScratchDirectory("clean-unreadable-cleaning");
      const file = path.join(root, "a-file");
      writeFileSync(file, "");
      const places: CachePlaces = {
        "by-default": file,
        package: path.join(root, "empty"),
      };
      const listing = listingOf("");
      const given = acts();
      const outcome = await cleanCaches({
        places,
        apply: true,
        run: listing,
        now: () => NOW,
        stop: given.stop,
        remove: given.remove,
      });

      expect(outcome.code).toBe(2);
      expect(outcome.notRead?.startsWith(`${file} cannot be read: `)).toBe(
        true,
      );
      expect(listing.times()).toBe(0);
      expect(given.asked).toEqual([]);
      expect(outcome.lines).toEqual([
        ...headOf(places),
        "",
        `Nothing is done: ${String(outcome.notRead)}.`,
      ]);
    });

    it("says that there is nothing to do when no directory of states is there, with an anvil running or without", async () => {
      const running: readonly (readonly RunningAnvil[])[] = [
        [],
        [{ pid: ANVIL, ppid: RUNNER, cachePath: undefined }],
      ];
      for (const anvils of running) {
        const { caches } = makePlaces("clean-nothing");
        const listed = await cleanCaches({
          places: caches,
          apply: false,
          run: listingOf(psOf(anvils)),
          now: () => NOW,
        });
        const applied = await cleanCaches({
          places: caches,
          apply: true,
          run: listingOf(psOf(anvils)),
          now: () => NOW,
        });
        for (const outcome of [listed, applied]) {
          expect(outcome).toMatchObject({
            code: 0,
            removed: [],
            stopped: [],
            failures: [],
            notListed: null,
            notRead: null,
          });
          expect(outcome.lines.slice(0, 5)).toEqual([
            ...headOf(caches),
            "No directory of states is under either.",
          ]);
        }
        expect(listed.lines.at(-1)).toBe("Nothing to do.");
        expect(applied.lines.at(-1)).toBe("Removed nothing.");
      }
    });
  });

  describe("with --apply", () => {
    it("stops the orphan first, then removes what nothing holds, and leaves what an anvil holds and what changed within the minute", async () => {
      const scene = makeScene("apply");
      const given = acts();
      const outcome = await cleanCaches({
        places: scene.places,
        apply: true,
        run: scene.listing,
        now: () => NOW,
        stop: given.stop,
        remove: given.remove,
      });

      expect(outcome.code).toBe(0);
      expect(outcome.failures).toEqual([]);
      expect(outcome.stopped.map((anvil) => anvil.pid)).toEqual([ORPHAN]);
      expect(outcome.removed.map((cache) => cache.directory)).toEqual([
        scene.loose,
        scene.lost,
      ]);
      // The anvil is stopped before its directory is removed.
      expect(given.asked).toEqual([
        `stop ${ORPHAN}`,
        "remove anvil-state-07-12-2026-11-99zzzzzz",
        "remove ares-anvil-lost456",
      ]);

      const { lines } = outcome;
      expect(lines).toHaveLength(20);
      expect(lines.slice(0, 6)).toEqual([
        ...headOf(scene.places),
        ...TABLE_HEAD,
      ]);
      // The table says what the cleaning is about to do.
      expect(rowOf(lines, "ares-anvil-lost456").at(-1)).toBe("to remove");
      expect(lines.slice(10)).toEqual([
        "",
        `Stopped 1 anvil of the package whose parent was gone: ${ORPHAN}.`,
        "Removed 2 directories (1.5 KB):",
        "  anvil-state-07-12-2026-11-99zzzzzz",
        "  ares-anvil-lost456",
        "Left as they are:",
        "1 directory held by an anvil that runs (20 B):",
        "  ares-anvil-held123",
        "1 directory changed within the last minute (40 B):",
        "  ares-anvil-fresh789",
      ]);
    });

    it("removes the directories for real, and those alone", async () => {
      const scene = makeScene("for-real");
      const outcome = await cleanCaches({
        places: scene.places,
        apply: true,
        run: scene.listing,
        now: () => NOW,
        stop: () => Promise.resolve(),
      });

      expect(outcome.code).toBe(0);
      expect(existsSync(scene.loose)).toBe(false);
      expect(existsSync(scene.lost)).toBe(false);
      expect(existsSync(scene.held)).toBe(true);
      expect(existsSync(scene.fresh)).toBe(true);
    });

    it("leaves every directory of the place by default while an anvil runs without --cache-path, and removes those nothing holds", async () => {
      const { caches } = makePlaces("by-default");
      const first = withStates(
        caches,
        "by-default",
        "anvil-state-07-12-2026-11-aaaaaa1",
        [1_024],
      );
      const second = withStates(
        caches,
        "by-default",
        "anvil-state-07-12-2026-11-bbbbbb2",
        [2_048],
        NOW - 2 * HOUR,
      );
      withStates(caches, "package", "ares-anvil-abc123", [512], NOW - 3 * HOUR);
      const given = acts();
      const outcome = await cleanCaches({
        places: caches,
        apply: true,
        run: listingOf(
          psOf([{ pid: ANVIL, ppid: RUNNER, cachePath: undefined }]),
        ),
        now: () => NOW,
        stop: given.stop,
        remove: given.remove,
      });

      expect(outcome.code).toBe(0);
      expect(given.asked).toEqual(["remove ares-anvil-abc123"]);
      expect(outcome.lines.slice(-6)).toEqual([
        "Removed 1 directory (512 B):",
        "  ares-anvil-abc123",
        "Left as they are:",
        "2 directories held by an anvil that runs (3.0 KB):",
        "  anvil-state-07-12-2026-11-bbbbbb2",
        "  anvil-state-07-12-2026-11-aaaaaa1",
      ]);
      expect(existsSync(first)).toBe(true);
      expect(existsSync(second)).toBe(true);
    });

    it("says of a directory that could not be removed, removes the others, and gives the code 1", async () => {
      const scene = makeScene("failure");
      const removed: string[] = [];
      const outcome = await cleanCaches({
        places: scene.places,
        apply: true,
        run: scene.listing,
        now: () => NOW,
        stop: () => Promise.resolve(),
        remove: (directory) => {
          if (directory === scene.loose) {
            throw new Error("EACCES: permission denied, rmdir '…'");
          }
          removed.push(directory);
        },
      });

      expect(outcome.code).toBe(1);
      expect(outcome.failures).toEqual([
        {
          directory: scene.loose,
          why: "EACCES: permission denied, rmdir '…'",
        },
      ]);
      expect(removed).toEqual([scene.lost]);
      expect(outcome.lines.slice(-3, -1)).toEqual([
        "1 directory changed within the last minute (40 B):",
        "  ares-anvil-fresh789",
      ]);
      expect(outcome.lines.at(-1)).toBe(
        `Could not remove ${scene.loose}: EACCES: permission denied, rmdir '…'`,
      );
    });

    it.each(NOT_LISTED)(
      "removes nothing when the processes could not be listed by %s, and gives the code 2",
      async (_label, cause, run) => {
        const scene = makeScene("apply-unlisted");
        const given = acts();
        const outcome = await cleanCaches({
          places: scene.places,
          apply: true,
          run,
          now: () => NOW,
          stop: given.stop,
          remove: given.remove,
        });

        const why = notListedWhy(cause);
        expect(outcome.code).toBe(2);
        expect(outcome.removed).toEqual([]);
        expect(outcome.stopped).toEqual([]);
        expect(given.asked).toEqual([]);
        expect(rowOf(outcome.lines, "ares-anvil-lost456").at(-1)).toBe(
          `unknown: ${why}`,
        );
        expect(outcome.lines.slice(-2)).toEqual([
          "",
          `Nothing is removed: ${why}.`,
        ]);
      },
    );
  });

  describe("ends an anvil whose parent is gone", () => {
    /** Starts a process of the tests and gives its number once it printed that it is ready. */
    async function started(
      argumentsOfNode: readonly string[],
    ): Promise<number> {
      const child = spawn(process.execPath, argumentsOfNode, {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const pid = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.stdout.once("data", () => {
          const number = child.pid;
          if (number === undefined) {
            reject(new Error("the process has no number"));
          } else {
            resolve(number);
          }
        });
      });
      return pid;
    }

    /** Whether a process is gone: it is asked for with the signal 0. */
    const isGone = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };

    it("with the signal of termination when that ends it", async () => {
      const pid = await started([
        "-e",
        "process.stdout.write('ready\\n'); setInterval(() => {}, 1_000);",
      ]);
      const began = Date.now();
      await stopOrphan(pid, { sleep: pause, graceMs: 5_000 });
      expect(Date.now() - began).toBeLessThan(5_000);
      expect(isGone(pid)).toBe(true);
    }, 15_000);

    it("with the kill once its grace is spent when it takes no notice of the signal of termination", async () => {
      const pid = await started([
        "-e",
        "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1_000);",
      ]);
      const began = Date.now();
      await stopOrphan(pid, { sleep: pause, graceMs: 300 });
      // The grace was spent before the kill.
      expect(Date.now() - began).toBeGreaterThanOrEqual(300);
      expect(isGone(pid)).toBe(true);
    }, 15_000);

    it.each([0, -1, 1, 1.5])(
      "and never a number that is not that of a process, %p",
      async (number) => {
        await expect(
          stopOrphan(number, { sleep: pause, graceMs: 0 }),
        ).rejects.toThrow(`${number} is not the number of a process to end`);
      },
    );
  });
});
