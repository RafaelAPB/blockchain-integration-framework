/*
 * The experiments of the evaluation campaign as data. Each grid is one
 * exported constant, a list of what its cells vary, in the order the runner
 * takes them, cheapest first. Nothing outside this file names a cell of a
 * grid: the runner (eval-runner.ts) takes the cells of an experiment as it
 * finds them and the band of a cell as an explicit attribute of it, so that
 * a grid can be changed, or another added, without touching anything else.
 * How many runs a cell gets, and what committee it assembles when its grid
 * says nothing, are the constants of the campaign below.
 *
 * A cell of the campaign is a cell of the reporter (eval-reporter.ts) on
 * one of the two ledgers of the evaluation, named by its variable
 * `ledger`: the pair of simulated facades, or the local EVM node, where
 * the contracts of the source and the escrow of the target are deployed
 * and where the gas of a run is the gas of its receipts. There is no third
 * ledger: a cell of the campaign is on one of these two.
 *
 * A cell of the exit experiment runs with a fault. The catalogue
 * (eval-faults.ts) builds a fault from its id, the number of members at
 * fault and a bounded wait, and the reporter merges what it builds into
 * the options of every run of the cell. A grid names a fault by its id in
 * the catalogue, as a string, and the cell carries it in its variables for
 * the reporter to read: the grids hold no construction.
 */

import { EvalAsset, EvalDirection } from "../scenarios/eval-scenario";
import { DEFAULT_TOKEN_HOLDERS } from "../../../../main/typescript/ledgers/token-scenario";
import { WITHHELD_C_STAR } from "./eval-faults";
import {
  defaultScenarioFactory,
  evalLedgerOf,
  EvalCellFault,
  EvalEnvVariables,
  EvalLedger,
  EvalScenarioFactory,
} from "./eval-reporter";

/** The ledgers in the order the runner takes them: the simulated pair, which is the faster, first. */
export const EVAL_LEDGERS: readonly EvalLedger[] = ["simulated", "node"];

/** How many runs a cell of the campaign gets, and under what seed and committee. */
export const CAMPAIGN = {
  /** Warm-up runs before the measured ones, executed and discarded: a tenth of the measured runs. */
  warmups: 1,
  /** Measured runs of every cell: the one run count of the grids. */
  runs: 10,
  /** Target confidence level for intervals (0.95 = 95%). */
  confidence: 0.95,
  /** The seed of the order in which the runs execute. */
  seed: 1,
  /** The committee of a cell whose grid says none: four members, the smallest that tolerates one faulty member under 3f + 1. */
  committeeSize: 4,
  /** The quorum of that committee: 2f + 1. */
  quorumSize: 3,
} as const;

/** The levels of migration granularity a grid can name, from the one that stores the most to the one that stores the least. */
export const EXPERIMENT_LEVELS = ["packed", "digest", "packed-digest"] as const;

/** A level of migration granularity as the grids name it. */
export type ExperimentLevel = (typeof EXPERIMENT_LEVELS)[number];

/**
 * The fault a cell of the exit experiment runs with: the fault of a cell
 * as the reporter names it, by its id in the catalogue, on the last
 * members of the committee, under a bounded wait in seconds where the wait
 * takes a hand in the fault (a call that never answers, a transaction the
 * writer delays). It is the type of the reporter and no other: a cell of a
 * grid is a cell the reporter runs, with no translation between the two.
 */
export type FaultOfACell = EvalCellFault;

/**
 * A cell of the campaign: the variables of a cell of the reporter, the
 * ledger it runs on, the band it belongs to, and the fault it runs with
 * when it is a cell of the exit experiment.
 */
export interface CampaignCellVariables extends EvalEnvVariables {
  readonly ledger: EvalLedger;
  /**
   * The band of the cell: what the runner schedules a cell by. The cells
   * of a band are of a similar size, so a run of one of them tells what a
   * run of the others costs, and their runs are interleaved, so that a
   * drift of the machine does not align with a cell.
   */
  readonly band: string;
  /** The fault of a cell of the exit experiment; absent from a cell that runs without one. */
  readonly fault?: FaultOfACell;
}

/**
 * The ledger of a cell: the one its variables name, and the simulated pair
 * when they name none, as the cells of the suites do. It is the reporter's
 * reading of it, so that the report, the manifest, the registry and the
 * tables name one ledger for one cell.
 */
export function ledgerOf(variables: EvalEnvVariables): EvalLedger {
  return evalLedgerOf(variables);
}

/** The entries of the scope of a source: the balances of the holders of each contract of the token, the records and one nonce per contract of the oracle. */
function entriesOf(
  asset: EvalAsset,
  keys: number,
  contracts: number,
  holdersPerContract: number,
): number {
  return asset === "token" ? holdersPerContract * contracts : keys + contracts;
}

/**
 * The entries of the scope of a cell: what its plan holds and what the
 * target receives, one transaction each at packed. The token's are the
 * balances of the holders of each of its contracts; the oracle's are its
 * records and one nonce per contract.
 */
export function scopeEntriesOf(variables: EvalEnvVariables): number {
  return entriesOf(
    variables.asset ?? "oracle",
    variables.keys,
    variables.contracts,
    variables.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS,
  );
}

/** The band of the cells of a number of entries: the bands are named by the size of their cells. */
export function bandOfEntries(entries: number): string {
  return `${entries.toLocaleString("en-US")} entries`;
}

/**
 * The quorum of each committee of the design, by the size of the
 * committee. Each size in the grid uses the protocol quorum.
 */
const QUORUMS_OF_THE_DESIGN: Readonly<Record<number, number>> = {
  1: 1,
  3: 3,
  4: 3,
  7: 5,
  10: 7,
  13: 9,
  16: 11,
  19: 13,
  31: 21,
};

/**
 * The quorum for a committee size sampled by the experiment design.
 */
export function quorumOfCommittee(committeeSize: number): number {
  const quorum = QUORUMS_OF_THE_DESIGN[committeeSize];
  if (quorum === undefined) {
    throw new Error(
      `quorumOfCommittee: the design has a setting for committees of ${Object.keys(
        QUORUMS_OF_THE_DESIGN,
      ).join(
        ", ",
      )} members, not ${String(committeeSize)}; state the quorum of the cell in its grid`,
    );
  }
  return quorum;
}

/**
 * What a grid states of a cell: the variables its experiment varies.
 * What it leaves out is that of the campaign: the token asset from Besu to
 * Fabric, a committee of four with a quorum of three, packed, and both
 * ledgers.
 */
export interface GridCell {
  readonly direction?: EvalDirection;
  /** ASSET: the token when left out. */
  readonly asset?: EvalAsset;
  /** KEYS: the records of the oracle; 0, as the token counts none, when left out. */
  readonly keys?: number;
  /** CONTRACTS: instances on the source. */
  readonly contracts: number;
  /** HOLDERS: holders per contract of the token; ten when left out. The oracle has none. */
  readonly holdersPerContract?: number;
  /** N: the committee of the campaign when left out. */
  readonly committeeSize?: number;
  /** QUORUM: the quorum of the committee by the settings of the design (quorumOfCommittee) when left out. */
  readonly quorumSize?: number;
  /** GRANULARITY: packed when left out, and left out of the variables with it, as the environment leaves it out. */
  readonly level?: ExperimentLevel;
  /** LEDGER: both ledgers when left out. Every line of a grid runs on the simulated pair before any runs on the node. */
  readonly ledgers?: readonly EvalLedger[];
  /** The fault the cell runs with; none when left out. */
  readonly fault?: FaultOfACell;
  /** The band of the cell; that of its number of entries when left out. */
  readonly band?: string;
  /** Maximum leaves per staging batch (`batchSize`). */
  readonly batchSize?: number;
  /** Number of parallel staging callers (`>= 1`). */
  readonly stagingCallers?: number;
  /** When true, callers submit all batches without coordination (B7 duplicate-caller check). */
  readonly duplicateStagingCallers?: boolean;
  /** Optional extra view check mode (`"equal"` or `"none"`). */
  readonly viewCheck?: "equal" | "none";
  /** Member execution mode (`"in-process"` default or `"multiprocess"`). */
  readonly memberExecutionMode?: "in-process" | "multiprocess";
  /** One-way IPC message delay (ms) in `"multiprocess"` mode. */
  readonly messageDelayMs?: number;
}

/** The cells a grid states: every line on the simulated pair first, then every line on the node, each line on the ledgers it names alone. */
export function cellsOfGrid(
  grid: readonly GridCell[],
): CampaignCellVariables[] {
  return EVAL_LEDGERS.flatMap((ledger) =>
    grid.flatMap((entry): CampaignCellVariables[] => {
      if (!(entry.ledgers ?? EVAL_LEDGERS).includes(ledger)) {
        return [];
      }
      const asset = entry.asset ?? "token";
      const committeeSize = entry.committeeSize ?? CAMPAIGN.committeeSize;
      const holders = entry.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS;
      const entries = entriesOf(
        asset,
        entry.keys ?? 0,
        entry.contracts,
        holders,
      );
      return [
        {
          direction: entry.direction ?? "besu-to-fabric",
          asset,
          keys: entry.keys ?? 0,
          contracts: entry.contracts,
          // The oracle ignores the holders: they are left out of its variables.
          ...(asset === "token" ? { holdersPerContract: holders } : {}),
          committeeSize,
          quorumSize: entry.quorumSize ?? quorumOfCommittee(committeeSize),
          runs: CAMPAIGN.runs,
          warmups: CAMPAIGN.warmups,
          seed: CAMPAIGN.seed,
          conflicts: 0,
          abortAt: undefined,
          ...(entry.level === undefined || entry.level === "packed"
            ? {}
            : { migrationGranularity: entry.level }),
          ...(entry.fault === undefined ? {} : { fault: entry.fault }),
          ...(entry.batchSize === undefined
            ? {}
            : { batchSize: entry.batchSize }),
          ...(entry.stagingCallers === undefined
            ? {}
            : { stagingCallers: entry.stagingCallers }),
          ...(entry.duplicateStagingCallers === undefined
            ? {}
            : { duplicateStagingCallers: entry.duplicateStagingCallers }),
          ...(entry.viewCheck === undefined
            ? {}
            : { viewCheck: entry.viewCheck }),
          ...(entry.memberExecutionMode === undefined
            ? {}
            : { memberExecutionMode: entry.memberExecutionMode }),
          ...(entry.messageDelayMs === undefined
            ? {}
            : { messageDelayMs: entry.messageDelayMs }),
          ledger,
          band: entry.band ?? bandOfEntries(entries),
        },
      ];
    }),
  );
}

/** An experiment of the campaign: its number, its name, its grid as data, and the cells of its grid. */
export interface ExperimentDefinition {
  readonly number: number;
  readonly title: string;
  readonly grid: readonly GridCell[];
  readonly cells: readonly CampaignCellVariables[];
}

/** The reference cell of the design: 1,000 entries as 10 contracts of 100 holders, the shape every sweep but the first stands on. */
export const REFERENCE_SHAPE = {
  contracts: 10,
  holdersPerContract: 100,
  entries: 1_000,
} as const;

/**
 * The 11 shapes of Experiment 1 (Part B, item 1): 7 shapes up to 1,000
 * entries, plus 2 shapes each at 3,000 and 10,000 entries.
 */
export const SHAPES_OF_THE_STATE: readonly {
  readonly contracts: number;
  readonly holdersPerContract: number;
}[] = [
  { contracts: 1, holdersPerContract: 1 },
  { contracts: 1, holdersPerContract: 10 },
  { contracts: 1, holdersPerContract: 100 },
  { contracts: 10, holdersPerContract: 10 },
  { contracts: 1, holdersPerContract: 1_000 },
  { contracts: 10, holdersPerContract: 100 },
  { contracts: 100, holdersPerContract: 10 },
  { contracts: 1, holdersPerContract: 3_000 },
  { contracts: 10, holdersPerContract: 300 },
  { contracts: 1, holdersPerContract: 10_000 },
  { contracts: 10, holdersPerContract: 1_000 },
];

/**
 * Batch-size, Campaign-1 `packed` (`batchSize = 1`) comparison, multi-caller,
 * and `viewCheck` sweeps (Part B, items 6 & 7). Cells exceeding target limits
 * (`EIP-7825` 16,777,216 gas cap and 30M block gas limit on `node`) are
 * omitted on `node` and recorded as `fits=false` in `cost-k-batching-gas.csv`.
 */
export const BATCH_AND_CALLER_SWEEPS: readonly GridCell[] = [
  // Campaign-1 comparison series: `packed` at `batchSize = 1` across 1, 10, 100, 1,000 entries (1 contract).
  ...[1, 10, 100, 1_000].map((holdersPerContract) => ({
    contracts: 1,
    holdersPerContract,
    level: "packed" as const,
    batchSize: 1,
    band: `${holdersPerContract.toLocaleString("en-US")} entries, b=1`,
  })),
  // B6: viewCheck="none" control at N=4 (reference shape).
  {
    contracts: REFERENCE_SHAPE.contracts,
    holdersPerContract: REFERENCE_SHAPE.holdersPerContract,
    viewCheck: "none",
    band: "1,000 entries, view-check control",
  },
  // B7: batchSize sweep at 1,000 entries (1 contract, N=4, Q=3) on simulated (all 1..1024 fit).
  ...[4, 64, 256, 1024].map((batchSize) => ({
    contracts: 1,
    holdersPerContract: 1_000,
    level: "packed" as const,
    batchSize,
    ledgers: ["simulated"] as const,
    band: "1,000 entries, batch sweep",
  })),
  ...[1, 4, 64, 256, 1024].flatMap((batchSize) => [
    {
      contracts: 1,
      holdersPerContract: 1_000,
      level: "digest" as const,
      batchSize,
      ledgers: ["simulated"] as const,
      band: "1,000 entries, batch sweep",
    },
    {
      contracts: 1,
      holdersPerContract: 1_000,
      level: "packed-digest" as const,
      batchSize,
      ledgers: ["simulated"] as const,
      band: "1,000 entries, batch sweep",
    },
  ]),
  // B7: batchSize sweep on `node` up to each level's EIP-7825 / block-gas limit (64 for packed/digest, 256 for packed-digest).
  ...[4, 64].map((batchSize) => ({
    contracts: 1,
    holdersPerContract: 1_000,
    level: "packed" as const,
    batchSize,
    ledgers: ["node"] as const,
    band: "1,000 entries, batch sweep",
  })),
  ...[1, 4, 64].map((batchSize) => ({
    contracts: 1,
    holdersPerContract: 1_000,
    level: "digest" as const,
    batchSize,
    ledgers: ["node"] as const,
    band: "1,000 entries, batch sweep",
  })),
  ...[1, 4, 64, 256].map((batchSize) => ({
    contracts: 1,
    holdersPerContract: 1_000,
    level: "packed-digest" as const,
    batchSize,
    ledgers: ["node"] as const,
    band: "1,000 entries, batch sweep",
  })),
  // B7: largest fitting batchSize at 10,000 entries (1 contract) alongside default 16.
  {
    contracts: 1,
    holdersPerContract: 10_000,
    level: "packed",
    batchSize: 64,
    band: "10,000 entries, max batch",
  },
  {
    contracts: 1,
    holdersPerContract: 10_000,
    level: "digest",
    batchSize: 64,
    band: "10,000 entries, max batch",
  },
  {
    contracts: 1,
    holdersPerContract: 10_000,
    level: "packed-digest",
    batchSize: 256,
    band: "10,000 entries, max batch",
  },
  // B7: parallel staging callers on EVM-EVM (`node`): disjoint W=2, 4 + uncoordinated duplicate W=2.
  ...[2, 4].flatMap((stagingCallers) =>
    EXPERIMENT_LEVELS.map((level) => ({
      contracts: 1,
      holdersPerContract: 1_000,
      level,
      stagingCallers,
      ledgers: ["node"] as const,
      band: "1,000 entries, caller sweep",
    })),
  ),
  ...EXPERIMENT_LEVELS.map((level) => ({
    contracts: 1,
    holdersPerContract: 1_000,
    level,
    stagingCallers: 2,
    duplicateStagingCallers: true,
    ledgers: ["node"] as const,
    band: "1,000 entries, duplicate-caller sweep",
  })),
];

/**
 * The first experiment, cost by state size, level, batching, and callers.
 */
export const EXPERIMENT_1: readonly GridCell[] = [
  ...SHAPES_OF_THE_STATE.flatMap(({ contracts, holdersPerContract }) =>
    EXPERIMENT_LEVELS.map((level) => ({
      contracts,
      holdersPerContract,
      level,
    })),
  ),
  ...BATCH_AND_CALLER_SWEEPS,
];

/** The sizes of the committee of the second experiment: one member; the worked example of the paper; then 3f + 1 for f = 1 to 6, and 31 (f = 10). */
export const COMMITTEES_OF_THE_SWEEP: readonly number[] = [
  1, 3, 4, 7, 10, 13, 16, 19, 31,
];

/** Multi-process committee cells on `node` (Part C): dedicated-core N=4,7,10,13 + shared-core N=16,19,31 at 0 ms, plus 10/50/100/200 ms delays at N=4,7. */
export const MULTIPROCESS_COMMITTEE_SWEEP: readonly GridCell[] = [
  ...[4, 7, 10, 13, 16, 19, 31].map((committeeSize) => ({
    contracts: REFERENCE_SHAPE.contracts,
    holdersPerContract: REFERENCE_SHAPE.holdersPerContract,
    committeeSize,
    memberExecutionMode: "multiprocess" as const,
    messageDelayMs: 0,
    ledgers: ["node"] as const,
    band:
      committeeSize <= 13
        ? "1,000 entries, multiprocess"
        : "1,000 entries, multiprocess shared-core",
  })),
  ...[10, 50, 100, 200].flatMap((messageDelayMs) =>
    [4, 7].map((committeeSize) => ({
      contracts: REFERENCE_SHAPE.contracts,
      holdersPerContract: REFERENCE_SHAPE.holdersPerContract,
      committeeSize,
      memberExecutionMode: "multiprocess" as const,
      messageDelayMs,
      ledgers: ["node"] as const,
      band: `1,000 entries, multiprocess ${messageDelayMs} ms`,
    })),
  ),
];

/**
 * The second experiment, cost by the size of the committee (in-process, viewCheck="none" control at N=19, and multi-process).
 */
export const EXPERIMENT_2: readonly GridCell[] = [
  ...COMMITTEES_OF_THE_SWEEP.map((committeeSize) => ({
    contracts: REFERENCE_SHAPE.contracts,
    holdersPerContract: REFERENCE_SHAPE.holdersPerContract,
    committeeSize,
  })),
  {
    contracts: REFERENCE_SHAPE.contracts,
    holdersPerContract: REFERENCE_SHAPE.holdersPerContract,
    committeeSize: 19,
    viewCheck: "none",
    band: "1,000 entries, N=19 view-check control",
  },
  ...MULTIPROCESS_COMMITTEE_SWEEP,
];

/**
 * The faults of the exit experiment, by their id/ref in the catalogue.
 */
export const EXIT_FAULTS: readonly string[] = [
  "fabricated-value",
  "foreign-proof",
  "stale-record",
  "out-of-scope-key",
  "unsigned-view",
  "second-view",
  "foreign-digest",
  "forged-view",
  "off-plan-staging",
  "withheld-signature",
  "withheld-prepare",
  "withheld-approval",
  "omitted-transaction",
  "delayed-transaction",
  "silent-view",
  "silent-prepare",
  "silent-approve",
  "duplicate-key-view",
  "unequal-view",
  "incomplete-consolidated-view",
  "primary-writer-takeover",
  "partial-block-prestage",
  "silent-leader",
  "silent-leader/at-agreement",
  "silent-leader/at-closure",
  "expired-global-timeout",
];

/**
 * The faults the bounded wait takes a hand in, and whose cells are swept
 * over waits: the view that never answers, and the transaction the writer
 * delays.
 *
 * Silent Prepare and Approve also consume a bounded wait, even after quorum.
 * They are tested at one budget, not swept across the four budget values.
 */
export const WAIT_SWEPT_FAULTS: readonly string[] = [
  "delayed-transaction",
  "silent-view",
];

/** The first-regime committees: four with one faulty, seven with one and with two. */
export const COMMITTEES_OF_THE_EXIT: readonly {
  readonly committeeSize: number;
  readonly faultyMembers: number;
}[] = [
  { committeeSize: 4, faultyMembers: 1 },
  { committeeSize: 7, faultyMembers: 1 },
  { committeeSize: 7, faultyMembers: 2 },
];

/** The number of faulty members of the committee the waits are swept on: two, the most the largest committee tolerates. */
const TWO_FAULTY_MEMBERS = 2;

/** The waits, in seconds, the time to exit is measured against on the committee with two faulty members. */
export const WAITS_OF_THE_EXIT_SECONDS: readonly number[] = [1, 5, 15, 60];

/** The one wait, in seconds, the cells of the other committees of the exit experiment run with. */
export const WAIT_OF_ONE_FAULTY_MEMBER_SECONDS = 5;

/**
 * The third experiment, exit under violations: every fault of the
 * catalogue on every committee, at the reference cell and at packed, on
 * both ledgers. The faults the wait takes a hand in are swept over the
 * four waits on the committee with two faulty members and run at one wait
 * on the other two.
 */
const FIRST_REGIME_EXIT: readonly GridCell[] = COMMITTEES_OF_THE_EXIT.flatMap(
  ({ committeeSize, faultyMembers }) =>
    EXIT_FAULTS.flatMap((id) => {
      const waits: readonly (number | undefined)[] = WAIT_SWEPT_FAULTS.includes(
        id,
      )
        ? faultyMembers === TWO_FAULTY_MEMBERS
          ? WAITS_OF_THE_EXIT_SECONDS
          : [WAIT_OF_ONE_FAULTY_MEMBER_SECONDS]
        : [undefined];
      return waits.map((waitSeconds) => ({
        contracts: REFERENCE_SHAPE.contracts,
        holdersPerContract: REFERENCE_SHAPE.holdersPerContract,
        committeeSize,
        fault: {
          id,
          faultyMembers,
          ...(waitSeconds === undefined ? {} : { waitSeconds }),
        },
        // A cell that waits is in a band of its wait: a run of it costs
        // the wait, which a run of the cell that waits nothing does not.
        ...(waitSeconds === undefined
          ? {}
          : {
              band: `${bandOfEntries(REFERENCE_SHAPE.entries)}, wait ${waitSeconds} s`,
            }),
      }));
    }),
);

/** G4c: omit only c* endorsements. No quorum change and no conflicting signatures. */
const SECOND_REGIME_EXIT: readonly GridCell[] = [
  { committeeSize: 4, faultyMembers: 2 },
  { committeeSize: 7, faultyMembers: 3 },
  { committeeSize: 7, faultyMembers: 4 },
].map(({ committeeSize, faultyMembers }) => ({
  contracts: REFERENCE_SHAPE.contracts,
  holdersPerContract: REFERENCE_SHAPE.holdersPerContract,
  committeeSize,
  fault: { id: WITHHELD_C_STAR, faultyMembers },
}));

/** Fault-free control cells for Experiment 3's committees `(4, 3)` and `(7, 5)` (B4). */
export const EXIT_CONTROLS: readonly GridCell[] = [4, 7].map(
  (committeeSize) => ({
    contracts: REFERENCE_SHAPE.contracts,
    holdersPerContract: REFERENCE_SHAPE.holdersPerContract,
    committeeSize,
  }),
);

/** First-regime, second-regime, and matched fault-free controls per ledger. */
export const EXPERIMENT_3: readonly GridCell[] = [
  ...EXIT_CONTROLS,
  ...FIRST_REGIME_EXIT,
  ...SECOND_REGIME_EXIT,
];

/**
 * The oracle track: 1,000 records of the SATP oracle at the three levels,
 * the committee of the campaign, on both ledgers. Six cells.
 */
export const ORACLE_TRACK: readonly GridCell[] = EXPERIMENT_LEVELS.map(
  (level) => ({ asset: "oracle", keys: 1_000, contracts: 1, level }),
);

/** The experiments of the campaign, by number. */
export const EXPERIMENTS: readonly ExperimentDefinition[] = [
  {
    number: 1,
    title: "Cost by state size and by level",
    grid: EXPERIMENT_1,
    cells: cellsOfGrid(EXPERIMENT_1),
  },
  {
    number: 2,
    title: "Cost by committee size",
    grid: EXPERIMENT_2,
    cells: cellsOfGrid(EXPERIMENT_2),
  },
  {
    number: 3,
    title: "Exit under violations",
    grid: EXPERIMENT_3,
    cells: cellsOfGrid(EXPERIMENT_3),
  },
  {
    number: 4,
    title: "Cost of the oracle by level",
    grid: ORACLE_TRACK,
    cells: cellsOfGrid(ORACLE_TRACK),
  },
];

/** The experiment of that number; an error for any other number. */
export function experimentOf(number: number): ExperimentDefinition {
  const experiment = EXPERIMENTS.find((entry) => entry.number === number);
  if (experiment === undefined) {
    throw new Error(
      `experimentOf: the campaign holds experiments ${EXPERIMENTS.map(
        (entry) => entry.number,
      ).join(", ")}, not ${String(number)}`,
    );
  }
  return experiment;
}

/**
 * Returns an experiment definition whose cells apply optional `runs`,
 * `warmups`, and `confidenceLevel` overrides over `CAMPAIGN`; unchanged
 * when all are omitted or already match every cell.
 */
export function withRuns(
  definition: ExperimentDefinition,
  runs: number | undefined,
  warmups?: number,
  confidenceLevel?: number,
): ExperimentDefinition {
  if (
    (runs === undefined || definition.cells.every((c) => c.runs === runs)) &&
    (warmups === undefined ||
      definition.cells.every((c) => c.warmups === warmups)) &&
    (confidenceLevel === undefined ||
      definition.cells.every((c) => c.confidenceLevel === confidenceLevel))
  ) {
    return definition;
  }
  return {
    ...definition,
    cells: definition.cells.map((cell) => ({
      ...cell,
      ...(runs === undefined ? {} : { runs }),
      ...(warmups === undefined ? {} : { warmups }),
      ...(confidenceLevel === undefined ? {} : { confidenceLevel }),
    })),
  };
}

/**
 * The builder of the scenarios of the campaign: the builder of the
 * reporter, which builds the scenario of a run on the ledger its cell
 * names, a fresh node for every run on the node. It is named here so that
 * the campaign builds its scenarios in one place, and so that a cell of a
 * ledger is built the same by the runner and by the suites of the reporter.
 */
export const campaignScenarioFactory: EvalScenarioFactory =
  defaultScenarioFactory;
