/*
 * The operation log of a run: one record for everything the run does, in
 * the order it does it - every event it emits and every call it makes to a
 * ledger port - handed to a sink as it happens. The run keeps no file: a
 * sink writes JSON lines where its owner wants them.
 *
 * A record is a plain JSON value, so that JSON.stringify of it is its line.
 * An event that carries an artifact tells the artifact by what identifies
 * it; the artifact itself is in the evidence bundle.
 */

import type { AresRunEvent } from "../protocol/run";
import type {
  EscrowEntryPoint,
  EscrowReceipt,
} from "../migration/target-ledger";

/** What every operation carries. */
export interface OperationBase {
  /** The number of the operation in its run: 1, 2, 3, ... in the order the run logs them. */
  readonly seq: number;
  /** When the run logged the operation: milliseconds since the epoch. */
  readonly timestamp: number;
  /** The name of the run, on every line: what tells the runs of a sweep apart. */
  readonly run: string;
}

/** How a call of a ledger port ended. */
export type LedgerCallOutcome = "answered" | "refused" | "expired" | "failed";

/**
 * A call the run made to a ledger port: to the escrow, to the reader of a
 * member, or to the source anchor. Logged as the call ends, whether the
 * port answered or not.
 */
export interface LedgerCallOperation extends OperationBase {
  readonly kind: "escrow-call" | "reader-call" | "anchor-call";
  /** The method of the port that was called. */
  readonly method: string;
  /**
   * The member the call is in the name of: the member whose reader read,
   * that prepared or approved. Null when the call is no member's in
   * particular.
   */
  readonly member: string | null;
  /** How long the port took to answer, in milliseconds. */
  readonly durationMs: number;
  /**
   * `answered`: the port answered. `refused`: the escrow refused the call,
   * naming a violation of its discipline. `expired`: it did not answer
   * within its budget. `failed`: any other error.
   */
  readonly outcome: LedgerCallOutcome;
  /**
   * The violation of the escrow discipline the escrow refused the call
   * with: a refused call only.
   */
  readonly refusal?: string;
  /**
   * What went wrong, as the port or the budget reported it: an expired or
   * failed call only.
   */
  readonly failure?: string;
  /**
   * True of a read made to assemble the evidence at the end of the run,
   * which is not a step of the protocol.
   */
  readonly evidence?: true;
}

/**
 * A transaction of the escrow, logged when the ledger that sent it reads
 * its receipt. A ledger may send a transaction without waiting for it, as
 * the node does while staging: the call is logged first and the receipt
 * when it arrives, and the gas of the transaction is on the receipt.
 */
export interface EscrowReceiptOperation extends OperationBase, EscrowReceipt {
  readonly kind: "escrow-receipt";
}

/**
 * A call of a ledger port that settled after its budget had ended it: the
 * run had given the call up, and takes nothing from its answer. Logged
 * when the call settles, wherever the run stands by then.
 */
export interface LateAnswerOperation extends OperationBase {
  readonly kind: "late-answer";
  /** The method of the port that was called. */
  readonly method: string;
  /** The member the call was in the name of; null when it was no member's in particular. */
  readonly member: string | null;
  /** How long the port took to settle, in milliseconds. */
  readonly durationMs: number;
  /**
   * How the call ended once it settled: `answered`, `refused` (the escrow
   * refused it, naming a violation of its discipline) or `failed`.
   */
  readonly outcome: Exclude<LedgerCallOutcome, "expired">;
  /** The violation of the escrow discipline the escrow refused the call with: a refused call only. */
  readonly refusal?: string;
  /** What went wrong, as the port reported it: a failed call only. */
  readonly failure?: string;
}

/** An event of the run, as its observers receive it: the event's fields. */
export interface RunEventOperation extends OperationBase {
  readonly kind: AresRunEvent["type"];
  readonly [field: string]: string | number | readonly string[] | undefined;
}

/** One line of the operation log of a run. */
export type AresOperation =
  | LedgerCallOperation
  | EscrowReceiptOperation
  | LateAnswerOperation
  | RunEventOperation;

type OperationFieldsOf<T> = T extends unknown
  ? Omit<T, keyof OperationBase>
  : never;

/** An operation before the run numbers it: its kind and what it says. */
export type AresOperationFields = OperationFieldsOf<AresOperation>;

/** The fields of an event of the run, as its line logs them. */
export type RunEventFields = Record<
  string,
  string | number | readonly string[] | undefined
>;

/**
 * An operation with what every operation carries, which comes first on its
 * line: its number, its time and its run.
 */
export function numberedOperation<T extends AresOperation>(
  fields: Omit<T, keyof OperationBase>,
  base: OperationBase,
): T {
  return { ...base, ...fields } as T;
}

/**
 * Where a run hands its operations: the optional `operationLog` of its
 * options, as `invariantObserver` is.
 */
export interface OperationLog {
  /** The name of the run: on every line, it tells the runs of a sweep apart. */
  readonly run: string;
  /** Receives every operation of the run, in order, as it happens. */
  readonly sink: (operation: AresOperation) => void;
}

/**
 * The fields of an event of the run as its line logs them. A batch is told
 * by its first index, its size and its root; a checkpoint by its index and
 * its digests; the commit record by its labels and the sizes of its lists
 * of endorsements. The switch is complete over the events of the run, so
 * that an event added to the run is added here or does not compile.
 */
export function runEventFields(event: AresRunEvent): RunEventFields {
  switch (event.type) {
    case "phase-started":
    case "phase-finished":
      return { phase: event.phase };
    case "subphase-started":
    case "subphase-finished":
      return { phase: event.phase, memberId: event.memberId };
    case "view-accepted":
      return {
        readerId: event.readerId,
        viewRoot: event.viewRoot,
        entryCount: event.entryCount,
      };
    case "view-rejected":
      return {
        readerId: event.readerId,
        reason: event.reason,
        detail: event.detail,
      };
    case "conflict-resolved":
      return {
        conflictKey: event.decision.conflictKey,
        chosenReaderId: event.decision.chosenReaderId,
        endorsementCount: event.endorsementCount,
      };
    case "plan-endorsed":
      return {
        dStarDigest: event.dStarDigest,
        leafCount: event.leafCount,
        depth: event.depth,
        endorsementCount: event.endorsementCount,
      };
    case "member-absent":
      return {
        round: event.round,
        memberId: event.memberId,
        budgetMs: event.budgetMs,
      };
    case "member-prepared":
      return {
        memberId: event.memberId,
        prepareCount: event.prepareCount,
      };
    case "escrow-prepared":
      return {
        cStarDigest: event.cStarDigest,
        dStarDigest: event.dStarDigest,
        leafCount: event.leafCount,
        depth: event.depth,
      };
    case "layer-staged":
      return {
        layerIndex: event.layer.index,
        layerDigest: event.layer.layerDigest,
        transactionCount: event.layer.transactions.length,
      };
    case "batch-staged":
      return {
        batchIndex: event.batch.firstIndex,
        batchSize: event.batch.blockSize,
        blockRoot: event.batch.blockRoot,
      };
    case "checkpoint-recorded":
      return {
        checkpointIndex: event.checkpoint.index,
        layerDigest: event.checkpoint.layerDigest,
        processedPrefixDigest: event.checkpoint.processedPrefixDigest,
        dStar: event.checkpoint.dStar,
        recordedBy: event.checkpoint.recordedBy,
      };
    case "member-approved":
      return {
        memberId: event.memberId,
        approvalCount: event.approvalCount,
      };
    case "commit-recorded":
      return {
        cStar: event.commitRecord.cStar,
        dStar: event.commitRecord.dStar,
        cStarEndorsements: event.commitRecord.cStarEndorsements.length,
        dStarEndorsements: event.commitRecord.dStarEndorsements.length,
        finalCheckpoint: event.commitRecord.finalCheckpoint,
      };
    case "aborted":
      return {
        phase: event.phase,
        reason: event.reason,
        detail: event.detail,
        keys: event.keys,
        members: event.members,
      };
  }
}

/**
 * An operation log that keeps its operations in memory: what a test, or a
 * transcript that counts them, reads.
 */
export function inMemoryOperationLog(run = "run"): {
  readonly log: OperationLog;
  readonly operations: readonly AresOperation[];
} {
  const operations: AresOperation[] = [];
  return {
    log: {
      run,
      sink: (operation) => {
        operations.push(operation);
      },
    },
    operations,
  };
}

/** The operations of a run counted by kind. */
export function countOperationsByKind(
  operations: readonly AresOperation[],
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const operation of operations) {
    counts[operation.kind] = (counts[operation.kind] ?? 0) + 1;
  }
  return counts;
}

/** The transactions of the escrow that reached one entry point, from their receipts. */
export interface EntryPointReceipts {
  /** The transactions that went through. */
  readonly mined: number;
  /** The transactions the contract refused; their gas is spent all the same. */
  readonly reverted: number;
  /** The gas the transactions used; null where the ledger meters none. */
  readonly gasUsed: number | null;
}

/** The entry points of the escrow, in the order the protocol calls them. */
export const ESCROW_ENTRY_POINTS: readonly EscrowEntryPoint[] = [
  "prepare",
  "stage",
  "stageBatch",
  "claim",
  "approve",
  "commit",
];

/** The receipts of the escrow of a run by entry point; an entry point no transaction reached is left out. */
export function escrowReceiptsByEntryPoint(
  operations: readonly AresOperation[],
): Readonly<Partial<Record<EscrowEntryPoint, EntryPointReceipts>>> {
  const receipts: Record<string, EntryPointReceipts> = {};
  for (const operation of operations) {
    if (operation.kind !== "escrow-receipt") {
      continue;
    }
    const soFar = receipts[operation.entryPoint];
    const mined = (soFar?.mined ?? 0) + (operation.status === "mined" ? 1 : 0);
    const reverted =
      (soFar?.reverted ?? 0) + (operation.status === "reverted" ? 1 : 0);
    const previous: number | null = soFar === undefined ? 0 : soFar.gasUsed;
    // A ledger that meters no gas stays unmetered, receipt after receipt.
    const gasUsed =
      operation.gasUsed === undefined || previous === null
        ? null
        : previous + operation.gasUsed;
    receipts[operation.entryPoint] = { mined, reverted, gasUsed };
  }
  return receipts;
}

/** A count or a gas figure, as a transcript prints it: thousands set off by commas. */
function grouped(count: number): string {
  return count.toLocaleString("en-US");
}

/**
 * The cost of the transactions of the escrow of a run, as a transcript
 * prints it: by entry point, the transactions and their mean gas, then the
 * total; a target that meters no gas says so.
 */
export function formatEscrowGas(operations: readonly AresOperation[]): string {
  const receipts = escrowReceiptsByEntryPoint(operations);
  const parts: string[] = [];
  for (const entryPoint of ESCROW_ENTRY_POINTS) {
    const summary = receipts[entryPoint];
    if (summary === undefined) {
      continue;
    }
    const count = summary.mined + summary.reverted;
    const refused =
      summary.reverted > 0 ? ` (${summary.reverted} reverted)` : "";
    parts.push(
      `${entryPoint}: ${count} tx${refused}, ${
        summary.gasUsed === null
          ? "no gas metered"
          : `${grouped(Math.round(summary.gasUsed / count))} gas each`
      }`,
    );
  }
  if (parts.length === 0) {
    return "no transaction reached the escrow";
  }
  // The total is given when every entry point meters its gas.
  const gasFigures = ESCROW_ENTRY_POINTS.flatMap((entryPoint) => {
    const gasUsed = receipts[entryPoint]?.gasUsed;
    return gasUsed === undefined || gasUsed === null ? [] : [gasUsed];
  });
  const total =
    gasFigures.length === Object.keys(receipts).length
      ? `${grouped(gasFigures.reduce((sum, gasUsed) => sum + gasUsed, 0))} gas`
      : "not metered";
  return `${parts.join("; ")}; total ${total}`;
}
