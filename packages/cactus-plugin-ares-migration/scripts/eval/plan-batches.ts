/*
 * Off-chain batch-size planner (A4, item 10):
 * Reads a state JSON file (a `{ "key": "value" }` object or an array of
 * `{ key, value }` entries) — or generates a synthetic state of `--entries N`
 * and `--value-bytes B` — derives the migration plan for `packed`, `digest`,
 * and `packed-digest`, and prints for `batchSize` in `{1, 2, 4, 8, 16, 32,
 * 64, 128, 256, 512, 1024}` the number of transactions, peak calldata bytes,
 * estimated gas per transaction, and the largest `batchSize` that fits under
 * both the block gas limit and the EIP-7825 per-transaction gas cap
 * (16,777,216 gas).
 *
 *   node -r ts-node/register/transpile-only scripts/eval/plan-batches.ts [--entries 1000] [--state path.json] [--block-gas-limit 30000000]
 */

import { readFileSync } from "node:fs";

import { keccak256Hashing } from "../../src/main/typescript/cryptography/hashing";
import type { EscrowGranularity } from "../../src/main/typescript/migration/escrow-rules";
import {
  buildPlanWithDigest,
  estimateBatchCalldataBytes,
  estimateBatchGas,
  stagingUnitsOf,
} from "../../src/main/typescript/migration/plan";
import {
  EIP_7825_TX_GAS_CAP,
  DEFAULT_EVM_MAX_TX_BYTES,
} from "../../src/main/typescript/ledgers/evm/json-rpc-target-ledger";
import {
  AresConfig,
  endorsementQuorumOf,
} from "../../src/main/typescript/protocol/ares-cfg";
import type { ConsolidatedView } from "../../src/main/typescript/views/merge";
import { merkleRootOf } from "../../src/main/typescript/cryptography/merkle";

export const PLANNER_BATCH_SIZES = [
  1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024,
] as const;

export interface BatchPlanRow {
  readonly granularity: EscrowGranularity;
  readonly batchSize: number;
  readonly transactions: number;
  readonly maxCalldataBytes: number;
  readonly maxEstimatedGas: number;
  readonly fitsBlockGasLimit: boolean;
  readonly fitsEip7825: boolean;
  readonly fitsTxBytes: boolean;
  readonly fitsAll: boolean;
}

export interface BatchPlannerReport {
  readonly entries: number;
  readonly blockGasLimit: number;
  readonly eip7825GasCap: number;
  readonly maxTxBytes: number;
  readonly maxFittingBatchSize: Readonly<Record<EscrowGranularity, number>>;
  readonly rows: readonly BatchPlanRow[];
}

function parseStateEntries(
  statePath: string | undefined,
  syntheticEntries: number,
  valueBytes: number,
): ReadonlyMap<string, string> {
  if (statePath !== undefined) {
    const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    const map = new Map<string, string>();
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (
          item !== null &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).key === "string" &&
          typeof (item as Record<string, unknown>).value === "string"
        ) {
          map.set(
            (item as { key: string }).key,
            (item as { value: string }).value,
          );
        }
      }
    } else if (parsed !== null && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        map.set(k, typeof v === "string" ? v : JSON.stringify(v));
      }
    }
    if (map.size === 0) {
      throw new Error(`plan-batches: no entries found in ${statePath}`);
    }
    return map;
  }
  const map = new Map<string, string>();
  const padLen = Math.max(1, valueBytes);
  for (let i = 0; i < syntheticEntries; i += 1) {
    const key = `kv:0x${(i + 1).toString(16).padStart(40, "0")}`;
    const value = String(1_000_000 + i).padStart(padLen, "0");
    map.set(key, value);
  }
  return map;
}

export function computeBatchPlanReport(options: {
  readonly stateEntries: ReadonlyMap<string, string>;
  readonly blockGasLimit?: number;
  readonly eip7825GasCap?: number;
  readonly maxTxBytes?: number;
}): BatchPlannerReport {
  const blockGasLimit = options.blockGasLimit ?? 30_000_000;
  const eip7825GasCap = options.eip7825GasCap ?? EIP_7825_TX_GAS_CAP;
  const maxTxBytes = options.maxTxBytes ?? DEFAULT_EVM_MAX_TX_BYTES;

  const sortedKeys = [...options.stateEntries.keys()].sort();
  const entries = sortedKeys.map((key) => ({
    key,
    value: options.stateEntries.get(key) ?? "",
    domain: "migrated" as const,
  }));
  const view: ConsolidatedView = {
    cutoffHeight: 1,
    entries,
    decisions: [],
    digest: merkleRootOf(
      entries.map((entry) => `${entry.key}:${entry.domain}:${entry.value}`),
    ),
  };

  const baseCfg: AresConfig = {
    migrationId: "batch-planner",
    sourceLedgerId: "source",
    targetLedgerId: "target",
    committee: ["M1", "M2", "M3", "M4"],
    endorsementQuorumSize: endorsementQuorumOf(4),
    cutoffHeight: 1,
    confirmationBufferDepth: 0,
    scope: sortedKeys,
    applications: [
      {
        id: "app",
        keys: sortedKeys,
        domain: "migrated",
      },
    ],
    identityMap: {},
    escrowCodeDigest: `0x${"11".repeat(32)}`,
  };

  const granularities: readonly EscrowGranularity[] = [
    "packed",
    "digest",
    "packed-digest",
  ];
  const rows: BatchPlanRow[] = [];
  const maxFitting: Record<EscrowGranularity, number> = {
    packed: 0,
    digest: 0,
    "packed-digest": 0,
  };

  // Pre-build plan once per granularity (independent of batchSize).
  for (const granularity of granularities) {
    const cfgForPlan: AresConfig = {
      ...baseCfg,
      migrationGranularity: granularity,
    };
    const plan = buildPlanWithDigest(view, cfgForPlan);
    void keccak256Hashing;
    for (const batchSize of PLANNER_BATCH_SIZES) {
      const units = stagingUnitsOf(plan, {
        migrationGranularity: granularity,
        batchSize,
      });
      let maxCalldataBytes = 0;
      let maxEstimatedGas = 0;
      for (const unit of units) {
        if (unit.kind === "block") {
          maxCalldataBytes = Math.max(
            maxCalldataBytes,
            estimateBatchCalldataBytes(unit.batch),
          );
          maxEstimatedGas = Math.max(
            maxEstimatedGas,
            estimateBatchGas(unit.batch, granularity),
          );
        }
      }
      const fitsBlockGasLimit = maxEstimatedGas <= blockGasLimit;
      const fitsEip7825 = maxEstimatedGas <= eip7825GasCap;
      const fitsTxBytes = maxCalldataBytes <= maxTxBytes;
      const fitsAll = fitsBlockGasLimit && fitsEip7825 && fitsTxBytes;
      if (fitsAll) {
        maxFitting[granularity] = batchSize;
      }
      rows.push({
        granularity,
        batchSize,
        transactions: units.length,
        maxCalldataBytes,
        maxEstimatedGas,
        fitsBlockGasLimit,
        fitsEip7825,
        fitsTxBytes,
        fitsAll,
      });
    }
  }

  return {
    entries: sortedKeys.length,
    blockGasLimit,
    eip7825GasCap,
    maxTxBytes,
    maxFittingBatchSize: maxFitting,
    rows,
  };
}

export function formatBatchPlanReport(report: BatchPlannerReport): string {
  const lines: string[] = [
    `# Ares Batch-Size Plan (${report.entries.toLocaleString("en-US")} entries)`,
    `Target caps: blockGasLimit=${report.blockGasLimit.toLocaleString("en-US")}, EIP-7825=${report.eip7825GasCap.toLocaleString("en-US")}, maxTxBytes=${report.maxTxBytes.toLocaleString("en-US")}`,
    "",
    "| Granularity | batchSize | Txs | Peak Calldata (B) | Peak Est. Gas | <= Block Limit | <= EIP-7825 | Fits |",
    "| --- | ---: | ---: | ---: | ---: | :---: | :---: | :---: |",
  ];
  for (const row of report.rows) {
    lines.push(
      `| ${row.granularity} | ${row.batchSize} | ${row.transactions} | ${row.maxCalldataBytes.toLocaleString("en-US")} | ${row.maxEstimatedGas.toLocaleString("en-US")} | ${row.fitsBlockGasLimit ? "yes" : "no"} | ${row.fitsEip7825 ? "yes" : "no"} | ${row.fitsAll ? "YES" : "NO"} |`,
    );
  }
  lines.push("");
  lines.push(
    "Largest fitting `batchSize` (under both blockGasLimit and EIP-7825):",
  );
  for (const [level, maxB] of Object.entries(report.maxFittingBatchSize)) {
    lines.push(
      `- ${level}: ${maxB > 0 ? String(maxB) : "none (single entry exceeds target limits)"}`,
    );
  }
  return lines.join("\n");
}

function parseCliArgs(argv: readonly string[]): {
  statePath?: string;
  entries: number;
  valueBytes: number;
  blockGasLimit: number;
  json: boolean;
} {
  let statePath: string | undefined;
  let entries = 1_000;
  let valueBytes = 32;
  let blockGasLimit = 30_000_000;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--state" && argv[i + 1] !== undefined) {
      statePath = argv[++i];
    } else if (arg === "--entries" && argv[i + 1] !== undefined) {
      entries = Number(argv[++i]);
    } else if (arg === "--value-bytes" && argv[i + 1] !== undefined) {
      valueBytes = Number(argv[++i]);
    } else if (arg === "--block-gas-limit" && argv[i + 1] !== undefined) {
      blockGasLimit = Number(argv[++i]);
    } else if (arg === "--json") {
      json = true;
    }
  }
  return { statePath, entries, valueBytes, blockGasLimit, json };
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  const stateEntries = parseStateEntries(
    cli.statePath,
    cli.entries,
    cli.valueBytes,
  );
  const report = computeBatchPlanReport({
    stateEntries,
    blockGasLimit: cli.blockGasLimit,
  });
  process.stdout.write(
    `${cli.json ? JSON.stringify(report, null, 2) : formatBatchPlanReport(report)}\n`,
  );
}
