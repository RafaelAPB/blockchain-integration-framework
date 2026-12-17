/*
 * The statistics of a cell of the Ares evaluation: pure functions over
 * numbers. The median, a percentile by nearest rank, a coefficient of
 * variation, an interval of the median by order statistics (it holds
 * whatever the distribution of the runs is), and the interleaved order of
 * the runs of several cells.
 *
 * The reporter (eval-reporter.ts) feeds these with one value per measured
 * run of a cell, or with the duration of every stage call of a run.
 */

/** The confidence level of the interval of the median: 95 percent. */
export const MEDIAN_INTERVAL_LEVEL = 0.95;

/** An interval of the median: two order statistics of the runs, and the probability that they hold the median. */
export interface MedianInterval {
  readonly low: number;
  readonly high: number;
  /** Between 0 and 1: at the confidence level, and usually a little above it, since order statistics move in steps. */
  readonly coverage: number;
}

/** One figure of a cell over its measured runs. */
export interface FigureStatistics {
  /** The runs the figure rests on. */
  readonly n: number;
  readonly median: number;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  /** The coefficient of variation: the sample standard deviation over the mean. Null with one run, or when the mean is zero. */
  readonly cv: number | null;
  /**
   * The interval of the median at the confidence level. Null when fewer
   * than six runs were measured: the whole range of five runs covers the
   * median with a probability of 93.75 percent only.
   */
  readonly interval: MedianInterval | null;
}

/** The statistics of no run: zeros, and no variation and no interval to report. */
const NO_RUNS: FigureStatistics = {
  n: 0,
  median: 0,
  min: 0,
  max: 0,
  mean: 0,
  cv: null,
  interval: null,
};

/** The values in ascending order. */
function sorted(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

/** The sum of the binomial coefficients C(n, i) for i from 0 to `last`, inclusive. */
function binomialSum(n: number, last: number): bigint {
  let sum = 1n;
  let choose = 1n;
  for (let i = 1; i <= last; i += 1) {
    choose = (choose * BigInt(n - i + 1)) / BigInt(i);
    sum += choose;
  }
  return sum;
}

/**
 * The probability that the `low`-th and the `high`-th smallest of n
 * independent runs hold the median of their common distribution, for the
 * pair low = k and high = n + 1 - k: the sign test, 1 - 2 P(X <= k - 1)
 * with X binomial of parameters n and one half.
 */
function coverageOf(n: number, k: number): number {
  return 1 - (2 * Number(binomialSum(n, k - 1))) / 2 ** n;
}

/** The median of the values: the mean of the two middle ones when they are an even number, 0 when there are none. */
export function medianOf(values: readonly number[]): number {
  const ordered = sorted(values);
  const mid = Math.floor(ordered.length / 2);
  if (ordered.length === 0) {
    return 0;
  }
  return ordered.length % 2 === 1
    ? (ordered[mid] as number)
    : ((ordered[mid - 1] as number) + (ordered[mid] as number)) / 2;
}

/**
 * A percentile of the values by nearest rank: the value at rank
 * ceil(p * n) of the ascending values, so that the 95th percentile of a
 * hundred calls is the 95th of them and of ten calls the tenth. Null when
 * there are no values.
 */
export function percentileOf(
  values: readonly number[],
  p: number,
): number | null {
  const ordered = sorted(values);
  if (ordered.length === 0) {
    return null;
  }
  const rank = Math.min(
    ordered.length,
    Math.max(1, Math.ceil(p * ordered.length)),
  );
  return ordered[rank - 1] as number;
}

/** The coefficient of variation, the sample standard deviation over the mean. Null with fewer than two values, or when the mean is zero. */
export function coefficientOfVariation(
  values: readonly number[],
): number | null {
  if (values.length < 2) {
    return null;
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (mean === 0) {
    return null;
  }
  const squares = values.reduce((sum, value) => sum + (value - mean) ** 2, 0);
  return Math.sqrt(squares / (values.length - 1)) / mean;
}

/**
 * The narrowest interval of the median, among those of two order
 * statistics, whose coverage reaches `level`: the k-th and the
 * (n + 1 - k)-th smallest values for the largest k that does. When n >= 2
 * and even the whole range [x_(1), x_(n)] falls short of `level` (e.g.
 * fewer than 6 runs at 95%), returns [x_(1), x_(n)] with its exact
 * obtained coverage `1 - 2 / 2^n` rather than discarding the interval.
 * Null only when fewer than two values exist.
 */
export function medianIntervalOf(
  values: readonly number[],
  level: number = MEDIAN_INTERVAL_LEVEL,
): MedianInterval | null {
  const ordered = sorted(values);
  const n = ordered.length;
  if (n < 2) {
    return null;
  }
  let best: MedianInterval | null = null;
  for (let k = 1; k <= (n + 1) / 2; k += 1) {
    const coverage = coverageOf(n, k);
    if (coverage < level) {
      break;
    }
    best = {
      low: ordered[k - 1] as number,
      high: ordered[n - k] as number,
      coverage,
    };
  }
  if (best !== null) {
    return best;
  }
  return {
    low: ordered[0] as number,
    high: ordered[n - 1] as number,
    coverage: coverageOf(n, 1),
  };
}

/** The statistics of one figure over the measured runs of a cell. */
export function statisticsOf(
  values: readonly number[],
  level: number = MEDIAN_INTERVAL_LEVEL,
): FigureStatistics {
  if (values.length === 0) {
    return NO_RUNS;
  }
  const ordered = sorted(values);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    n: values.length,
    median: medianOf(values),
    min: ordered[0] as number,
    max: ordered[ordered.length - 1] as number,
    mean,
    cv: coefficientOfVariation(values),
    interval: medianIntervalOf(ordered, level),
  };
}

/** One slot of the execution order of several cells: a warm-up run or a measured run of one cell. */
export interface EvalSlot {
  readonly cell: number;
  /** The index of the run among the warm-up runs or among the measured runs of its cell. */
  readonly index: number;
  readonly warmup: boolean;
}

/** A generator of numbers between 0 (inclusive) and 1 (exclusive), from a 32-bit seed: mulberry32. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The order in which the runs of several cells are executed: the warm-up
 * runs of every cell first, then the measured runs of every cell, each
 * group shuffled under the seed, and every slot once. A sweep runs its
 * cells through this order, so that a drift of the machine does not align
 * with an axis of the sweep, as it would if the runs of a cell ran one
 * after another. The same cells and the same seed give the same order.
 */
export function interleavedOrder(
  cellCount: number,
  runsPerCell: number,
  warmupsPerCell: number,
  seed: number,
): EvalSlot[] {
  const warmups: EvalSlot[] = [];
  const measured: EvalSlot[] = [];
  for (let cell = 0; cell < cellCount; cell += 1) {
    for (let index = 0; index < warmupsPerCell; index += 1) {
      warmups.push({ cell, index, warmup: true });
    }
    for (let index = 0; index < runsPerCell; index += 1) {
      measured.push({ cell, index, warmup: false });
    }
  }
  const random = mulberry32(seed);
  const shuffle = (slots: EvalSlot[]): EvalSlot[] => {
    for (let i = slots.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      const held = slots[i] as EvalSlot;
      slots[i] = slots[j] as EvalSlot;
      slots[j] = held;
    }
    return slots;
  };
  return [...shuffle(warmups), ...shuffle(measured)];
}
