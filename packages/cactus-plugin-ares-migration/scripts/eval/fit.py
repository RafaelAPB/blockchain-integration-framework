#!/usr/bin/env python3
"""A line through points by ordinary least squares, and what an extrapolation
needs beside it.

A point is ``(size, latency)``: the number of entries of a cell of the state
and the median latency of a phase over the measured runs of the cell. The
line is ``latency = fixed cost + cost per entry * size``. Its intercept is
the fixed cost of the phase and its slope the cost per entry.

The fit gives:

* the two coefficients, with their 95 percent intervals by Student's t. An
  interval needs the variance of the residuals, which the fit estimates with
  one degree of freedom more than its two coefficients: three points give a
  line with intervals and two give a line without;
* the interval of the mean response at a size and the prediction interval
  of one new observation at that size. The prediction interval carries the
  variance of a residual and is the wider of the two. A figure at a size
  beyond the measured ones is one observation to come, so it is given with
  the prediction interval and never with the other; ``interval_kind`` says
  which of the two an interval is;
* the residual standard error, R squared, and the points the line rests on;
* the cost per entry of each half of the sizes, with an interval: the
  diagnostic of linearity of extrapolate.py (``halved_slopes``);
* the median of a list of latencies, and a fit that refuses, with an error
  that names the sizes, fewer than three distinct sizes.

The 0.975 quantile of Student's t is computed here, in the closed form its
law has for a whole number of degrees of freedom: the environment of the
evaluation has numpy and no scipy.

Nothing is done at import.
"""

from __future__ import annotations

import functools
import math
from typing import Iterable, NamedTuple, Sequence

import numpy as np

# ---- Student's t --------------------------------------------------------------

# The confidence level of every interval: 95 percent, in two tails of 2.5.
CONFIDENCE = 0.95

HALF_CIRCLE = math.pi / 2.0


def cosine_integral(theta: float, power: int) -> float:
    """The integral from 0 to theta of the cosine to a whole power.

    The integral of the n-th power is the (n − 1)-th power over the sine,
    over n, and (n − 1)/n times the integral of the (n − 2)-th power: the
    reduction that integration by parts gives, from the powers 0 and 1 up.
    """
    if power < 0:
        raise ValueError(
            f"the power of the cosine is whole and from 0 up, and got {power}"
        )
    if power == 0:
        return theta
    sine = math.sin(theta)
    cosine = math.cos(theta)
    # The integrals of the powers two below and one below the next one: the
    # powers 0 and 1 to begin with.
    below = theta
    current = sine
    cosine_to_one_below = cosine
    for order in range(2, power + 1):
        below, current = (
            current,
            cosine_to_one_below * sine / order + (order - 1) / order * below,
        )
        cosine_to_one_below *= cosine
    return current


@functools.lru_cache(maxsize=None)
def half_circle_integral(power: int) -> float:
    """The integral of the cosine to a whole power over the half circle, from 0 to pi/2."""
    return cosine_integral(HALF_CIRCLE, power)


def student_t_cdf(t: float, degrees: int) -> float:
    """The probability that Student's t with that many degrees of freedom is at most t.

    Under ``t = sqrt(degrees) tan(theta)`` the density of the law is the
    cosine to the power (degrees − 1), up to a constant, and the constant
    is fixed by the integral over the half circle. The time grows with the
    degrees: those of a fit are few.
    """
    if degrees < 1:
        raise ValueError(
            f"Student's t needs one degree of freedom at least, and got {degrees}"
        )
    theta = math.atan(t / math.sqrt(degrees))
    power = degrees - 1
    return 0.5 + cosine_integral(theta, power) / (
        2.0 * half_circle_integral(power)
    )


@functools.lru_cache(maxsize=None)
def student_t_quantile(probability: float, degrees: int) -> float:
    """The t that Student's t with that many degrees of freedom is under with the given probability. The interval that holds it is halved until no number lies in it."""
    if not 0.0 < probability < 1.0:
        raise ValueError(
            f"a probability is strictly between 0 and 1, and got {probability}"
        )
    if probability == 0.5:
        return 0.0
    if probability < 0.5:
        return -student_t_quantile(1.0 - probability, degrees)
    low = 0.0
    high = 1.0
    while student_t_cdf(high, degrees) < probability:
        low = high
        high *= 2.0
    while True:
        middle = low + (high - low) / 2.0
        if middle <= low or middle >= high:
            # No number lies between the two ends.
            return middle
        if student_t_cdf(middle, degrees) < probability:
            low = middle
        else:
            high = middle


def t975(degrees: int) -> float:
    """The 0.975 quantile of Student's t, which spans the 95 percent interval of an estimate."""
    return student_t_quantile(1.0 - (1.0 - CONFIDENCE) / 2.0, degrees)


# ---- Intervals ---------------------------------------------------------------

PREDICTION = "prediction"
MEAN_RESPONSE = "mean response"


class Interval(NamedTuple):
    """A 95 percent interval of the latency of a fit at a size, and which of the two it is: ``prediction``, for one new observation, which carries the variance of a residual; or ``mean response``, for the mean of the latency at that size, which does not."""

    low: float
    high: float
    kind: str


def interval_kind(interval: Interval) -> str:
    """Which of the two intervals of a fit at a size one is: ``PREDICTION``, the interval of one new observation, or ``MEAN_RESPONSE``, the interval of the mean response. The first is the wider: to the uncertainty of the line it adds a residual."""
    return interval.kind


# ---- The fit -----------------------------------------------------------------

# An extrapolation is read on cells of three sizes at least: a line through
# two sizes is exact, and says nothing of whether the cost is linear.
MINIMUM_SIZES = 3


class TooFewSizesError(ValueError):
    """A fit was asked on fewer distinct sizes than an extrapolation needs."""


class Fit(NamedTuple):
    """A line fitted by ordinary least squares through points ``(size, latency)``: the fixed cost (the intercept), the cost per entry (the slope), and what their intervals and a prediction need."""

    fixed_cost: float
    cost_per_entry: float
    # None when the fit has no residual degree of freedom to estimate the
    # error variance from: two points give the line and no interval.
    fixed_cost_interval: tuple[float, float] | None
    cost_per_entry_interval: tuple[float, float] | None
    # The points less the two coefficients.
    degrees_of_freedom: int
    residual_standard_error: float | None
    # None when every latency is the same: there is nothing to explain.
    r_squared: float | None
    residual_sum_of_squares: float
    points: int
    mean_size: float
    # The sum of the squares of the sizes about their mean.
    sum_of_squares: float

    def predicted(self, size: float) -> float:
        """The latency of the line at a size."""
        return self.fixed_cost + self.cost_per_entry * size

    def _half_width(self, size: float, residual_variance: float) -> float:
        """Half the width of a 95 percent interval at a size, for a fit that gives one. `residual_variance` is 0 for the mean response, and the error variance for one new observation."""
        # How far the size is from the sizes the line was fitted on: a line
        # turns about the mean of its sizes, and turns the more the further
        # the size is from it.
        leverage = (
            1.0 / self.points + (size - self.mean_size) ** 2 / self.sum_of_squares
        )
        return t975(self.degrees_of_freedom) * math.sqrt(
            residual_variance + self.residual_standard_error**2 * leverage
        )

    def prediction_interval(self, size: float) -> Interval | None:
        """The 95 percent prediction interval at a size: where the latency of one new observation at that size lies. None when the fit gives no interval."""
        if self.residual_standard_error is None:
            return None
        value = self.predicted(size)
        half = self._half_width(size, self.residual_standard_error**2)
        return Interval(value - half, value + half, PREDICTION)

    def mean_interval(self, size: float) -> Interval | None:
        """The 95 percent interval of the mean response at a size: where the mean of the latency at that size lies. Narrower than the prediction interval, and never the interval of a figure beyond the measured sizes. None when the fit gives no interval."""
        if self.residual_standard_error is None:
            return None
        value = self.predicted(size)
        half = self._half_width(size, 0.0)
        return Interval(value - half, value + half, MEAN_RESPONSE)


def fit_line(points: Sequence[tuple[float, float]]) -> Fit:
    """The least squares line through the points ``(size, latency)``.

    An error when the points are fewer than two or are all of one size: no
    line is determined. Two points of two sizes give the line, with no
    interval: there is no residual to estimate the error variance from.
    """
    sizes = np.asarray([size for size, _ in points], dtype=float)
    latencies = np.asarray([latency for _, latency in points], dtype=float)
    count = sizes.size
    distinct = np.unique(sizes).size
    if count < 2 or distinct < 2:
        raise ValueError(
            "a line needs two points of two sizes at least, "
            f"and got {count} points of {distinct} sizes"
        )
    mean_size = float(sizes.mean())
    mean_latency = float(latencies.mean())
    from_mean_size = sizes - mean_size
    from_mean_latency = latencies - mean_latency
    sum_of_squares = float(from_mean_size @ from_mean_size)
    cost_per_entry = float(from_mean_size @ from_mean_latency) / sum_of_squares
    fixed_cost = mean_latency - cost_per_entry * mean_size
    residuals = from_mean_latency - cost_per_entry * from_mean_size
    residual_sum = float(residuals @ residuals)
    total_sum = float(from_mean_latency @ from_mean_latency)
    degrees_of_freedom = count - 2
    if degrees_of_freedom < 1:
        return Fit(
            fixed_cost,
            cost_per_entry,
            None,
            None,
            degrees_of_freedom,
            None,
            None,
            residual_sum,
            count,
            mean_size,
            sum_of_squares,
        )
    variance = residual_sum / degrees_of_freedom
    standard_error = math.sqrt(variance)
    quantile = t975(degrees_of_freedom)
    half_cost_per_entry = quantile * math.sqrt(variance / sum_of_squares)
    half_fixed_cost = quantile * math.sqrt(
        variance * (1.0 / count + mean_size**2 / sum_of_squares)
    )
    # A value below zero is the round-off of a line that explains nothing.
    r_squared = max(0.0, 1.0 - residual_sum / total_sum) if total_sum > 0.0 else None
    return Fit(
        fixed_cost,
        cost_per_entry,
        (fixed_cost - half_fixed_cost, fixed_cost + half_fixed_cost),
        (
            cost_per_entry - half_cost_per_entry,
            cost_per_entry + half_cost_per_entry,
        ),
        degrees_of_freedom,
        standard_error,
        r_squared,
        residual_sum,
        count,
        mean_size,
        sum_of_squares,
    )


def fit_through_sizes(points: Sequence[tuple[float, float]]) -> Fit:
    """The least squares line through the points, for an extrapolation. A fit on fewer than three distinct sizes is refused with an error that names them."""
    sizes = sorted({float(size) for size, _ in points})
    if len(sizes) < MINIMUM_SIZES:
        named = ", ".join(f"{size:g}" for size in sizes)
        raise TooFewSizesError(
            f"a fit needs {MINIMUM_SIZES} distinct sizes at least, "
            f"and the points hold {len(sizes)}"
            + (f" ({named})" if sizes else "")
        )
    return fit_line(points)


def median(values: Iterable[float]) -> float:
    """The median of the values: the middle one of the ordered values, and the mean of the two middle ones when they are an even number. It is the median of the reports (eval-statistics.ts), so that a cell has the same latency here as in its report."""
    ordered = sorted(float(value) for value in values)
    count = len(ordered)
    if count == 0:
        raise ValueError("the median of no value is not defined")
    middle = count // 2
    if count % 2 == 1:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2.0


# ---- The diagnostic of linearity ---------------------------------------------


class Slope(NamedTuple):
    """The cost per entry of a fit on part of the sizes: its value, its 95 percent interval, and the sizes and the points it rests on."""

    value: float
    interval: tuple[float, float] | None
    sizes: tuple[float, ...]
    points: int


class HalfSlopes(NamedTuple):
    """The cost per entry fitted on the points of the smaller half of the sizes and on those of the larger half. A half is None when the sizes are fewer than four: cut in two, they leave a half of one size, and one size has no slope."""

    smaller: Slope | None
    larger: Slope | None


def halved_slopes(points: Sequence[tuple[float, float]]) -> HalfSlopes:
    """The diagnostic of linearity: the cost per entry fitted on the points of the smaller half of the sizes and on those of the larger half, each with its 95 percent interval.

    The sizes are ordered and cut in two, and the larger half takes the
    middle size when they are an odd number. A cost per entry that stays
    within the interval of the other half, from one half to the other, stays
    flat as the cells grow; one that rises from the smaller half to the
    larger grows faster than linearly.

    The interval of a half does not come from the residuals of that half
    alone: the smaller half of the sizes of the first experiment of the
    evaluation holds two cells, whose line leaves no residual. It comes from
    the residuals of the two halves pooled, which is the error variance when
    the growth is linear, with the degrees of freedom of the two half-fits
    together: the points less four. Four points leave none, and the slopes
    then have no interval.
    """
    sizes = sorted({float(size) for size, _ in points})
    if len(sizes) < 4:
        return HalfSlopes(None, None)
    cut = len(sizes) // 2
    smaller_points = [point for point in points if point[0] <= sizes[cut - 1]]
    larger_points = [point for point in points if point[0] >= sizes[cut]]
    smaller_fit = fit_line(smaller_points)
    larger_fit = fit_line(larger_points)
    degrees_of_freedom = (
        smaller_fit.degrees_of_freedom + larger_fit.degrees_of_freedom
    )
    if degrees_of_freedom < 1:
        return HalfSlopes(
            Slope(
                smaller_fit.cost_per_entry,
                None,
                tuple(sizes[:cut]),
                smaller_fit.points,
            ),
            Slope(
                larger_fit.cost_per_entry, None, tuple(sizes[cut:]), larger_fit.points
            ),
        )
    pooled_variance = (
        smaller_fit.residual_sum_of_squares + larger_fit.residual_sum_of_squares
    ) / degrees_of_freedom
    quantile = t975(degrees_of_freedom)

    def slope_of(half_fit: Fit, sizes_of_the_half: tuple[float, ...]) -> Slope:
        half = quantile * math.sqrt(pooled_variance / half_fit.sum_of_squares)
        return Slope(
            half_fit.cost_per_entry,
            (half_fit.cost_per_entry - half, half_fit.cost_per_entry + half),
            sizes_of_the_half,
            half_fit.points,
        )

    return HalfSlopes(
        slope_of(smaller_fit, tuple(sizes[:cut])),
        slope_of(larger_fit, tuple(sizes[cut:])),
    )


class LogLogFit(NamedTuple):
    """Power-law fit ``log10(latency) = intercept + exponent * log10(size)``."""

    intercept: float
    exponent: float
    exponent_interval: tuple[float, float] | None
    r_squared: float | None
    points: int


def fit_loglog(points: Sequence[tuple[float, float]]) -> LogLogFit | None:
    """Fits ``log10(y) = a + b * log10(x)`` across strictly positive points."""
    positive = [
        (math.log10(float(x)), math.log10(float(y)))
        for x, y in points
        if x > 0.0 and y > 0.0
    ]
    distinct = len({x for x, _ in positive})
    if len(positive) < 2 or distinct < 2:
        return None
    line = fit_line(positive)
    return LogLogFit(
        intercept=line.fixed_cost,
        exponent=line.cost_per_entry,
        exponent_interval=line.cost_per_entry_interval,
        r_squared=line.r_squared,
        points=line.points,
    )


class QuadraticFit(NamedTuple):
    """Quadratic curve ``y = a + b * n + c * n^2`` and nested F-test t-statistic."""

    fixed: float
    per_unit: float
    per_unit_squared: float
    rss: float
    term_t: float | None


def fit_quadratic(points: Sequence[tuple[float, float]]) -> QuadraticFit | None:
    """Least-squares quadratic fit ``y = a + b * x + c * x^2``."""
    distinct = len({float(x) for x, _ in points})
    if len(points) < 3 or distinct < 3:
        return None
    xs = np.asarray([float(x) for x, _ in points], dtype=float)
    ys = np.asarray([float(y) for _, y in points], dtype=float)
    vander = np.column_stack([np.ones_like(xs), xs, xs * xs])
    coeffs, _, _, _ = np.linalg.lstsq(vander, ys, rcond=None)
    a, b, c = (float(coeffs[0]), float(coeffs[1]), float(coeffs[2]))
    residuals = ys - (a + b * xs + c * xs * xs)
    rss_quad = float(residuals @ residuals)
    line = fit_line(points)
    df_quad = len(points) - 3
    term_t: float | None = None
    if df_quad >= 1 and rss_quad > 0.0 and line.residual_sum_of_squares >= rss_quad:
        term_t = math.sqrt(
            (line.residual_sum_of_squares - rss_quad) / (rss_quad / df_quad)
        )
    return QuadraticFit(a, b, c, rss_quad, term_t)


class BatchGasFit(NamedTuple):
    """Part E, item 5 batch-size gas fit: ``gas = g0 + g1 * b + g2 * (D - log2(b))``."""

    g0_tx_gas: float
    g1_entry_gas: float
    g2_proof_level_gas: float
    g0_interval: tuple[float, float] | None
    g1_interval: tuple[float, float] | None
    g2_interval: tuple[float, float] | None
    r_squared: float | None
    diminishing_batch_size: int


def fit_batch_gas(
    points: Sequence[tuple[int, float, int]]
) -> BatchGasFit | None:
    """Fits ``gas_per_tx = g0 + g1 * b + g2 * (D - log2(b))`` from ``(b, gas_per_tx, D)``."""
    if len(points) < 3:
        return None
    bs = np.asarray([float(b) for b, _, _ in points], dtype=float)
    ys = np.asarray([float(g) for _, g, _ in points], dtype=float)
    levels = np.asarray(
        [float(d) - math.log2(float(b)) for b, _, d in points], dtype=float
    )
    design = np.column_stack([np.ones_like(bs), bs, levels])
    rank = int(np.linalg.matrix_rank(design))
    if rank < 2:
        return None
    if rank < 3:
        # Collinear proof-level column (e.g. only 2 distinct batch sizes): fit g0 + g1*b with g2=0.
        sub = np.column_stack([np.ones_like(bs), bs])
        coeffs2, _, _, _ = np.linalg.lstsq(sub, ys, rcond=None)
        g0, g1, g2 = float(coeffs2[0]), float(coeffs2[1]), 0.0
        intervals = (None, None, None)
        res = ys - (g0 + g1 * bs)
    else:
        coeffs, _, _, _ = np.linalg.lstsq(design, ys, rcond=None)
        g0, g1, g2 = float(coeffs[0]), float(coeffs[1]), float(coeffs[2])
        res = ys - design @ coeffs
        dof = len(points) - 3
        if dof >= 1:
            sigma2 = float(res @ res) / dof
            cov = sigma2 * np.linalg.pinv(design.T @ design)
            q = t975(dof)
            se = [math.sqrt(max(0.0, float(cov[i, i]))) for i in range(3)]
            intervals = (
                (g0 - q * se[0], g0 + q * se[0]),
                (g1 - q * se[1], g1 + q * se[1]),
                (g2 - q * se[2], g2 + q * se[2]),
            )
        else:
            intervals = (None, None, None)
    tot = float(((ys - ys.mean()) ** 2).sum())
    rss = float(res @ res)
    r2 = max(0.0, 1.0 - rss / tot) if tot > 0.0 else None
    max_d = max(int(d) for _, _, d in points)
    diminishing_b = 1024
    for cand in (1, 2, 4, 8, 16, 32, 64, 128, 256, 512):
        cur = g1 + (g0 + g2 * max(0.0, max_d - math.log2(cand))) / cand
        nxt = g1 + (g0 + g2 * max(0.0, max_d - math.log2(cand * 2))) / (cand * 2)
        if cur > 0 and (cur - nxt) / cur < 0.01:
            diminishing_b = cand
            break
    return BatchGasFit(
        g0_tx_gas=g0,
        g1_entry_gas=g1,
        g2_proof_level_gas=g2,
        g0_interval=intervals[0],
        g1_interval=intervals[1],
        g2_interval=intervals[2],
        r_squared=r2,
        diminishing_batch_size=diminishing_b,
    )


