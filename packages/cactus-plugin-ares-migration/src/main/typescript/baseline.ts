/*
 * The single-operator baseline: the migration a trusted operator runs.
 *
 * It reads the state of the source at the cut-off height once and writes it
 * to the target once, without views, proofs, signatures, a quorum or an
 * escrow. It is the lower bound of what a migration costs in latency and in
 * transactions; the difference between it and a run of Ares over the same
 * source and target is the price of decentralization and accountability.
 *
 * The baseline writes straight to the target's store: the direct-write
 * target is the only thing it needs from the target ledger. Like the run
 * of Ares, it emits events without timings; an observer that measures takes
 * its own clock readings.
 */

/** A target ledger written directly, as a trusted operator writes it. */
export interface DirectWriteTarget {
  readonly ledgerId: string;
  /** Writes one key. */
  put(key: string, value: string): Promise<void>;
}

/** The read of the source: the state at a height, without proofs. */
export interface BaselineSource {
  readonly ledgerId: string;
  readState(height: number): Promise<ReadonlyMap<string, string>>;
}

export type BaselineEvent =
  | { readonly type: "read-started"; readonly height: number }
  | { readonly type: "read-finished"; readonly entries: number }
  | { readonly type: "write-started"; readonly entries: number }
  | { readonly type: "write-finished"; readonly entries: number };

export interface BaselineOptions {
  readonly source: BaselineSource;
  readonly target: DirectWriteTarget;
  readonly height: number;
  /** Receives the events of the baseline, in order. */
  readonly observer?: (event: BaselineEvent) => void;
}

export interface BaselineResult {
  /** The state read from the source, as written to the target. */
  readonly state: ReadonlyMap<string, string>;
  readonly events: readonly BaselineEvent[];
}

/** The baseline over a source and a direct-write target. */
export async function runBaselineMigration(
  options: BaselineOptions,
): Promise<BaselineResult> {
  const events: BaselineEvent[] = [];
  const emit = (event: BaselineEvent): void => {
    events.push(event);
    options.observer?.(event);
  };
  emit({ type: "read-started", height: options.height });
  const state = await options.source.readState(options.height);
  emit({ type: "read-finished", entries: state.size });
  emit({ type: "write-started", entries: state.size });
  // The keys are written in sorted order, so that two baselines over the
  // same source write the same sequence.
  for (const key of [...state.keys()].sort()) {
    const value = state.get(key);
    if (value === undefined) {
      continue;
    }
    await options.target.put(key, value);
  }
  emit({ type: "write-finished", entries: state.size });
  return { state, events };
}

/** A direct-write target that keeps its state in memory. */
export class MemoryDirectWriteTarget implements DirectWriteTarget {
  readonly ledgerId: string;
  private readonly state = new Map<string, string>();
  /** Every write, in order: what the baseline did on the target. */
  readonly writes: readonly { readonly key: string; readonly value: string }[] =
    [];

  constructor(ledgerId: string) {
    this.ledgerId = ledgerId;
  }

  async put(key: string, value: string): Promise<void> {
    this.state.set(key, value);
    (this.writes as { key: string; value: string }[]).push({ key, value });
  }

  /** The state written so far. */
  readState(): ReadonlyMap<string, string> {
    return new Map(this.state);
  }
}
