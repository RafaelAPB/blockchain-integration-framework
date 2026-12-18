/*
 * Block-scoped real-ledger lifecycle manager for the Ares evaluation campaign.
 *
 * One block (one cell configuration across its probe, warm-ups, measured runs,
 * and invariant-checked twin run) owns a `BlockLedgerSession`:
 * - `evm-evm`: one Docker Anvil 1.5.1 container (`anvil_reset` between runs).
 * - `evm-fabric`: one Docker Anvil 1.5.1 container (source, `anvil_reset`
 *   between runs) + one `FabricTestLedgerV1` 2.5 LTS LevelDB container (target,
 *   deploys `ares-kv` once, isolates runs by namespace).
 * - `fabric-evm`: one `FabricTestLedgerV1` container (source, deploys `ares-kv`
 *   once, isolates runs by namespace) + one Docker Anvil 1.5.1 container
 *   (target, `anvil_reset` between runs).
 * - `fabric-fabric`: two `FabricTestLedgerV1` containers (source and target,
 *   started concurrently, each deploying `ares-kv` once, isolating runs by
 *   namespace).
 *
 * No ledger container is shared across blocks. Resumed sweeps start a new
 * `BlockLedgerSession` with a fresh `sessionTag`, so resumed runs never touch
 * earlier namespaces, and `<block>.manifest.json` records every container's
 * image, digest, limits, orderer batch settings, start/deploy latency, and
 * which ledger instance each run executed on.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

import {
  DockerAnvilManifestInfo,
  DockerAnvilNode,
  isDockerAvailable,
  startDockerAnvilNode,
} from "../../utils/docker-anvil-node";
import type {
  FabricBlockLedger,
  FabricBlockLedgerManifestInfo,
  OrdererBatchSettings,
} from "../../utils/fabric-aio-ledger";
import { ESCROW_ARTIFACT_PATH } from "../../utils/local-evm-node";
import { evalMemberIdsOf } from "../scenarios/eval-scenario";

/** The four real-ledger migration pairs of the evaluation campaign. */
export const EVAL_LEDGER_PAIRS = [
  "evm-evm",
  "evm-fabric",
  "fabric-evm",
  "fabric-fabric",
] as const;

export type EvalLedgerPair = (typeof EVAL_LEDGER_PAIRS)[number];

export function isEvalLedgerPair(value: string): value is EvalLedgerPair {
  return (EVAL_LEDGER_PAIRS as readonly string[]).includes(value);
}

export function sourceKindOfPair(pair: EvalLedgerPair): "evm" | "fabric" {
  return pair.startsWith("evm-") ? "evm" : "fabric";
}

export function targetKindOfPair(pair: EvalLedgerPair): "evm" | "fabric" {
  return pair.endsWith("-evm") ? "evm" : "fabric";
}

export function pairUsesFabric(pair: EvalLedgerPair): boolean {
  return pair !== "evm-evm";
}

export function pairUsesEvm(pair: EvalLedgerPair): boolean {
  return pair !== "fabric-fabric";
}

export function pairMetersTargetGas(pair: EvalLedgerPair): boolean {
  return targetKindOfPair(pair) === "evm";
}

/** Consistent human-readable pair label (`EVM–EVM`, `EVM–Fabric`, `Fabric–EVM`, `Fabric–Fabric`). */
export function pairDisplayLabel(pair: EvalLedgerPair): string {
  switch (pair) {
    case "evm-evm":
      return "EVM–EVM";
    case "evm-fabric":
      return "EVM–Fabric";
    case "fabric-evm":
      return "Fabric–EVM";
    case "fabric-fabric":
      return "Fabric–Fabric";
  }
}

export interface ManifestLedgerInstance {
  readonly instanceId: string;
  readonly role: "source" | "target" | "both";
  readonly kind: "evm" | "fabric";
  readonly containerName: string;
  readonly containerId: string;
  readonly image: string;
  readonly imageId: string;
  readonly repoDigest: string;
  readonly startMs: number;
  readonly deployMs?: number;
  readonly cpus?: string;
  readonly memory?: string;
  readonly tmpfsSize?: string;
  readonly networkName?: string;
  readonly fabricVersion?: string;
  readonly stateDatabase?: string;
  readonly orgList?: readonly string[];
  readonly endorsementPolicy?: string;
  readonly ordererBatch?: OrdererBatchSettings;
}

export interface RunLedgerInstanceRefs {
  readonly sourceInstanceId: string;
  readonly targetInstanceId: string;
  readonly runNamespacePrefix: string;
}

export interface BlockLedgerSession {
  readonly pair: EvalLedgerPair;
  readonly blockName: string;
  readonly sessionTag: string;
  readonly sourceFabric?: FabricBlockLedger;
  readonly targetFabric?: FabricBlockLedger;
  readonly manifestLedgers: readonly ManifestLedgerInstance[];
  /** Starts a fresh per-run Docker Anvil container (`~240ms`) tracked by this block session. */
  openRunAnvil(): Promise<DockerAnvilNode>;
  /** Allocates a fresh, collision-free run namespace prefix and returns the instance refs for the manifest. */
  nextRunBinding(
    slotHint?: string,
    runAnvil?: DockerAnvilNode,
  ): RunLedgerInstanceRefs;
  /** Destroys all containers, volumes, and bridge networks owned by this block session. Idempotent. */
  close(): Promise<void>;
}

export interface StartBlockLedgersOptions {
  readonly pair: EvalLedgerPair;
  readonly blockName: string;
  readonly committeeSize: number;
  readonly estimatedEntries?: number;
  readonly fabricBatchTimeout?: string;
  readonly anvilCpus?: string;
  readonly anvilMemory?: string;
}

function anvilManifestOf(
  info: DockerAnvilManifestInfo,
  role: "source" | "target" | "both",
): ManifestLedgerInstance {
  return {
    instanceId: info.containerName,
    role,
    kind: "evm",
    containerName: info.containerName,
    containerId: info.containerId,
    image: info.image,
    imageId: info.imageId,
    repoDigest: info.repoDigest,
    startMs: Math.round(info.startMs),
    cpus: info.cpus,
    memory: info.memory,
    tmpfsSize: info.tmpfsSize,
  };
}

function fabricManifestOf(
  info: FabricBlockLedgerManifestInfo,
  role: "source" | "target",
): ManifestLedgerInstance {
  return {
    instanceId: info.containerName,
    role,
    kind: "fabric",
    containerName: info.containerName,
    containerId: info.containerId,
    networkName: info.networkName,
    image: info.image,
    imageId: info.imageId,
    repoDigest: info.repoDigest,
    startMs: Math.round(info.startMs),
    deployMs: Math.round(info.deployMs),
    fabricVersion: info.fabricVersion,
    stateDatabase: info.stateDatabase,
    orgList: info.orgList,
    endorsementPolicy: info.endorsementPolicy,
    ordererBatch: info.ordererBatch,
  };
}

/** Verifies Docker daemon reachability and compiled Foundry artifacts before starting containers. */
export async function requireRealLedgerPrerequisites(
  pair: EvalLedgerPair,
): Promise<void> {
  if (!(await isDockerAvailable())) {
    throw new Error(
      `real ledger pair ${pair} requires a running Docker daemon`,
    );
  }
  if (pairUsesEvm(pair) && !existsSync(ESCROW_ARTIFACT_PATH)) {
    throw new Error(
      `real ledger pair ${pair} requires compiled Foundry contracts: run \`yarn run build:contracts\` first`,
    );
  }
}

/** Starts the per-block real ledger container(s) for `options.pair`. */
export async function startBlockLedgers(
  options: StartBlockLedgersOptions,
): Promise<BlockLedgerSession> {
  await requireRealLedgerPrerequisites(options.pair);

  const sessionTag = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const memberIds = evalMemberIdsOf(options.committeeSize);

  const activeAnvils = new Set<DockerAnvilNode>();
  let sourceFabric: FabricBlockLedger | undefined;
  let targetFabric: FabricBlockLedger | undefined;
  let runSeq = 0;

  const cleanupAll = async (): Promise<void> => {
    const anvils = [...activeAnvils];
    activeAnvils.clear();
    await Promise.all([
      ...anvils.map((node) => node.stop().catch(() => undefined)),
      sourceFabric?.stop().catch(() => undefined),
      targetFabric?.stop().catch(() => undefined),
    ]);
  };

  const onSignal = (): void => {
    void cleanupAll();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing === undefined) {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      closing = cleanupAll();
    }
    return closing;
  };

  try {
    const loadFabric = async () =>
      (await import("../../utils/fabric-aio-ledger")).startFabricBlockLedger;

    switch (options.pair) {
      case "evm-evm":
        break;
      case "evm-fabric": {
        const startFabricBlockLedger = await loadFabric();
        targetFabric = await startFabricBlockLedger({
          memberIds,
          batchTimeout: options.fabricBatchTimeout,
          blockLabel: `${options.blockName}-target`,
        });
        break;
      }
      case "fabric-evm": {
        const startFabricBlockLedger = await loadFabric();
        sourceFabric = await startFabricBlockLedger({
          memberIds,
          batchTimeout: options.fabricBatchTimeout,
          blockLabel: `${options.blockName}-source`,
        });
        break;
      }
      case "fabric-fabric": {
        const startFabricBlockLedger = await loadFabric();
        const [sourceRes, targetRes] = await Promise.allSettled([
          startFabricBlockLedger({
            memberIds,
            batchTimeout: options.fabricBatchTimeout,
            blockLabel: `${options.blockName}-source`,
          }),
          startFabricBlockLedger({
            memberIds,
            batchTimeout: options.fabricBatchTimeout,
            blockLabel: `${options.blockName}-target`,
          }),
        ]);
        if (sourceRes.status === "fulfilled") sourceFabric = sourceRes.value;
        if (targetRes.status === "fulfilled") targetFabric = targetRes.value;
        if (sourceRes.status === "rejected") throw sourceRes.reason;
        if (targetRes.status === "rejected") throw targetRes.reason;
        break;
      }
    }

    const manifestLedgers: ManifestLedgerInstance[] = [];
    if (sourceFabric !== undefined) {
      manifestLedgers.push(fabricManifestOf(sourceFabric.info, "source"));
    }
    if (targetFabric !== undefined) {
      manifestLedgers.push(fabricManifestOf(targetFabric.info, "target"));
    }
    let recordedEvmManifest = false;
    const evmRole: "source" | "target" | "both" =
      options.pair === "evm-evm"
        ? "both"
        : options.pair === "evm-fabric"
          ? "source"
          : "target";

    const openRunAnvil = async (): Promise<DockerAnvilNode> => {
      if (!pairUsesEvm(options.pair)) {
        throw new Error(
          `startBlockLedgers(${options.pair}): pair uses no EVM ledger`,
        );
      }
      const rawNode = await startDockerAnvilNode({
        cpus: options.anvilCpus,
        memory: options.anvilMemory,
        blockLabel: options.blockName,
      });
      if (!recordedEvmManifest) {
        recordedEvmManifest = true;
        manifestLedgers.push(anvilManifestOf(rawNode.info, evmRole));
      }
      const wrapped: DockerAnvilNode = {
        ...rawNode,
        stop: async () => {
          activeAnvils.delete(wrapped);
          await rawNode.stop();
        },
      };
      activeAnvils.add(wrapped);
      return wrapped;
    };

    return {
      pair: options.pair,
      blockName: options.blockName,
      sessionTag,
      sourceFabric,
      targetFabric,
      manifestLedgers,
      openRunAnvil,
      nextRunBinding: (
        slotHint?: string,
        runAnvil?: DockerAnvilNode,
      ): RunLedgerInstanceRefs => {
        runSeq += 1;
        const safeBlock = options.blockName.slice(-48);
        const slotPart = slotHint ?? `s${runSeq}`;
        const sourceInstanceId =
          sourceFabric?.info.containerName ??
          runAnvil?.info.containerName ??
          "";
        const targetInstanceId =
          targetFabric?.info.containerName ??
          runAnvil?.info.containerName ??
          "";
        return {
          sourceInstanceId,
          targetInstanceId,
          runNamespacePrefix: `${safeBlock}:${sessionTag}:${slotPart}:${runSeq}`,
        };
      },
      close,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
