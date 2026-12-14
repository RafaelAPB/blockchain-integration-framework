/*
 * The Besu all-in-one test ledger of Hyperledger Cacti for the suites of
 * this package: the image ghcr.io/hyperledger-cacti/besu-all-in-one in its
 * dev network, started through the Docker command line by the suite that
 * uses it and stopped by the same suite. The node is a container that lives
 * exactly as long as the test run.
 *
 * BesuTestLedger (cactus-test-tooling) starts the same image for the other
 * packages; from here it cannot be imported, because the package has no
 * build output in this checkout and its dependencies do not resolve from
 * this package. So this file holds what a suite needs of it, without a
 * dependency: the dev network, the health check that class gives its
 * container, and the host port of the JSON-RPC interface. Two things are
 * narrower here: only the JSON-RPC port is published, and it is published
 * on the loopback interface alone.
 *
 * The image is pulled when the daemon does not hold it, and nothing else
 * reaches the network: a container is started from the local image only.
 * The package is public, so the pull needs no account. A `denied` from the
 * registry is then a matter of the network the Docker command line goes
 * through (a VPN, or a stored login for ghcr.io without the packages
 * scope, which GitHub honors over an anonymous request): an image pulled
 * once outside of that, or built of tools/docker/besu-all-in-one and
 * tagged with the reference below, is found on the daemon and nothing is
 * pulled. The suite of this package is skipped while the daemon does not
 * hold the image, and prints why, unless ARES_REQUIRE_BESU is set.
 */

import { execFile } from "child_process";
import { randomBytes } from "crypto";
import { existsSync } from "fs";
import { join } from "path";

import {
  JsonRpcClient,
  quantityOf,
} from "../../../main/typescript/ledgers/evm/json-rpc-client";
import {
  EvmReceipt,
  EvmSigner,
  JsonRpcEscrow,
} from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import { normalizeAddress } from "../../../main/typescript/ledgers/evm/hex";
import { signLegacyTransaction } from "../../../main/typescript/ledgers/evm/legacy-transaction";

/**
 * The image of the ledger: the Besu all-in-one of Hyperledger Cacti, under
 * the name the organization publishes it by now, at the version the suites
 * of this repository give BesuTestLedger (the satp-hermes environment).
 * The default of that class still names the former name of the image.
 */
export const BESU_ALL_IN_ONE_IMAGE =
  "ghcr.io/hyperledger-cacti/besu-all-in-one:v3.0.1";

/** The network the node runs: dev, the network of the development accounts. */
const DEV_NETWORK = "BESU_NETWORK=dev";

/** The port of the JSON-RPC interface over HTTP, inside the container. */
const RPC_HTTP_PORT = 8545;

/**
 * The health check BesuTestLedger gives its container, with the type of the
 * request's body stated: a node that answers eth_chainId is a node up.
 */
const RPC_HEALTH_CHECK =
  "curl -X POST -H 'Content-Type: application/json' " +
  '--data \'{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}\' ' +
  `127.0.0.1:${RPC_HTTP_PORT}`;

/** How long the daemon has to hold the image: a pull on a slow link. */
const PULL_TIMEOUT_MS = 15 * 60_000;

/** How long a container has to become healthy: Besu on a first boot. */
const HEALTH_TIMEOUT_MS = 6 * 60_000;

/** How long a payment is awaited for its receipt: sixty seconds, a first transaction of a node on a first boot being late. */
const PAYMENT_RECEIPT_ATTEMPTS = 1200;
const PAYMENT_RECEIPT_PAUSE_MS = 50;

/** The Docker command line where the PATH names it; null when it is not installed. */
export function findDocker(): string | null {
  const directories = (process.env.PATH ?? "").split(":");
  for (const directory of directories) {
    if (directory !== "" && existsSync(join(directory, "docker"))) {
      return join(directory, "docker");
    }
  }
  return null;
}

/** Runs the Docker command line and returns what it wrote; a failure is the daemon's own message. */
function docker(args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      [...args],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null) {
          const reason = `${stderr.trim()} ${error.message}`.trim();
          reject(
            new Error(
              `docker ${args.join(" ")} failed: ${reason.slice(-2000)}`,
            ),
          );
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

/** Pulls the image when the daemon does not hold it. */
async function pullIfMissing(image: string): Promise<void> {
  const held = await docker(
    ["image", "inspect", "--format", "{{.Id}}", image],
    60_000,
  ).then(
    () => true,
    () => false,
  );
  if (held) {
    return;
  }
  try {
    await docker(["pull", image], PULL_TIMEOUT_MS);
  } catch (error) {
    throw new Error(
      `the daemon does not hold ${image} and the pull failed: ${
        (error as Error).message
      }`,
    );
  }
}

/** Whether a failure of the command line says that the container is not there. */
function isGone(error: unknown): boolean {
  return /no such object|not found/i.test((error as Error).message);
}

/** The last lines a container wrote, for the message of a failure. */
async function lastLinesOf(container: string): Promise<string> {
  try {
    return await docker(["logs", "--tail", "60", container], 60_000);
  } catch (error) {
    return `<no logs: ${(error as Error).message}>`;
  }
}

/** Stops a container and removes it; a container that is gone is stopped. */
async function removeContainer(container: string): Promise<void> {
  try {
    await docker(["stop", "--timeout", "20", container], 120_000);
    await docker(["rm", container], 60_000);
  } catch (error) {
    if (!isGone(error)) {
      throw error;
    }
  }
}

export interface HealthyContainerOptions {
  readonly image: string;
  /** The name the container is known by to the daemon. */
  readonly name: string;
  readonly env?: readonly string[];
  /** The arguments the image's entry point is given. */
  readonly command?: readonly string[];
  /** The port of the container that is published on the loopback interface, on a port the daemon chooses. */
  readonly port: number;
  /** The command the daemon runs in the container to tell whether it is up; its exit status is the answer. */
  readonly healthCheck: string;
}

export interface HealthyContainer {
  /** The port of the host where the published port answers. */
  readonly hostPort: number;
  /** Stops the container and removes it; resolves once it is gone. A second call resolves at once. */
  stop(): Promise<void>;
}

/**
 * Starts a container of a local image with a health check, and resolves once
 * the daemon reports it healthy. A container that exits before is reported
 * with the last lines of its logs, and is removed.
 */
export async function startHealthyContainer(
  options: HealthyContainerOptions,
): Promise<HealthyContainer> {
  const { name } = options;
  const env = (options.env ?? []).flatMap((entry) => ["--env", entry]);
  await docker(
    [
      "run",
      "--detach",
      "--pull",
      "never",
      "--name",
      name,
      ...env,
      "--publish",
      `127.0.0.1::${options.port}`,
      // The health check of BesuTestLedger: every second, up to 299 times.
      "--health-cmd",
      options.healthCheck,
      "--health-interval",
      "1s",
      "--health-timeout",
      "3s",
      "--health-retries",
      "299",
      "--health-start-period",
      "1s",
      options.image,
      ...(options.command ?? []),
    ],
    120_000,
  );
  try {
    await waitUntilHealthy(name);
    const published = await docker(
      [
        "inspect",
        "--format",
        `{{(index (index .NetworkSettings.Ports "${options.port}/tcp") 0).HostPort}}`,
        name,
      ],
      60_000,
    );
    const hostPort = Number(published);
    if (!Number.isInteger(hostPort) || hostPort <= 0) {
      throw new Error(
        `the daemon published no host port for ${options.port}/tcp of ${name}`,
      );
    }
    let stopping: Promise<void> | null = null;
    return {
      hostPort,
      stop: (): Promise<void> => {
        if (stopping === null) {
          stopping = removeContainer(name);
        }
        return stopping;
      },
    };
  } catch (error) {
    const logs = await lastLinesOf(name);
    await removeContainer(name).catch(() => undefined);
    throw new Error(
      `${name} (${options.image}) did not become healthy: ${
        (error as Error).message
      }\n--- the last lines of its logs ---\n${logs}`,
    );
  }
}

/** Resolves once the daemon reports the container healthy; a container that is not running any more is reported at once. */
async function waitUntilHealthy(container: string): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  for (;;) {
    const state = await docker(
      [
        "inspect",
        "--format",
        "{{.State.Status}} {{.State.Health.Status}}",
        container,
      ],
      60_000,
    );
    const [status, health] = state.split(" ");
    if (health === "healthy") {
      return;
    }
    if (status !== "running") {
      throw new Error(`the container is ${status}: ${state}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `not healthy after ${HEALTH_TIMEOUT_MS} ms (the daemon reports: ${state})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export interface BesuAllInOneNode {
  /** The JSON-RPC interface over HTTP of the node, on the loopback interface. */
  readonly url: string;
  /** Stops the node and resolves once its container is gone. */
  stop(): Promise<void>;
}

/**
 * Starts the Besu all-in-one ledger in its dev network and resolves once its
 * JSON-RPC interface answers. The image is pulled first when the daemon does
 * not hold it.
 */
export async function startBesuAllInOne(): Promise<BesuAllInOneNode> {
  await pullIfMissing(BESU_ALL_IN_ONE_IMAGE);
  const name = `ares-besu-all-in-one-${process.pid}-${randomBytes(3).toString("hex")}`;
  const container = await startHealthyContainer({
    image: BESU_ALL_IN_ONE_IMAGE,
    name,
    env: [DEV_NETWORK],
    port: RPC_HTTP_PORT,
    healthCheck: RPC_HEALTH_CHECK,
  });
  const url = `http://127.0.0.1:${container.hostPort}`;
  try {
    await waitUntilRpcAnswers(url);
  } catch (error) {
    await container.stop();
    throw error;
  }
  return { url, stop: () => container.stop() };
}

/** Resolves once the node answers eth_chainId over HTTP; a node that is not ready yet is asked again. */
async function waitUntilRpcAnswers(url: string): Promise<void> {
  const rpc = new JsonRpcClient({ url, timeoutMs: 5_000 });
  const deadline = Date.now() + 120_000;
  let last: string = "no answer";
  for (;;) {
    try {
      await rpc.call("eth_chainId");
      return;
    } catch (error) {
      last = (error as Error).message;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `the node at ${url} did not answer eth_chainId within 120 seconds: ${last}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** The identifier of the chain the node serves. */
export async function chainIdOf(rpc: JsonRpcClient): Promise<number> {
  return Number(
    quantityOf(await rpc.call("eth_chainId"), "the chain identifier"),
  );
}

/** The balance of an account at the latest block, in wei. */
export async function balanceOf(
  rpc: JsonRpcClient,
  address: string,
): Promise<bigint> {
  return quantityOf(
    await rpc.call("eth_getBalance", [normalizeAddress(address), "latest"]),
    "the balance",
  );
}

/** How a payment is made: the node, the chain its transactions are signed for, who pays, who is paid, and how much. */
export interface Payment {
  readonly url: string;
  readonly chainId: number;
  /** The account that pays; it holds the funds. */
  readonly payer: EvmSigner;
  readonly payee: string;
  /** The amount, in wei. */
  readonly value: bigint;
}

/**
 * Pays an account from a funded one, as the ledger adapter transacts: a
 * legacy transaction signed under EIP-155, sent to the node, and awaited for
 * its receipt. The genesis of the dev network funds its development
 * accounts and no others; an account outside them - a writer of a suite -
 * is funded by a transaction, the way an account is funded on a real ledger.
 * The receipt is awaited for sixty seconds: on a first boot the node takes
 * its first transaction late.
 */
export async function pay(payment: Payment): Promise<EvmReceipt> {
  const rpc = new JsonRpcClient({ url: payment.url });
  const client = new JsonRpcEscrow({
    url: payment.url,
    chainId: payment.chainId,
    receiptAttempts: PAYMENT_RECEIPT_ATTEMPTS,
    receiptPauseMs: PAYMENT_RECEIPT_PAUSE_MS,
  });
  const gasPrice = quantityOf(await rpc.call("eth_gasPrice"), "the gas price");
  const nonce = await client.nonceOf(payment.payer.address);
  const signed = signLegacyTransaction(
    {
      nonce,
      gasPrice,
      gasLimit: 21_000n,
      to: normalizeAddress(payment.payee),
      value: payment.value,
      data: new Uint8Array(),
    },
    payment.chainId,
    payment.payer.privateKey,
  );
  const takenAs = await rpc.call("eth_sendRawTransaction", [signed.raw]);
  if (takenAs !== signed.hash) {
    throw new Error(
      `the node took the payment under ${String(takenAs)}, its hash is ${signed.hash}`,
    );
  }
  const receipt = await client.waitForReceipt(
    signed.hash,
    normalizeAddress(payment.payee),
    new Uint8Array(),
    payment.payer,
  );
  if (receipt.status !== "success") {
    throw new Error(
      `the payment of ${payment.value} wei to ${payment.payee} reverted in ${signed.hash}`,
    );
  }
  return receipt;
}
