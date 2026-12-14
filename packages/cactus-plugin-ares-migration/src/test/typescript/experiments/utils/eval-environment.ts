/*
 * The software and the hardware a cell of the evaluation ran on, as the
 * manifest beside its report records them (eval-manifest.ts): the versions
 * that decide what the numbers of a cell mean, read at the moment the report
 * is written.
 *
 * Nothing here reads an environment variable other than PATH, and nothing
 * reads a file of the environment: a tool is looked up on the PATH, and it
 * runs with the PATH and nothing else, so that no variable of the shell
 * reaches a child process or the manifest. A tool that is not on the PATH,
 * or that fails, is recorded as absent (null) and is not looked for anywhere
 * else: a manifest says what was measured, and an absent version is
 * information too.
 */

import { execFileSync } from "child_process";
import { accessSync, constants, readFileSync, statSync } from "fs";
import os from "os";
import path from "path";

/** The root of the package, where its package.json and its Foundry project are: four levels up from this file. */
export const PACKAGE_ROOT = path.resolve(__dirname, "../../../../..");

/** How long a tool has to answer before it counts as absent, in milliseconds. */
const TOOL_TIMEOUT_MS = 10_000;

/** The most a tool may print before it counts as failed: a status of the whole tree can be long. */
const TOOL_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** A command run in a directory, answering what it printed; it throws when the command fails. The command is the full path of its executable, found on the PATH it is given. */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
  path: string,
) => string;

/**
 * Runs a command with the PATH and nothing else in its environment: the
 * PATH it was found on, as it would be had a shell that holds no other
 * variable looked it up.
 */
export const runCommand: CommandRunner = (command, args, cwd, path) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { PATH: path },
    timeout: TOOL_TIMEOUT_MS,
    maxBuffer: TOOL_MAX_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  });

/**
 * The full path of the executable of that name, in the first directory of
 * the PATH that holds one; null when none does. A directory of that name,
 * a file without the right to execute and an entry that is not there are
 * passed over, as a shell passes over them.
 */
export function commandOnPath(
  command: string,
  pathValue: string,
): string | null {
  for (const directory of pathValue.split(path.delimiter)) {
    // An empty entry of the PATH means the working directory to a shell;
    // it names no directory here, so that nothing is run from where the
    // process happens to stand.
    if (directory === "") {
      continue;
    }
    const candidate = path.join(directory, command);
    try {
      // The test of the right to execute alone lets a directory through,
      // as it does every directory its owner may search; only a file is a
      // command.
      if (!statSync(candidate).isFile()) {
        continue;
      }
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory: the next one is looked at.
    }
  }
  return null;
}

/** The software a cell ran on. A field is null when its tool is absent or could not be asked. */
export interface SoftwareEnvironment {
  /** The version of Node, as `v24.22.1`. */
  readonly node: string;
  /** The name and the version of this package, read off its package.json. */
  readonly package: {
    readonly name: string;
    readonly version: string;
  };
  /** The commit HEAD points to; null outside a repository, or without git. */
  readonly commit: string | null;
  /**
   * Whether the tree of the package differs from HEAD: a file modified,
   * added or deleted, staged or not, or a file git does not track. Files
   * git ignores (the build, the reports) do not count. Null outside a
   * repository, or without git.
   */
  readonly dirty: boolean | null;
  /** The version of forge as forge prints it; null when forge is not on the PATH or did not answer. */
  readonly forge: string | null;
  /**
   * The version of the Solidity compiler forge resolves for the project of
   * the package (the `solc` of its foundry.toml); null when forge is not on
   * the PATH or resolved none.
   */
  readonly solc: string | null;
}

/** The hardware a cell ran on. */
export interface HardwareEnvironment {
  /** The platform, as `darwin` or `linux`. */
  readonly platform: string;
  /** The release of the operating system's kernel. */
  readonly release: string;
  /** The architecture of the processor, as `arm64`. */
  readonly arch: string;
  /** The model of the processor; null when the system does not name it. */
  readonly cpuModel: string | null;
  /** The logical processors the system reports. */
  readonly cpuCount: number;
  /** The memory the system has, in bytes. */
  readonly totalMemoryBytes: number;
}

/** What git says of the tree the manifest is written from. */
export interface GitState {
  readonly commit: string | null;
  readonly dirty: boolean | null;
}

/** The commit among what `git rev-parse HEAD` printed: the hash alone, or null when it printed anything else (no HEAD yet). */
export function commitOf(head: string): string | null {
  const hash = head.trim();
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(hash) ? hash : null;
}

/** Whether the tree is dirty, from what `git status --porcelain` printed: dirty when it printed one line or more. */
export function isDirty(status: string): boolean {
  return status.trim() !== "";
}

/**
 * The state of the tree, from what the two commands of git printed. The
 * porcelain status names every path that differs from HEAD, one per line,
 * tracked or not; a tree that differs in nothing prints nothing.
 */
export function gitStateOf(head: string, status: string): GitState {
  return { commit: commitOf(head), dirty: isDirty(status) };
}

/** The version of forge in what `forge --version` printed: the text after `Version:` on the first line. */
export function forgeVersionOf(output: string): string | null {
  const firstLine = output.split("\n", 1)[0]?.trim() ?? "";
  const at = firstLine.indexOf("Version:");
  const version = at < 0 ? firstLine : firstLine.slice(at + "Version:".length);
  return version.trim() === "" ? null : version.trim();
}

/**
 * The versions of the Solidity compiler in what `forge compiler resolve
 * --json` printed: the object of the compiler names, each holding the
 * versions the project resolves. Several versions are set off by a comma;
 * a project that resolves none gives null.
 */
export function solcVersionOf(output: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") {
    return null;
  }
  const compilers = Object.values(parsed as Record<string, unknown>);
  const versions = compilers.flatMap((resolved) => {
    if (!Array.isArray(resolved)) {
      return [];
    }
    return resolved.flatMap((entry) => {
      const version = (entry as { version?: unknown } | null)?.version;
      return typeof version === "string" ? [version] : [];
    });
  });
  return versions.length === 0 ? null : versions.join(", ");
}

/** The hardware of this machine. */
export function readHardware(): HardwareEnvironment {
  const processors = os.cpus();
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpuModel: processors[0]?.model ?? null,
    cpuCount: processors.length,
    totalMemoryBytes: os.totalmem(),
  };
}

/** What readSoftware may be given in place of what it would read itself, so that it can be exercised against a tree of its own. */
export interface ReadSoftwareOptions {
  /** The root of the package; the package this file is part of when omitted. */
  readonly packageRoot?: string;
  /** The PATH the tools are looked up on; the PATH of the process when omitted. */
  readonly path?: string;
  /** How a command is run; runCommand, with the PATH alone in its environment, when omitted. */
  readonly run?: CommandRunner;
  /** The version of Node; the version of the process when omitted. */
  readonly node?: string;
}

/**
 * The software a cell of this package ran on. Git is asked for the commit
 * and for the state of the tree of the package, forge for its own version
 * and for the compiler it resolves; each of the three is null when it is
 * not on the PATH or does not answer, and nothing else is tried in its
 * place.
 */
export function readSoftware(
  options: ReadSoftwareOptions = {},
): SoftwareEnvironment {
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  const pathValue = options.path ?? process.env.PATH ?? "";
  const run = options.run ?? runCommand;
  const manifest = JSON.parse(
    readFileSync(path.join(packageRoot, "package.json"), "utf8"),
  ) as { name?: unknown; version?: unknown };

  // A tool is looked up on the PATH and run by its full path, with that
  // PATH and nothing else in its environment. A tool that fails leaves
  // what it was asked for unknown, which is what a manifest records for it.
  const asked = (command: string, args: readonly string[]): string | null => {
    const executable = commandOnPath(command, pathValue);
    if (executable === null) {
      return null;
    }
    try {
      return run(executable, args, packageRoot, pathValue);
    } catch {
      return null;
    }
  };

  const status = asked("git", [
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--",
    ".",
  ]);
  let git: GitState = { commit: null, dirty: null };
  // A tree that has no HEAD yet (its first commit is not made) is still a
  // tree git can tell from nothing; a failed status tells nothing.
  if (status !== null) {
    git = gitStateOf(asked("git", ["rev-parse", "HEAD"]) ?? "", status);
  }

  // Forge resolves the compiler of the project it is run from: the Foundry
  // project of the package.
  const forge = forgeVersionOf(asked("forge", ["--version"]) ?? "");
  const solc = solcVersionOf(
    asked("forge", ["compiler", "resolve", "--json"]) ?? "",
  );

  return {
    node: options.node ?? process.version,
    package: {
      name: typeof manifest.name === "string" ? manifest.name : "",
      version: typeof manifest.version === "string" ? manifest.version : "",
    },
    commit: git.commit,
    dirty: git.dirty,
    forge,
    solc,
  };
}
