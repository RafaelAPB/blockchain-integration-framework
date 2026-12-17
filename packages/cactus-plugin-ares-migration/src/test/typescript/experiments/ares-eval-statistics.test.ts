/*
 * The pure statistics of the Ares evaluation over known numbers: the
 * median, the percentile by nearest rank, the coefficient of variation,
 * the interval of the median by order statistics with its exact coverage,
 * and the interleaved order of the runs of several cells.
 */

import {
  interleavedOrder,
  coefficientOfVariation,
  medianIntervalOf,
  medianOf,
  percentileOf,
  statisticsOf,
} from "./utils/eval-statistics";

/** The integers from 1 to n, in an order that is not the ascending one. */
function shuffledOneTo(n: number): number[] {
  const values = Array.from({ length: n }, (_, i) => i + 1);
  return values
    .filter((value) => value % 2 === 0)
    .concat(values.filter((value) => value % 2 === 1));
}

describe("Eval statistics: the median and the percentiles", () => {
  test("the median of an odd and of an even number of values, and of none", () => {
    expect(medianOf([7])).toBe(7);
    expect(medianOf([3, 1, 2])).toBe(2);
    expect(medianOf([4, 1, 3, 2])).toBe(2.5);
    expect(medianOf([])).toBe(0);
  });

  test("a percentile by nearest rank: the value at rank ceil(p * n) of the ascending values", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentileOf(hundred, 0.95)).toBe(95);
    expect(percentileOf(hundred, 0.5)).toBe(50);
    expect(percentileOf(hundred, 1)).toBe(100);
    // Ten calls: the tenth is the 95th percentile, and there is no
    // interpolation between two calls.
    expect(percentileOf([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.95)).toBe(
      100,
    );
    expect(percentileOf([30, 10, 20], 0.95)).toBe(30);
    expect(percentileOf([5], 0.95)).toBe(5);
    expect(percentileOf([5], 0.001)).toBe(5);
    expect(percentileOf([], 0.95)).toBeNull();
  });

  test("the coefficient of variation is the sample standard deviation over the mean, and nothing when it is undefined", () => {
    expect(coefficientOfVariation([1, 2, 3])).toBeCloseTo(0.5, 12);
    expect(coefficientOfVariation([1, 1, 1])).toBe(0);
    // The order of the values does not matter.
    expect(coefficientOfVariation([3, 1, 2])).toBeCloseTo(0.5, 12);
    expect(coefficientOfVariation([2])).toBeNull();
    expect(coefficientOfVariation([0, 0, 0])).toBeNull();
  });
});

describe("Eval statistics: the interval of the median by order statistics", () => {
  test.each([
    // n, low, high, coverage
    [6, 1, 6, 1 - 2 / 64],
    [7, 1, 7, 1 - 2 / 128],
    [10, 2, 9, 1 - 22 / 1024],
    [20, 6, 15, 1 - 43400 / 1048576],
  ] as const)(
    "the narrowest pair of order statistics that covers the median with at least 95 percent, for %i runs",
    (n, low, high, coverage) => {
      const interval = medianIntervalOf(shuffledOneTo(n));
      expect(interval).toEqual({ low, high, coverage });
    },
  );

  test("the order of the values does not matter", () => {
    expect(medianIntervalOf([10, 9, 8, 7, 6, 5, 4, 3, 2, 1])).toEqual(
      medianIntervalOf([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    );
  });

  test("fewer than two runs hold no interval; two to five runs return [min, max] with exact obtained coverage", () => {
    expect(medianIntervalOf([])).toBeNull();
    expect(medianIntervalOf([7])).toBeNull();
    expect(medianIntervalOf(shuffledOneTo(2))).toEqual({
      low: 1,
      high: 2,
      coverage: 0.5,
    });
    expect(medianIntervalOf(shuffledOneTo(3))).toEqual({
      low: 1,
      high: 3,
      coverage: 0.75,
    });
    expect(medianIntervalOf(shuffledOneTo(4))).toEqual({
      low: 1,
      high: 4,
      coverage: 0.875,
    });
    expect(medianIntervalOf(shuffledOneTo(5))).toEqual({
      low: 1,
      high: 5,
      coverage: 0.9375,
    });
  });

  test("a lower level admits a narrower pair", () => {
    const values = shuffledOneTo(10);
    expect(medianIntervalOf(values, 0.85)).toEqual({
      low: 3,
      high: 8,
      coverage: 1 - 112 / 1024,
    });
  });

  test.each([6, 7, 10, 12, 20, 40])(
    "for %i runs the interval holds the median, reaches the level, and the pair one step further in does not",
    (n) => {
      const values = shuffledOneTo(n).map((value) => value * 3 + 0.5);
      const interval = medianIntervalOf(values);
      expect(interval).not.toBeNull();
      expect(interval?.coverage).toBeGreaterThanOrEqual(0.95);
      expect(interval?.low).toBeLessThanOrEqual(medianOf(values));
      expect(interval?.high).toBeGreaterThanOrEqual(medianOf(values));
      // The pair one step further in is [x_(k+1), x_(n-k)], with k the rank
      // of the low end: its coverage, by the sign test, is below the level.
      const k =
        values.filter((value) => value < (interval?.low ?? 0)).length + 1;
      expect(1 - (2 * sumOfBinomials(n, k)) / 2 ** n).toBeLessThan(0.95);
      expect(interval?.coverage).toBeCloseTo(
        1 - (2 * sumOfBinomials(n, k - 1)) / 2 ** n,
        12,
      );
    },
  );
});

/** The sum of C(n, i) for i from 0 to `last`, by the recurrence, to check a coverage by the sign test. */
function sumOfBinomials(n: number, last: number): number {
  let sum = 1;
  let choose = 1;
  for (let i = 1; i <= last; i += 1) {
    choose = (choose * (n - i + 1)) / i;
    sum += choose;
  }
  return sum;
}

describe("Eval statistics: the statistics of one figure", () => {
  test("no value gives zeros and nothing to vary or to bracket", () => {
    expect(statisticsOf([])).toEqual({
      n: 0,
      median: 0,
      min: 0,
      max: 0,
      mean: 0,
      cv: null,
      interval: null,
    });
  });

  test("every number of the figure, for three runs, including the obtained 75% interval", () => {
    const figure = statisticsOf([3, 1, 2]);
    expect(figure.n).toBe(3);
    expect(figure.median).toBe(2);
    expect(figure.min).toBe(1);
    expect(figure.max).toBe(3);
    expect(figure.mean).toBe(2);
    expect(figure.cv).toBeCloseTo(0.5, 12);
    expect(figure.interval).toEqual({ low: 1, high: 3, coverage: 0.75 });
  });

  test("the interval appears with the sixth run", () => {
    const figure = statisticsOf([6, 2, 4, 1, 5, 3]);
    expect(figure.interval).toEqual({ low: 1, high: 6, coverage: 1 - 2 / 64 });
    expect(figure.cv).toBeCloseTo(Math.sqrt(3.5) / 3.5, 12);
  });
});

describe("Eval statistics: the interleaved order of a sweep", () => {
  test("every slot once: the warm-up runs first, then the measured runs", () => {
    const order = interleavedOrder(3, 4, 2, 1);
    expect(order).toHaveLength(3 * (4 + 2));
    const slots = order.map(
      (slot) => `${slot.cell}:${slot.index}:${slot.warmup}`,
    );
    expect(new Set(slots).size).toBe(18);
    expect(order.slice(0, 6).every((slot) => slot.warmup)).toBe(true);
    expect(order.slice(6).every((slot) => !slot.warmup)).toBe(true);
    for (const slot of order) {
      expect(slot.cell).toBeLessThan(3);
      expect(slot.index).toBeLessThan(slot.warmup ? 2 : 4);
    }
    // Each cell warms up as much as it is measured.
    for (let cell = 0; cell < 3; cell += 1) {
      expect(
        order.filter((slot) => slot.cell === cell && slot.warmup),
      ).toHaveLength(2);
      expect(
        order.filter((slot) => slot.cell === cell && !slot.warmup),
      ).toHaveLength(4);
    }
  });

  test("the seed fixes the order", () => {
    expect(interleavedOrder(2, 3, 1, 7)).toEqual(interleavedOrder(2, 3, 1, 7));
    const seeds = [1, 2, 3, 4, 5].map((seed) =>
      JSON.stringify(interleavedOrder(2, 4, 0, seed).map((slot) => slot.cell)),
    );
    expect(new Set(seeds).size).toBeGreaterThan(1);
  });

  test("the measured runs of two cells are not run cell by cell", () => {
    // Cell by cell would be 0, 0, ..., 1, 1, ...: at least one of the first
    // seeds interleaves them, and most do.
    const interleaved = [1, 2, 3, 4, 5, 6].filter((seed) => {
      const cells = interleavedOrder(2, 6, 0, seed).map((slot) => slot.cell);
      return !cells.every((cell, index) => cell === (index < 6 ? 0 : 1));
    });
    expect(interleaved.length).toBeGreaterThanOrEqual(5);
  });

  test("no warm-up run and one cell: the measured runs in a shuffled order", () => {
    const order = interleavedOrder(1, 3, 0, 1);
    expect(order.map((slot) => slot.index).sort()).toEqual([0, 1, 2]);
    expect(order.every((slot) => slot.cell === 0 && !slot.warmup)).toBe(true);
    expect(interleavedOrder(0, 3, 0, 1)).toEqual([]);
  });
});
