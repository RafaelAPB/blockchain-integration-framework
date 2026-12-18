/*
 * Containerized Foundry Anvil test ledger for real-ledger evaluation and
 * integration tests.
 *
 * Runs the official Foundry 1.5.1 image pinned by multi-arch digest, enforces
 * explicit CPU and memory limits, mounts an ephemeral tmpfs at `/anvil-cache`
 * for `--cache-path` so zero state-cache files touch the host disk, labels
 * every container with `ares.managed=true` and `ares.role=anvil` so `eval.ts
 * clean` can reap orphans, and supports fast between-run state resets via
 * `anvil_reset` (or `evm_snapshot` / `evm_revert`).
 */

import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import {
  JsonRpcClient,
  quantityOf,
} from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { LOCAL_CHAIN_ID, LocalEvmNode } from "./local-evm-node";

/** Official Foundry 1.5.1 multi-arch manifest digest on GHCR. */
export const ANVIL_DOCKER_IMAGE_TAG = "ghcr.io/foundry-rs/foundry:v1.5.1";
export const ANVIL_DOCKER_IMAGE_DIGEST =
  "sha256:3a70bfa9bd2c732a767bb60d12c8770b40e8f9b6cca28efc4b12b1be81c7f28e";
export const ANVIL_DOCKER_IMAGE = `${ANVIL_DOCKER_IMAGE_TAG}@${ANVIL_DOCKER_IMAGE_DIGEST}`;

export const ARES_MANAGED_LABEL = "ares.managed=true";
export const ARES_ANVIL_ROLE_LABEL = "ares.role=anvil";
export const ARES_ANVIL_CONTAINER_PREFIX = "ares-anvil-";

export const DEFAULT_ANVIL_CPUS = "2";
export const DEFAULT_ANVIL_MEMORY = "2g";
export const DEFAULT_ANVIL_TMPFS_BYTES = "volume:/tmp/anvil-cache";

const ANVIL_INTERNAL_PORT = 8545;

export interface DockerAnvilOptions {
  readonly chainId?: number;
  readonly cpus?: string;
  readonly memory?: string;
  readonly tmpfsSize?: string;
  readonly maxPersistedStates?: number;
  readonly blockLabel?: string;
}

export interface ContainerResourceSample {
  readonly memUsageBytes: number;
  readonly memLimitBytes: number;
  readonly peakMemBytes: number;
  readonly cpuPercent: number;
  readonly cpuUsageUsec: number | null;
}

export interface DockerAnvilManifestInfo {
  readonly containerName: string;
  readonly containerId: string;
  readonly image: string;
  readonly imageId: string;
  readonly repoDigest: string;
  readonly cpus: string;
  readonly memory: string;
  readonly tmpfsSize: string;
  readonly startMs: number;
}

export interface DockerAnvilNode extends LocalEvmNode {
  readonly info: DockerAnvilManifestInfo;
  /** Resets chain state to genesis block 0 (`anvil_reset`) without restarting the container. */
  reset(): Promise<void>;
  /** Takes an EVM state snapshot (`evm_snapshot`). */
  snapshot(): Promise<string>;
  /** Reverts to a prior EVM state snapshot (`evm_revert`). */
  revert(snapshotId: string): Promise<boolean>;
  /** Reads current + cgroup-peak RAM and CPU metrics of the container. */
  readResources(): Promise<ContainerResourceSample>;
}

function runDocker(
  args: readonly string[],
  timeoutMs = 120_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      [...args],
      { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = `${stderr.trim()} ${error.message}`.trim();
          reject(
            new Error(
              `docker ${args.slice(0, 4).join(" ")} failed: ${detail.slice(-1500)}`,
            ),
          );
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

/** Checks whether the Docker daemon is reachable without starting any container. */
export async function isDockerAvailable(): Promise<boolean> {
  try {
    await runDocker(["info", "--format", "{{.ServerVersion}}"], 10_000);
    return true;
  } catch {
    return false;
  }
}

/** Synchronous Docker daemon check for Jest top-level `describeIfDocker` guards. */
export function isDockerAvailableSync(): boolean {
  try {
    const res = spawnSync(
      "docker",
      ["info", "--format", "{{.ServerVersion}}"],
      {
        timeout: 5_000,
        stdio: "ignore",
      },
    );
    return res.status === 0;
  } catch {
    return false;
  }
}

/** Parses Docker human byte strings such as `42.5MiB`, `1.2GiB`, `832kB`, `0B`. */
export function parseDockerBytes(raw: string): number {
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]*)\s*$/.exec(raw);
  if (match === null) {
    return 0;
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? "B").toUpperCase();
  const multipliers: Readonly<Record<string, number>> = {
    B: 1,
    KB: 1_000,
    KIB: 1_024,
    MB: 1_000 ** 2,
    MIB: 1_024 ** 2,
    GB: 1_000 ** 3,
    GIB: 1_024 ** 3,
  };
  return Math.round(value * (multipliers[unit] ?? 1));
}

/** Reads current RAM/CPU from `docker stats` and kernel peak RAM/CPU from cgroup files inside a container. */
export async function sampleContainerResources(
  containerIdOrName: string,
): Promise<ContainerResourceSample> {
  const statsJson = await runDocker(
    ["stats", "--no-stream", "--format", "{{json .}}", containerIdOrName],
    15_000,
  );
  const parsed = JSON.parse(statsJson) as {
    readonly MemUsage?: string;
    readonly CPUPerc?: string;
  };
  const [usedPart = "0B", limitPart = "0B"] = (parsed.MemUsage ?? "").split(
    "/",
  );
  const memUsageBytes = parseDockerBytes(usedPart);
  const memLimitBytes = parseDockerBytes(limitPart);
  const cpuPercent =
    Number.parseFloat((parsed.CPUPerc ?? "0").replace("%", "")) || 0;

  let peakMemBytes = memUsageBytes;
  let cpuUsageUsec: number | null = null;
  try {
    const cgroupRaw = await runDocker(
      [
        "exec",
        containerIdOrName,
        "sh",
        "-c",
        "(cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes 2>/dev/null || echo 0); " +
          "(awk '/^usage_usec/ {print $2}' /sys/fs/cgroup/cpu.stat 2>/dev/null || echo '')",
      ],
      10_000,
    );
    const lines = cgroupRaw.split(/\r?\n/).map((line) => line.trim());
    const cgroupPeak = Number(lines[0] ?? "0");
    if (Number.isFinite(cgroupPeak) && cgroupPeak > peakMemBytes) {
      peakMemBytes = cgroupPeak;
    }
    if (lines[1] !== undefined && lines[1] !== "") {
      const usec = Number(lines[1]);
      if (Number.isFinite(usec)) {
        cpuUsageUsec = usec;
      }
    }
  } catch {
    // Fallback to point-in-time `docker stats` sample when exec is unavailable.
  }

  return {
    memUsageBytes,
    memLimitBytes,
    peakMemBytes,
    cpuPercent,
    cpuUsageUsec,
  };
}

async function ensureImagePresent(image: string): Promise<{
  readonly imageId: string;
  readonly repoDigest: string;
}> {
  const inspectFormat = "{{.Id}}|{{json .RepoDigests}}";
  const readInfo = async (): Promise<{
    readonly imageId: string;
    readonly repoDigest: string;
  } | null> => {
    try {
      const out = await runDocker(
        ["image", "inspect", "--format", inspectFormat, image],
        30_000,
      );
      const sep = out.indexOf("|");
      const imageId = sep >= 0 ? out.slice(0, sep) : out;
      const digests =
        sep >= 0 ? (JSON.parse(out.slice(sep + 1)) as string[]) : [];
      return {
        imageId,
        repoDigest: digests[0] ?? image,
      };
    } catch {
      return null;
    }
  };
  const existing = await readInfo();
  if (existing !== null) {
    return existing;
  }
  await runDocker(["pull", "--quiet", image], 10 * 60_000);
  const pulled = await readInfo();
  if (pulled === null) {
    throw new Error(`docker pull succeeded, but image ${image} is missing`);
  }
  return pulled;
}

async function waitForRpc(url: string, expectedChainId: number): Promise<void> {
  const rpc = new JsonRpcClient({ url, timeoutMs: 2_000 });
  const deadline = Date.now() + 30_000;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const raw = await rpc.call<string>("eth_chainId");
      const got = Number(quantityOf(raw, "eth_chainId"));
      if (got !== expectedChainId) {
        throw new Error(
          `expected chainId ${expectedChainId}, got ${String(got)}`,
        );
      }
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `anvil in Docker at ${url} did not answer within 30s: ${lastError}`,
  );
}

async function forceRemoveContainer(nameOrId: string): Promise<void> {
  try {
    await runDocker(["rm", "-f", "-v", nameOrId], 30_000);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!/no such container|not found/i.test(msg)) {
      throw error;
    }
  }
}

/** Starts a containerized Anvil 1.5.1 node and waits until JSON-RPC responds. */
export async function startDockerAnvilNode(
  options: DockerAnvilOptions = {},
): Promise<DockerAnvilNode> {
  const chainId = options.chainId ?? LOCAL_CHAIN_ID;
  const cpus = options.cpus ?? DEFAULT_ANVIL_CPUS;
  const memory = options.memory ?? DEFAULT_ANVIL_MEMORY;
  const tmpfsSize = options.tmpfsSize ?? DEFAULT_ANVIL_TMPFS_BYTES;
  const imageMeta = await ensureImagePresent(ANVIL_DOCKER_IMAGE);

  const containerName = `${ARES_ANVIL_CONTAINER_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`;
  const t0 = performance.now();

  const anvilArgs = [
    "--host",
    "0.0.0.0",
    "--port",
    String(ANVIL_INTERNAL_PORT),
    "--chain-id",
    String(chainId),
    "--cache-path",
    "/tmp/anvil-cache",
    ...(options.maxPersistedStates !== undefined
      ? ["--max-persisted-states", String(options.maxPersistedStates)]
      : []),
  ];

  const labels = [
    "--label",
    ARES_MANAGED_LABEL,
    "--label",
    ARES_ANVIL_ROLE_LABEL,
    ...(options.blockLabel !== undefined
      ? ["--label", `ares.block=${options.blockLabel}`]
      : []),
  ];

  const storageMount =
    options.tmpfsSize !== undefined && !options.tmpfsSize.startsWith("volume:")
      ? ["--tmpfs", `/tmp:rw,noexec,nosuid,size=${options.tmpfsSize},mode=1777`]
      : ["--volume", "/tmp"];

  const containerId = await runDocker(
    [
      "run",
      "--detach",
      "--rm",
      "--pull",
      "never",
      "--name",
      containerName,
      ...labels,
      "--cpus",
      cpus,
      "--memory",
      memory,
      "--memory-swap",
      memory,
      ...storageMount,
      "--publish",
      `127.0.0.1::${ANVIL_INTERNAL_PORT}`,
      "--entrypoint",
      "anvil",
      ANVIL_DOCKER_IMAGE,
      ...anvilArgs,
    ],
    60_000,
  );

  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= forceRemoveContainer(containerName);
    return stopping;
  };

  try {
    const portOut = await runDocker(
      [
        "inspect",
        "--format",
        `{{(index (index .NetworkSettings.Ports "${ANVIL_INTERNAL_PORT}/tcp") 0).HostPort}}`,
        containerName,
      ],
      15_000,
    );
    const hostPort = Number(portOut);
    if (!Number.isInteger(hostPort) || hostPort <= 0) {
      throw new Error(
        `Docker published no host port for ${containerName} (got "${portOut}")`,
      );
    }
    const url = `http://127.0.0.1:${hostPort}`;
    await waitForRpc(url, chainId);
    const startMs = performance.now() - t0;
    const rpc = new JsonRpcClient({ url });

    return {
      url,
      chainId,
      info: {
        containerName,
        containerId,
        image: ANVIL_DOCKER_IMAGE,
        imageId: imageMeta.imageId,
        repoDigest: imageMeta.repoDigest,
        cpus,
        memory,
        tmpfsSize,
        startMs,
      },
      reset: async () => {
        await rpc.call("anvil_reset", []);
      },
      snapshot: () => rpc.call<string>("evm_snapshot", []),
      revert: (snapshotId: string) =>
        rpc.call<boolean>("evm_revert", [snapshotId]),
      readResources: () => sampleContainerResources(containerName),
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}

/** Lists all Ares-managed Anvil containers (`ares.role=anvil`). */
export async function listManagedAnvilContainers(): Promise<readonly string[]> {
  const out = await runDocker(
    [
      "ps",
      "-a",
      "--filter",
      `label=${ARES_MANAGED_LABEL}`,
      "--filter",
      `label=${ARES_ANVIL_ROLE_LABEL}`,
      "--format",
      "{{.Names}}",
    ],
    15_000,
  );
  return out === "" ? [] : out.split(/\r?\n/).filter(Boolean);
}
