/*
 * How a suite starts a local EVM node: the anvil of Foundry, with the
 * arguments that keep a port for the system to choose and a cache of the
 * states of the node that is the node's own and goes with it.
 *
 * No node is started here, and no directory is made: the process and the two
 * calls on the file system are replaced. What a cell does on a real node is
 * checked by the suites on the node.
 */

import { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { PassThrough } from "stream";

import {
  ANVIL_ARGUMENTS,
  LOCAL_CHAIN_ID,
  startLocalEvmNode,
} from "../utils/local-evm-node";

const CACHE = "/tmp/ares-anvil-of-the-test";

jest.mock("child_process", () => ({ spawn: jest.fn() }));
jest.mock("fs", () => ({
  ...jest.requireActual("fs"),
  // The node is looked for where Foundry installs it: it is found, whatever
  // the machine holds.
  existsSync: () => true,
  mkdtempSync: jest.fn(() => CACHE),
  rmSync: jest.fn(),
}));

import { spawn } from "child_process";
import { mkdtempSync, rmSync } from "fs";

const spawned = spawn as jest.Mock;
const removed = rmSync as jest.Mock;
const made = mkdtempSync as jest.Mock;

/** A node whose output is `stdout`, which ends when it is asked to. */
function fakeNode(stdout: PassThrough): ChildProcess {
  const node = Object.assign(new EventEmitter(), {
    stdout,
    exitCode: null as number | null,
  }) as unknown as ChildProcess;
  return Object.assign(node, {
    // The process ends as a child of Node does: its exit code is set, then
    // its exit is emitted.
    kill: jest.fn(() => {
      Object.assign(node, { exitCode: 0 });
      process.nextTick(() => node.emit("exit", 0, null));
      return true;
    }),
  });
}

/** The arguments of the node of the n-th start, counted from zero. */
function argumentsOf(call: number): readonly string[] {
  return (spawned.mock.calls[call] as unknown as [string, string[]])[1];
}

/** The node of the n-th start, counted from zero. */
function nodeOf(call: number): ChildProcess & { kill: jest.Mock } {
  return spawned.mock.results[call].value as ChildProcess & {
    kill: jest.Mock;
  };
}

describe("the local EVM node of a suite", () => {
  beforeEach(() => {
    spawned.mockReset();
    removed.mockReset();
    made.mockClear();
    spawned.mockImplementation(() => {
      const stdout = new PassThrough();
      // The port is printed once the starter listens for it.
      process.nextTick(() => stdout.write("Listening on 127.0.0.1:8545\n"));
      return fakeNode(stdout);
    });
  });

  test("is started with a port the system chooses, its chain, and a cache of its states of its own", async () => {
    const node = await startLocalEvmNode();
    expect(spawn).toHaveBeenCalledTimes(1);
    const [binary, args, options] = spawned.mock.calls[0] as [
      string,
      string[],
      unknown,
    ];
    expect(binary.replace(/\\/g, "/")).toMatch(/\/\.foundry\/bin\/anvil$/);
    expect(ANVIL_ARGUMENTS).toEqual(["--port", "0"]);
    expect(LOCAL_CHAIN_ID).toBe(31_337);
    expect(node.url).toBe("http://127.0.0.1:8545");
    expect(node.chainId).toBe(31_337);
    // Anvil is left to keep the states of its older blocks on disk and to
    // read them back: a run reads its source at the cut-off height, more
    // than a hundred blocks back.
    expect(args).not.toContain("--max-persisted-states");
    expect(args).not.toContain("--prune-history");
    expect(args).toEqual([
      "--port",
      "0",
      "--chain-id",
      "31337",
      "--cache-path",
      CACHE,
    ]);
    expect(options).toEqual({ stdio: ["ignore", "pipe", "pipe"] });
    expect(removed).not.toHaveBeenCalled();
    await node.stop();
  });

  test("makes its cache under the temporary directory of the system, one a node, and takes the identifier of its chain", async () => {
    expect(made).not.toHaveBeenCalled();
    await startLocalEvmNode();
    expect(made).toHaveBeenCalledTimes(1);
    // One call, on the path the directory is made at the end of.
    expect(made.mock.calls[0]).toHaveLength(1);
    expect(String(made.mock.calls[0][0]).replace(/\\/g, "/")).toMatch(
      /\/ares-anvil-$/,
    );

    const other = await startLocalEvmNode(1);
    expect(made).toHaveBeenCalledTimes(2);
    expect(other.chainId).toBe(1);
    expect(other.url).toBe("http://127.0.0.1:8545");
    const args = argumentsOf(1);
    expect(args.slice(0, ANVIL_ARGUMENTS.length)).toEqual(ANVIL_ARGUMENTS);
    expect(args[args.indexOf("--chain-id") + 1]).toBe("1");
    expect(args[args.indexOf("--cache-path") + 1]).toBe(CACHE);
  });

  test("takes its cache with it when it is stopped, and is asked to end once", async () => {
    const node = await startLocalEvmNode();
    await node.stop();
    const child = nodeOf(0);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(removed).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith(CACHE, {
      recursive: true,
      force: true,
    });
    await node.stop();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledTimes(1);
  });

  test("a node that ends before it prints a port is asked to end, and its cache goes too", async () => {
    spawned.mockImplementation(() => {
      const node = fakeNode(new PassThrough());
      process.nextTick(() => node.emit("exit", 1, null));
      return node;
    });
    await expect(startLocalEvmNode()).rejects.toThrow(/anvil: exited/);
    expect(nodeOf(0).kill).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith(CACHE, {
      recursive: true,
      force: true,
    });
  });
});
