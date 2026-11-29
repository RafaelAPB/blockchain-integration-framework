/*
 * A local EVM node for the integration suites: the anvil of Foundry,
 * without a fork and without any network, started by the suite that uses it
 * and stopped by the same suite. The node is a child of the test run and
 * lives exactly as long as it.
 */

import { ChildProcess, spawn } from "child_process";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { resolve } from "path";

import { JsonRpcClient } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { toQuantity } from "../../../main/typescript/ledgers/evm/hex";

/** The chain identifier of a local node that starts with none given. */
export const LOCAL_CHAIN_ID = 31_337;

/** The compiled escrow, once `yarn run build:contracts` has run. */
export const ESCROW_ARTIFACT_PATH = resolve(
  __dirname,
  "../../../../dist/foundry/out/AresEscrow.sol/AresEscrow.json",
);

/** The node binary: the one Foundry installed, or null. */
export function findAnvil(): string | null {
  const installed = resolve(homedir(), ".foundry", "bin", "anvil");
  return existsSync(installed) ? installed : null;
}

/**
 * The creation code of a contract, read off its Foundry artifact. The
 * `object` field comes with a 0x prefix or without one, by the version of
 * Foundry; both are read as the bytes they name.
 */
export function creationCodeOfArtifact(artifactPath: string): Uint8Array {
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as {
    readonly bytecode: { readonly object: string };
  };
  const object = artifact.bytecode.object.replace(/^0x/, "");
  return new Uint8Array(Buffer.from(object, "hex"));
}

/** The creation code of the escrow, as Foundry compiled it. */
export function escrowCreationCode(): Uint8Array {
  return creationCodeOfArtifact(ESCROW_ARTIFACT_PATH);
}

/** The compiled plain store (AresPlainStore.sol), once `yarn run build:contracts` has run. */
export const PLAIN_STORE_ARTIFACT_PATH = resolve(
  ESCROW_ARTIFACT_PATH,
  "..",
  "..",
  "AresPlainStore.sol",
  "AresPlainStore.json",
);

/**
 * The creation code of the plain store (AresPlainStore.sol), as Foundry
 * compiled it: the store the single-operator baseline writes to.
 */
export function plainStoreCreationCode(): Uint8Array {
  return creationCodeOfArtifact(PLAIN_STORE_ARTIFACT_PATH);
}

export interface LocalEvmNode {
  readonly url: string;
  readonly chainId: number;
  /** Stops the node and resolves once it has exited. */
  stop(): Promise<void>;
}

/** The port the node reports on its output, or a failure. */
function readPort(node: ChildProcess): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error(`anvil: no port after 20 seconds\n${output}`)),
      20_000,
    );
    node.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const match = /127\.0\.0\.1:(\d+)/.exec(output);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolvePromise(Number(match[1]));
      }
    });
    node.on("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `anvil: exited (${String(code)}, ${String(signal)})\n${output}`,
        ),
      );
    });
    node.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function stopped(node: ChildProcess): Promise<void> {
  return new Promise((resolvePromise) => {
    if (node.exitCode !== null) {
      resolvePromise();
      return;
    }
    node.once("exit", () => resolvePromise());
    node.kill("SIGTERM");
  });
}

/** Starts a local node on a port that the system chooses. */
export async function startLocalEvmNode(
  chainId: number = LOCAL_CHAIN_ID,
): Promise<LocalEvmNode> {
  const anvil = findAnvil();
  if (anvil === null) {
    throw new Error("anvil (Foundry) is not installed");
  }
  const node = spawn(anvil, ["--port", "0", "--chain-id", String(chainId)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await readPort(node);
  return {
    url: `http://127.0.0.1:${port}`,
    chainId,
    stop: () => stopped(node),
  };
}

/** Gives an address a balance on a local node (a method of the test nodes only). */
export async function fund(
  rpc: JsonRpcClient,
  address: string,
  ether: bigint,
): Promise<void> {
  await rpc.call("anvil_setBalance", [address, toQuantity(ether * 10n ** 18n)]);
}
