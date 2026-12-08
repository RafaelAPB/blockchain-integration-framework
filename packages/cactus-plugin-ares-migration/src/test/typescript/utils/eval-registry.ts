/*
 * The registry of the cells that finished: one file, registry.jsonl, in the
 * directory of the reports, which grows by one JSON line per cell as its
 * report is written and never loses one. A report is one file among many;
 * the registry is the list of them, in the order they finished, with what
 * tells a cell from another without opening it: its variables, the names of
 * its files, how many runs its statistics rest on, the median of its main
 * figures and the commit it ran on.
 *
 * The registry is appended to, never rewritten: two processes that finish
 * cells into one directory each add their line, and a line that was written
 * stays as it was.
 */

import { appendFileSync, mkdirSync, readFileSync } from "fs";
import path from "path";

import { MigrationGranularity } from "../../../main/typescript/ares-cfg";
import {
  EvalAsset,
  EvalDirection,
} from "../../../main/typescript/ledgers/eval-scenario";
import { readSoftware } from "./eval-environment";
import {
  evalCellName,
  evalManifestFileName,
  variablesAsRun,
} from "./eval-manifest";
// The ledger is read through the reporter and never through
// `./experiments`, for the reason the manifest gives.
import {
  evalLedgerOf,
  EvalCellResult,
  EvalEnvVariables,
  EvalLedger,
} from "./eval-reporter";

/** The name of the registry, in the directory of the reports. */
export const REGISTRY_FILE_NAME = "registry.jsonl";

/** The version of the shape of a line of the registry. */
export const REGISTRY_SCHEMA_VERSION = 1;

/** One line of the registry: one cell that finished. */
export interface RegistryEntry {
  readonly schemaVersion: typeof REGISTRY_SCHEMA_VERSION;
  /** When the cell finished, in ISO 8601 form. */
  readonly time: string;
  /** The name of the cell: the stem of the name of its report. */
  readonly cell: string;
  readonly direction: EvalDirection;
  readonly asset: EvalAsset;
  /** The ledger the cell ran on: the pair of simulated facades, or the local node; the simulated pair when the variables name none. */
  readonly ledger: EvalLedger;
  /** The level of migration granularity of the cell: `packed` when the cell names none. */
  readonly level: MigrationGranularity;
  /** The variables of the cell as it ran: those of its report, with the runs and the warm-ups it was given. */
  readonly variables: EvalEnvVariables;
  /** The names of the files of the cell, in the directory of the reports. */
  readonly report: string;
  readonly operationLog: string | null;
  /** The name of the manifest of the cell; null when none was written. */
  readonly manifest: string | null;
  /** The runs the statistics of the cell rest on. */
  readonly measuredRuns: number;
  /** The median of the main figures of the cell over its measured runs, in milliseconds and in entries per second. */
  readonly median: EvalCellResult["median"];
  /** The commit of HEAD when the cell finished; null outside a repository. */
  readonly commit: string | null;
}

/** What registryEntryOf is told of the moment and the tree the cell finished in. */
export interface RegistryEntryOptions {
  /** When the cell finished; now, when omitted. */
  readonly time?: string;
  /** The commit of HEAD when the report was written; unknown (null) when omitted. */
  readonly commit?: string | null;
  /** Whether the manifest of the cell was written; written, when omitted. */
  readonly manifest?: boolean;
}

/**
 * The line of the registry for a cell that finished. The asset and the
 * level are repeated beside the variables: they are what a campaign is
 * sorted and grouped by, and a reader should not have to know which field
 * of the variables holds them, nor that an absent level means packed.
 */
export function registryEntryOf(
  cell: EvalCellResult,
  options: RegistryEntryOptions = {},
): RegistryEntry {
  const variables = variablesAsRun(cell);
  return {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    time: options.time ?? new Date().toISOString(),
    cell: evalCellName(variables),
    direction: variables.direction,
    asset: variables.asset ?? "oracle",
    ledger: evalLedgerOf(variables),
    level: variables.migrationGranularity ?? "packed",
    variables,
    report: path.basename(cell.reportPath ?? ""),
    operationLog:
      cell.operationLog === null ? null : path.basename(cell.operationLog),
    manifest:
      options.manifest === false ? null : evalManifestFileName(variables),
    measuredRuns: cell.measuredRuns,
    median: cell.median,
    commit: options.commit ?? null,
  };
}

/** The file of the registry in a directory of reports. */
export function registryFileName(reportDir: string): string {
  return path.join(reportDir, REGISTRY_FILE_NAME);
}

/** The lines of the registry of a directory of reports, in the order they were written; none when the directory holds no registry. */
export function readRegistry(reportDir: string): readonly RegistryEntry[] {
  let text: string;
  try {
    text = readFileSync(registryFileName(reportDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as RegistryEntry);
}

/**
 * Appends the line of a cell that finished to the registry of the
 * directory of its report, and returns it; null, and nothing appended, for
 * a cell that wrote no report. The commit of HEAD is read again unless the
 * caller hands over the one the manifest recorded, so that a registry
 * written with its manifests says of each cell the commit its manifest
 * says.
 */
export function appendRegistry(
  cell: EvalCellResult,
  options: RegistryEntryOptions = {},
): RegistryEntry | null {
  if (cell.reportPath === null) {
    return null;
  }
  const entry = registryEntryOf(cell, {
    ...options,
    commit:
      options.commit === undefined ? readSoftware().commit : options.commit,
  });
  const reportDir = path.dirname(cell.reportPath);
  // The report was written, so the directory is there; it is made all the
  // same, so that a line of the registry is never lost to a directory that
  // is not.
  mkdirSync(reportDir, { recursive: true });
  appendFileSync(registryFileName(reportDir), `${JSON.stringify(entry)}\n`);
  return entry;
}
