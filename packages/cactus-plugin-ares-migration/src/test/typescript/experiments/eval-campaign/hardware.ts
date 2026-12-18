/*
 * Hardware calibration, hybrid CPU pinning, Linux/WSL2 guardrails, disjoint
 * worker partitioning + merge (`<= 4` workers), and `hardware.json` / Setup
 * prose emission (Part D).
 *
 * Works cleanly on both Linux/WSL2 (`taskset`, `/proc/cpuinfo`, `/proc/meminfo`,
 * `/sys/devices/system/cpu`) and macOS/Darwin (graceful fallback without
 * `taskset`).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CampaignCellVariables } from "../utils/experiments";
import type { SoftwareEnvironment } from "../utils/eval-environment";
import { Launch, resolveOnPath } from "./process";

function cellWorkUnits(cell: CampaignCellVariables): number {
  const entries =
    (cell.asset ?? "oracle") === "token"
      ? (cell.holdersPerContract ?? 10) * cell.contracts
      : cell.keys + cell.contracts;
  return entries * (cell.committeeSize + 1);
}

export const HARDWARE_FILE = "hardware.json";
export const HARDWARE_SETUP_MD = "hardware-setup.md";
export const MAX_CAMPAIGN_WORKERS = 4;

export interface CalibratedCore {
  readonly cpu: number;
  readonly maxFreqKhz: number | null;
  readonly opsPerSec: number;
  readonly tier: "fast" | "slow";
}

export interface CpuCalibration {
  readonly pinningSupported: boolean;
  readonly tasksetPath: string | null;
  readonly fastCores: readonly number[];
  readonly slowCores: readonly number[];
  /** Selected logical CPUs (up to 8 fast + 8 slow on hybrid systems, or all CPUs). */
  readonly selectedCores: readonly number[];
  readonly cores: readonly CalibratedCore[];
}

export interface MemoryAndOsDetails {
  readonly isWsl2: boolean;
  readonly kernelRelease: string;
  readonly totalRamBytes: number;
  readonly swapTotalBytes: number | null;
  readonly swapUsedBytes: number | null;
  readonly slowWslMountWarning: string | null;
}

export interface HardwareManifest {
  readonly schemaVersion: 1;
  readonly recordedAt: string;
  readonly platform: string;
  readonly arch: string;
  readonly cpuModel: string | null;
  readonly logicalCpuCount: number;
  readonly memoryAndOs: MemoryAndOsDetails;
  readonly calibration: CpuCalibration;
  readonly software: SoftwareEnvironment;
  readonly setupParagraph: string;
}

/** Current process peak RSS in bytes (normalized across macOS bytes vs Linux KiB). */
export function currentPeakRssBytes(): number {
  const raw = process.resourceUsage().maxRSS;
  return process.platform === "darwin" ? raw : raw * 1024;
}

/** Detects WSL2, swap usage, and slow `/mnt/<drive>` 9P mounts. */
export function readMemoryAndOsDetails(targetDir?: string): MemoryAndOsDetails {
  const kernelRelease = os.release();
  let procVersion = "";
  try {
    if (existsSync("/proc/version")) {
      procVersion = readFileSync("/proc/version", "utf8");
    }
  } catch {
    // Not Linux / procfs unavailable.
  }
  const isWsl2 = /microsoft|wsl2/i.test(`${kernelRelease} ${procVersion}`);
  let swapTotalBytes: number | null = null;
  let swapUsedBytes: number | null = null;
  try {
    if (existsSync("/proc/meminfo")) {
      const meminfo = readFileSync("/proc/meminfo", "utf8");
      const totalMatch = /^SwapTotal:\s+(\d+)\s+kB$/m.exec(meminfo);
      const freeMatch = /^SwapFree:\s+(\d+)\s+kB$/m.exec(meminfo);
      if (totalMatch && freeMatch) {
        swapTotalBytes = Number(totalMatch[1]) * 1024;
        const swapFreeBytes = Number(freeMatch[1]) * 1024;
        swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);
      }
    }
  } catch {
    // Ignore when /proc/meminfo cannot be read.
  }
  const resolved = targetDir ? path.resolve(targetDir) : process.cwd();
  const slowWslMountWarning =
    isWsl2 && /^\/mnt\/[a-z](\/|$)/i.test(resolved)
      ? `WSL2 path ${resolved} lies on a Windows /mnt/* 9P mount; move the worktree and report-dir to native ext4 (~/...) before measuring`
      : null;

  return {
    isWsl2,
    kernelRelease,
    totalRamBytes: os.totalmem(),
    swapTotalBytes,
    swapUsedBytes,
    slowWslMountWarning,
  };
}

function readLinuxMaxFreqKhz(cpu: number): number | null {
  const freqPath = `/sys/devices/system/cpu/cpu${cpu}/cpufreq/cpuinfo_max_freq`;
  try {
    if (existsSync(freqPath)) {
      const parsed = Number(readFileSync(freqPath, "utf8").trim());
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
  } catch {
    // Ignore when Linux CPU frequency files are absent (e.g. inside WSL2 hypervisor).
  }
  return null;
}

function inProcessHashRate(durationMs = 12): number {
  const start = performance.now();
  let iterations = 0;
  let buf: Buffer = Buffer.from("ares-cpu-calibration-seed", "utf8");
  while (performance.now() - start < durationMs) {
    for (let i = 0; i < 200; i += 1) {
      buf = createHash("sha256").update(buf).digest();
    }
    iterations += 200;
  }
  const elapsedSec = Math.max(1e-6, (performance.now() - start) / 1_000);
  return Math.round(iterations / elapsedSec);
}

/**
 * Calibrates logical processors and classifies P-cores (`fast`) vs E-cores
 * (`slow`). On Linux/WSL2 with `taskset`, runs a short pinned probe per CPU;
 * on macOS or without `taskset`, falls back to reported speeds / in-process
 * calibration without failing.
 */
export function calibrateLogicalProcessors(
  pathValue: string | undefined = process.env.PATH,
): CpuCalibration {
  const cpus = os.cpus();
  const cpuCount = Math.max(1, cpus.length);
  const tasksetPath =
    os.platform() === "linux" ? resolveOnPath("taskset", pathValue) : null;
  const rawRates: Array<{
    readonly cpu: number;
    readonly maxFreqKhz: number | null;
    readonly opsPerSec: number;
  }> = [];

  for (let cpu = 0; cpu < cpuCount; cpu += 1) {
    const maxFreqKhz = readLinuxMaxFreqKhz(cpu);
    let opsPerSec = 0;
    if (tasksetPath !== null) {
      const probe = spawnSync(
        tasksetPath,
        [
          "-c",
          String(cpu),
          process.execPath,
          "-e",
          "const {createHash}=require('crypto');const s=performance.now();let n=0,b=Buffer.from('ares');while(performance.now()-s<15){for(let i=0;i<250;i++)b=createHash('sha256').update(b).digest();n+=250;}console.log(Math.round(n/((performance.now()-s)/1000)));",
        ],
        { encoding: "utf8", timeout: 3_000 },
      );
      const parsed = Number((probe.stdout ?? "").trim());
      if (probe.status === 0 && Number.isFinite(parsed) && parsed > 0) {
        opsPerSec = parsed;
      }
    }
    if (opsPerSec === 0) {
      const reportedSpeed = cpus[cpu]?.speed ?? 0;
      opsPerSec =
        reportedSpeed > 0 ? reportedSpeed * 1_000 : inProcessHashRate(8);
    }
    rawRates.push({ cpu, maxFreqKhz, opsPerSec });
  }

  const maxOps = Math.max(...rawRates.map((r) => r.opsPerSec), 1);
  const minOps = Math.min(...rawRates.map((r) => r.opsPerSec), maxOps);
  // Only split into fast/slow when there is genuine asymmetry (>= 15% spread).
  const hasAsymmetry = minOps < maxOps * 0.85;
  const threshold = hasAsymmetry ? maxOps * 0.85 : 0;

  const cores: CalibratedCore[] = rawRates.map((r) => ({
    ...r,
    tier: r.opsPerSec >= threshold ? "fast" : "slow",
  }));
  const fastCores = cores.filter((c) => c.tier === "fast").map((c) => c.cpu);
  const slowCores = cores.filter((c) => c.tier === "slow").map((c) => c.cpu);
  const selectedCores =
    fastCores.length >= 8 && slowCores.length >= 8
      ? [...fastCores.slice(0, 8), ...slowCores.slice(0, 8)]
      : cores.map((c) => c.cpu);

  return {
    pinningSupported: tasksetPath !== null,
    tasksetPath,
    fastCores,
    slowCores,
    selectedCores,
    cores,
  };
}

/** Wraps a Node `Launch` with `taskset -c <cpuList>` when Linux pinning is supported. */
export function pinnedLaunch(
  base: Launch,
  cpus: readonly number[],
  calibration: Pick<CpuCalibration, "pinningSupported" | "tasksetPath">,
): Launch {
  if (
    !calibration.pinningSupported ||
    calibration.tasksetPath === null ||
    cpus.length === 0
  ) {
    return base;
  }
  return {
    command: calibration.tasksetPath,
    prefix: ["-c", cpus.join(","), base.command, ...base.prefix],
  };
}

/**
 * Selects up to `requestedCores` calibrated logical processors (fastest cores
 * first on hybrid architectures); returns `calibration.selectedCores` when
 * `requestedCores` is omitted.
 */
export function selectCalibratedCores(
  calibration: CpuCalibration,
  requestedCores?: number,
): readonly number[] {
  if (requestedCores === undefined) {
    return calibration.selectedCores;
  }
  const ordered = [
    ...calibration.fastCores,
    ...calibration.slowCores,
    ...calibration.cores.map((c) => c.cpu),
  ];
  const unique = [...new Set(ordered)];
  const count = Math.max(1, Math.min(unique.length, requestedCores));
  return unique.slice(0, count);
}

/** Splits `selectedCores` into `workerCount` disjoint non-empty CPU lists. */
export function splitCoresAcrossWorkers(
  selectedCores: readonly number[],
  workerCount: number,
): readonly (readonly number[])[] {
  const count = Math.max(1, workerCount);
  if (count === 1 || selectedCores.length <= 1) {
    return [selectedCores];
  }
  const buckets: number[][] = Array.from({ length: count }, () => []);
  selectedCores.forEach((cpu, idx) => {
    buckets[idx % count].push(cpu);
  });
  return buckets.map((b, idx) =>
    b.length > 0
      ? b
      : [selectedCores[idx % selectedCores.length] ?? selectedCores[0] ?? 0],
  );
}

export interface WorkerRamCap {
  readonly workers: number;
  readonly reason: string | null;
}

/**
 * Caps parallel workers based on measured container footprints and host RAM:
 * - `memberExecutionMode === "multiprocess"` runs sequentially (`workers = 1`).
 * - `fabric-fabric` blocks start 2 `FabricTestLedgerV1` containers per worker
 *   (~1.0 GiB container RSS + ~0.5 GiB transient compiler + Node heap -> 5 GiB/worker).
 * - `evm-fabric` / `fabric-evm` blocks start 1 `FabricTestLedgerV1` + 1 Anvil
 *   container per worker (4.5 GiB/worker -> max 3 workers on 15.8 GB WSL 2,
 *   4 workers on 20 GB WSL 2).
 * - `evm-evm` blocks start 1 lightweight Anvil container (~14 MiB RSS -> 2 GiB/worker).
 */
export function maxWorkersForSelection(
  requestedWorkers: number,
  cells: readonly CampaignCellVariables[],
  totalRamBytes = os.totalmem(),
): WorkerRamCap {
  const requested = Math.max(1, requestedWorkers);
  if (requested === 1 || cells.length === 0) {
    return { workers: 1, reason: null };
  }
  if (cells.some((c) => c.memberExecutionMode === "multiprocess")) {
    return {
      workers: 1,
      reason:
        "multiprocess committee blocks spawn per-member OS processes and must run with --workers 1",
    };
  }
  const hasFabricFabric = cells.some((c) => c.ledger === "fabric-fabric");
  const hasSingleFabric = cells.some(
    (c) => c.ledger === "evm-fabric" || c.ledger === "fabric-evm",
  );
  const gib = 1024 ** 3;
  const totalGiB = totalRamBytes / gib;
  const perWorkerGiB = hasFabricFabric ? 5.0 : hasSingleFabric ? 4.5 : 2.0;
  const hardMax = hasFabricFabric || hasSingleFabric ? MAX_CAMPAIGN_WORKERS : 8;
  const ramMax = Math.max(
    1,
    Math.min(hardMax, Math.floor(totalGiB / perWorkerGiB)),
  );
  if (requested <= ramMax) {
    return { workers: requested, reason: null };
  }
  return {
    workers: ramMax,
    reason: `capped --workers from ${requested} to ${ramMax} for ${totalGiB.toFixed(1)} GiB host RAM (${perWorkerGiB.toFixed(1)} GiB/worker budget)`,
  };
}

/** Balanced disjoint partition of cells across `workerCount` workers (`>= 1`). */
export function partitionCellsAcrossWorkers(
  cells: readonly CampaignCellVariables[],
  workerCount: number,
): readonly (readonly CampaignCellVariables[])[] {
  const count = Math.max(1, workerCount);
  if (count === 1) {
    return [cells];
  }
  const sorted = [...cells].sort((a, b) => cellWorkUnits(b) - cellWorkUnits(a));
  const buckets: CampaignCellVariables[][] = Array.from(
    { length: count },
    () => [],
  );
  const loads = new Array<number>(count).fill(0);
  for (const cell of sorted) {
    let lightest = 0;
    for (let i = 1; i < count; i += 1) {
      if (loads[i] < loads[lightest]) {
        lightest = i;
      }
    }
    buckets[lightest].push(cell);
    loads[lightest] += Math.max(1, cellWorkUnits(cell));
  }
  return buckets.filter((b) => b.length > 0);
}

/**
 * Merges disjoint worker report directories (`D/workers/worker-*`) atomically
 * back into `targetReportDir`, deduplicating `registry.jsonl` by cell name.
 */
export function mergeWorkerReportDirs(
  workerDirs: readonly string[],
  targetReportDir: string,
): { readonly mergedCells: number } {
  mkdirSync(targetReportDir, { recursive: true });
  let mergedCells = 0;
  const registryByCell = new Map<string, string>();
  const targetRegistry = path.join(targetReportDir, "registry.jsonl");
  if (existsSync(targetRegistry)) {
    for (const line of readFileSync(targetRegistry, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed = JSON.parse(line) as { readonly cell?: string };
        if (parsed.cell) registryByCell.set(parsed.cell, line);
      } catch {
        // Ignore malformed lines.
      }
    }
  }
  const mergedExperimentNums = new Set<number>();
  for (const dir of workerDirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const expStateMatch = /^experiment-(\d+)-state\.json$/.exec(entry);
      if (expStateMatch) {
        mergedExperimentNums.add(Number(expStateMatch[1]));
        continue;
      }
      if (
        entry === "registry.jsonl" ||
        entry === "campaign.log" ||
        entry === "campaign-state.json" ||
        entry.startsWith("experiment-") ||
        entry === "workers" ||
        entry === "superseded"
      ) {
        continue;
      }
      const src = path.join(dir, entry);
      const dst = path.join(targetReportDir, entry);
      copyFileSync(src, dst);
      if (
        entry.endsWith(".json") &&
        !entry.endsWith(".manifest.json") &&
        entry !== HARDWARE_FILE &&
        entry !== "setup.json"
      ) {
        mergedCells += 1;
      }
    }
    const workerReg = path.join(dir, "registry.jsonl");
    if (existsSync(workerReg)) {
      for (const line of readFileSync(workerReg, "utf8").split("\n")) {
        if (line.trim() === "") continue;
        try {
          const parsed = JSON.parse(line) as { readonly cell?: string };
          if (parsed.cell) registryByCell.set(parsed.cell, line);
        } catch {
          // Ignore malformed lines.
        }
      }
    }
  }
  interface RawState {
    readonly schemaVersion: number;
    readonly experiment: number;
    readonly cells: ReadonlyArray<{ readonly cell: string }>;
    readonly sweeps: ReadonlyArray<{ readonly finishedAt: string | null }>;
    readonly superseded?: readonly unknown[];
  }
  const loadRawState = (file: string, expNum: number): RawState =>
    existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as RawState)
      : {
          schemaVersion: 2,
          experiment: expNum,
          cells: [],
          sweeps: [],
          superseded: [],
        };
  for (const expNum of mergedExperimentNums) {
    const targetStateFile = path.join(
      targetReportDir,
      `experiment-${expNum}-state.json`,
    );
    const existing = loadRawState(targetStateFile, expNum);
    const cellsByName = new Map<string, { readonly cell: string }>(
      existing.cells.map((c) => [c.cell, c]),
    );
    const sweeps = [...existing.sweeps];
    const superseded = [...(existing.superseded ?? [])];
    for (const dir of workerDirs) {
      const workerStateFile = path.join(dir, `experiment-${expNum}-state.json`);
      if (!existsSync(workerStateFile)) continue;
      const workerState = loadRawState(workerStateFile, expNum);
      for (const record of workerState.cells) {
        cellsByName.set(record.cell, record);
      }
      sweeps.push(...workerState.sweeps.filter((s) => s.finishedAt !== null));
      superseded.push(...(workerState.superseded ?? []));
    }
    const mergedState: RawState = {
      schemaVersion: 2,
      experiment: expNum,
      cells: [...cellsByName.values()],
      sweeps,
      superseded,
    };
    const partial = `${targetStateFile}.partial`;
    writeFileSync(partial, `${JSON.stringify(mergedState, null, 2)}\n`, "utf8");
    renameSync(partial, targetStateFile);
  }
  if (registryByCell.size > 0) {
    const tmp = `${targetRegistry}.tmp`;
    writeFileSync(tmp, `${[...registryByCell.values()].join("\n")}\n`, "utf8");
    renameSync(tmp, targetRegistry);
  }
  return { mergedCells };
}

/** Prose paragraph summarizing the measured hardware/software setup for the paper. */
export function renderHardwareParagraph(
  cpuModel: string | null,
  logicalCpuCount: number,
  memoryAndOs: MemoryAndOsDetails,
  calibration: CpuCalibration,
  software: SoftwareEnvironment,
): string {
  const giB = (memoryAndOs.totalRamBytes / 1024 ** 3).toFixed(1);
  const envLabel = memoryAndOs.isWsl2
    ? `Linux ${memoryAndOs.kernelRelease} (WSL 2)`
    : `${os.platform()} ${memoryAndOs.kernelRelease}`;
  const coreDetail =
    calibration.slowCores.length > 0
      ? `${logicalCpuCount} logical processors (${calibration.fastCores.length} fast + ${calibration.slowCores.length} efficiency; pinned to ${calibration.selectedCores.length} processors${calibration.pinningSupported ? " via taskset" : ""})`
      : `${logicalCpuCount} logical processors`;
  return (
    `All experiments ran on a ${cpuModel ?? "local workstation"} with ${coreDetail} ` +
    `and ${giB} GiB RAM under ${envLabel}, using Node.js ${software.node}, ` +
    `Foundry (${software.forge ?? "forge"}), and solc ${software.solc ?? "0.8.24"}.`
  );
}

/** Writes `hardware.json` and `hardware-setup.md` into `reportDir`. */
export function writeHardwareManifest(
  reportDir: string,
  software: SoftwareEnvironment,
  pathValue?: string,
): HardwareManifest {
  mkdirSync(reportDir, { recursive: true });
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model ?? null;
  const logicalCpuCount = cpus.length;
  const memoryAndOs = readMemoryAndOsDetails(reportDir);
  const calibration = calibrateLogicalProcessors(pathValue);
  const setupParagraph = renderHardwareParagraph(
    cpuModel,
    logicalCpuCount,
    memoryAndOs,
    calibration,
    software,
  );
  const manifest: HardwareManifest = {
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    platform: os.platform(),
    arch: os.arch(),
    cpuModel,
    logicalCpuCount,
    memoryAndOs,
    calibration,
    software,
    setupParagraph,
  };
  writeFileSync(
    path.join(reportDir, HARDWARE_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(reportDir, HARDWARE_SETUP_MD),
    `# Evaluation Hardware Setup\n\n${setupParagraph}\n`,
    "utf8",
  );
  return manifest;
}
