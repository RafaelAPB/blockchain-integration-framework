#!/usr/bin/env python3
"""Figures of the evaluation campaign, drawn from its CSV tables.

The tables are those that post-process.ts writes under ``csv/`` in a
directory of reports; the figures read runs.csv, calls.csv and
receipts.csv. Each figure is saved as a PDF and as a PNG, with the numbers
it drew in a CSV of the same name beside it (``<figure>.data.csv``), so
that every bar of a figure traces to the table it came from.

The figures:

``fig-latency-by-entries``
    Phase latency against the number of entries (the first experiment),
    one panel per ledger: stacked bars, one per level of migration
    granularity at each number of entries; the line of the throughput on
    the axis at the right; and, on the panel of the local node alone, the
    line of the single-operator baseline.
``fig-gas-per-entry``
    Gas per entry by entry point and by level, against the number of
    entries (the first experiment): one panel per level, stacked bars; what
    the gas costs in USD on the axis at the right; and the claims of the
    users, which a run at packed digest leaves to them, apart over its bar.
``fig-latency-by-committee``
    Latency by phase against the size of the committee (the second
    experiment), a row of three panels per ledger (and per source) that
    has the sweep: the totals as stacked bars; the same per member, with
    the line fitted to them; and the fixed cost and the cost per member
    of each phase, with their 95 percent intervals.
``fig-staging-call``
    The cost of a staging call by level: its duration, one panel per
    ledger, and the gas of its transaction where a ledger meters it.
``fig-verifier``
    The verifier (correctness and accountability) at packed, against the
    number of entries, one series per ledger: its time, verification and
    blame side by side; and the sizes of the artifacts, on a logarithmic
    axis.

A cell of one asset is never pooled with a cell of another (migration
tokens, the SATP oracle): a figure against the number of entries has a row
of panels per asset when the tables hold more than one, and the figure of
the staging call a bar per asset at each level.

Cells with faults are in no figure: a fabricated view (CONFLICTS), an
abort asked for (ABORT_AT) or a fault of the catalogue, which runs.csv
names in its ``fault`` column. Their tables are cells.csv and exit.csv.

Gas is read from the ``node`` rows of the tables alone. Gas is the gas of
the receipts of the target, and only the local EVM node meters it: the
simulated Fabric target reports none, so a table that holds no cell on the
node gives no figure in gas. The cost in USD is the gas at the price of the
table: runs.csv holds a cost in USD beside each of its columns of gas,
which the table computed at the two prices of the evaluation, and the
figure reads their ratio off the table, so that it holds no price of its
own. Latency and the duration of a call are read
from every ledger, each on a panel of its own: a run on the node and a
run on the simulated facades are not two samples of one measurement.

Warm-up runs are never drawn. The rows of runs.csv are the measured runs;
the rows of calls.csv and receipts.csv are kept when their run is a
measured one (``<cell>/run-N``) and not a warm-up (``<cell>/warmup-N``).

The cost of a committee is a line through the medians of a phase, one
point per size of the committee, fitted by ordinary least squares: the
intercept is the fixed cost of the phase and the slope its cost per
member. Each interval is the 95 percent interval of Student's t for the
coefficient; the band around the line per member is the 95 percent
confidence band of the line fitted to the top of the stack.

The style: serif fonts; the palette of Okabe and Ito, which stays legible
to readers with deficient colour vision; no title inside a figure, since
the caption lives in the paper; axis labels with their units. A panel is
told from its sisters by a line in its corner, ``(a) simulated pair``.

From the directory of the package, over the tables that post-process.ts
wrote to the directory of the reports of the repository, with the Python
environment of the campaign (``local/venv`` at the root of the repository):

    yarn eval:plots
"""

from __future__ import annotations

import argparse
import csv
import math
import statistics
import sys
from collections import defaultdict
from pathlib import Path
from typing import Callable, Iterable, NamedTuple, Sequence

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.artist import Artist  # noqa: E402
from matplotlib.lines import Line2D  # noqa: E402
from matplotlib.patches import Patch  # noqa: E402
from matplotlib.ticker import FuncFormatter, NullFormatter  # noqa: E402

Row = dict[str, str]

# ---- Where the tables and the figures are ------------------------------------

# scripts/eval/plots.py: the root of the repository is four directories above.
REPOSITORY_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_CSV_DIR = REPOSITORY_ROOT / "local" / "reports" / "eval" / "csv"
DEFAULT_OUT_DIR = REPOSITORY_ROOT / "local" / "reports" / "eval" / "figures"

RUNS_TABLE = "runs.csv"
CALLS_TABLE = "calls.csv"
RECEIPTS_TABLE = "receipts.csv"

# ---- The style ---------------------------------------------------------------

# A column of an IEEE two-column page, and the whole width of its text.
COLUMN_INCHES = 3.5
DOUBLE_COLUMN_INCHES = 7.16
PANEL_INCHES = 2.3

# The palette of Okabe and Ito (Color Universal Design). Vermilion is left
# out: the paper reserves red for what is Byzantine or unsound.
BLUE = "#0072B2"
SKY = "#56B4E9"
GREEN = "#009E73"
ORANGE = "#E69F00"
YELLOW = "#F0E442"
PURPLE = "#CC79A7"
GREY = "#BFBFBF"
LIGHT = "#E6E6E6"
EDGE = "#333333"

# Times first: it is the face of the body of the paper (IEEEtran); the
# others are its free equivalents, and DejaVu Serif ships with matplotlib.
SERIF = [
    "Times New Roman",
    "Nimbus Roman",
    "Nimbus Roman No9 L",
    "STIX Two Text",
    "STIXGeneral",
    "Liberation Serif",
    "DejaVu Serif",
]

STYLE = {
    "font.family": "serif",
    "font.serif": SERIF,
    "mathtext.fontset": "stix",
    "font.size": 8,
    "axes.labelsize": 8,
    "xtick.labelsize": 7,
    "ytick.labelsize": 7,
    "legend.fontsize": 7,
    "axes.linewidth": 0.6,
    "xtick.major.width": 0.6,
    "ytick.major.width": 0.6,
    "xtick.minor.width": 0.4,
    "ytick.minor.width": 0.4,
    "xtick.major.size": 2.5,
    "ytick.major.size": 2.5,
    "axes.grid": True,
    "grid.linewidth": 0.4,
    "grid.alpha": 0.35,
    "axes.axisbelow": True,
    "legend.frameon": False,
    # The text of a PDF stays text, so that the figure can be edited later.
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
}

# The thickness of a band of a stacked bar and of the edge of every bar.
BAR_EDGE = {"edgecolor": EDGE, "linewidth": 0.4}

# A figure is saved at exactly the size it was drawn at, a column or the
# whole width of the text: cropped to what it holds, it would come out
# narrower, and the paper, scaling it back to that width, would enlarge
# its type.
LAYOUT = "constrained"
SAVE = {"bbox_inches": None}

# ---- The names of the campaign ----------------------------------------------

LEDGER_ORDER = ["simulated", "node"]
LEDGER_LABEL = {"simulated": "simulated pair", "node": "local node"}

LEVEL_ORDER = ["packed", "digest", "packed-digest"]
LEVEL_LABEL = {
    "packed": "packed",
    "digest": "digest",
    "packed-digest": "packed digest",
}
LEVEL_COLOUR = {"packed": BLUE, "digest": ORANGE, "packed-digest": GREEN}

# The assets the source of a cell can hold, the token first. A cell of one
# asset is never pooled with a cell of another: what an entry is differs,
# a balance from a record. A figure with both has a row of panels, or a bar
# at each level, per asset.
ASSET_ORDER = ["token", "oracle"]
ASSET_LABEL = {"token": "migration tokens", "oracle": "SATP oracle"}
# The asset tells a bar from that of another asset by its hatch.
ASSET_HATCH = {"token": None, "oracle": "////"}


def assets_in(keys: Iterable[tuple]) -> list[str]:
    """The assets among keys whose first element is an asset, the token first and the others by name."""
    names = {key[0] for key in keys}
    return [asset for asset in ASSET_ORDER if asset in names] + sorted(
        names - set(ASSET_ORDER)
    )


def asset_label(asset: str) -> str:
    return ASSET_LABEL.get(asset, asset)


# The hatch that tells a band from another of the same colour: the claims
# of the users from the run they belong to, and the blame of the verifier
# from its verification.
HATCH = "//////"


class Series(NamedTuple):
    """One stacked band of a figure: the column of runs.csv it is read from, its name in the legend, its colour, and the hatch that tells it from a band of the same colour."""

    column: str
    label: str
    colour: str
    hatch: str | None = None


# The entry points of the escrow, in the order the protocol calls them.
# Stage and stageBatch are one step, staging, in its two forms (one entry
# per transaction at packed, one block at digest and packed digest): one
# band, one colour. A run reaches one of the two, by its level. The claim
# is not among them: the claims of the users are made after a committed
# run at packed digest, apart from its costs, and are drawn apart.
GAS_SERIES = [
    Series("gasPrepare", "Prepare", SKY),
    Series("gasStage", "Staging", BLUE),
    Series("gasStageBatch", "Staging", BLUE),
    Series("gasApprove", "Approve", ORANGE),
    Series("gasCommit", "Commit", PURPLE),
]

# The claims of the users at packed digest, which the driver makes after a
# committed run, outside the timed window of the run: one band of its own
# over the bar of the run, apart from it, under a hatch.
CLAIMS_SERIES = Series("claimGasTotal", "Claims after the run", GREEN, HATCH)

# The space between the top of the bar of a run and the band of its claims,
# as a share of the axis: the claims are a cost apart, and the bar must
# not read as one stack with them.
CLAIM_GAP_SHARE = 0.035

# The share of the axis at which the tallest bar ends, its claims with it:
# above it stays the room for the tag of a panel, which a bar must not
# reach.
GAS_HEADROOM = 0.88

# The phases of a run, from the bottom of a bar to its top. The endorsement
# of the view (c*) and that of the plan (d*) are two rounds of one phase.
ENDORSEMENTS = "endorse"
PHASES = [
    Series("agreeMs", "Agreement", GREY),
    Series("extractMs", "Extraction", BLUE),
    Series("consolidateMs", "Consolidation", SKY),
    Series(ENDORSEMENTS, "Endorsements", ORANGE),
    Series("stageMs", "Staging", GREEN),
    Series("approveMs", "Approvals", YELLOW),
    Series("commitMs", "Commit", PURPLE),
    Series("migrationOtherMs", "Other", LIGHT),
]

STAGING_METHODS = ("stage", "stageBatch")

# ---- The verifier ------------------------------------------------------------

# What the verifier costs: its two functions, timed once each in a run.
VERIFIER_TIMES = [
    ("judgeVerificationMs", "verification"),
    ("judgeBlameMs", "blame"),
]

# What a run leaves behind, in bytes: the accepted views as JSON, the
# inclusion proofs of their entries (their average per entry), and the
# evidence bundle the verifier reads.
ARTIFACTS = [
    ("viewJsonBytes", "views as JSON", "o"),
    ("perKeyProofBytesAvg", "per-key proofs, their average", "s"),
    ("evidenceJsonBytes", "evidence bundle", "^"),
]

# The ledger tells a series by its colour; the blame of the verifier is
# told from its verification by a hatch, an artifact by its marker, and the
# line of the node from that of the simulated pair by its dashes.
LEDGER_COLOUR = {"simulated": BLUE, "node": ORANGE}
LEDGER_LINE = {"simulated": "-", "node": "--"}

# The level of migration granularity tells a bar from that of another level
# at the same number of entries by its hatch; the default level has none.
LEVEL_HATCH = {"packed": None, "digest": "////", "packed-digest": "xxxx"}
# The default level, whose throughput and baseline the figure against the
# number of entries draws: one line each.
DEFAULT_LEVEL = "packed"

# A group of bars at one number of entries spans this factor on the
# logarithmic axis, from the number divided by its square root to the
# number multiplied by it; the numbers of entries of the campaign are ten
# apart, so two groups never touch.
ENTRY_GROUP_FACTOR = 3.0

# The throughput is a line of diamonds, and the single-operator baseline a
# dashed line of squares, both dark against the colours of the phases.
THROUGHPUT_STYLE = {"color": "black", "linestyle": "-", "marker": "D"}
BASELINE_STYLE = {"color": "#7F7F7F", "linestyle": "--", "marker": "s"}
FIT_STYLE = {"color": "black", "linestyle": "-", "linewidth": 0.8}

# ---- The cost of a committee --------------------------------------------------

# The 0.975 quantile of Student's t by its degrees of freedom, from 1 to
# 30, for the 95 percent intervals of the costs of a committee. Beyond the
# table it is within 0.08 of that of the normal law.
T975 = (
    None,
    12.706,
    4.303,
    3.182,
    2.776,
    2.571,
    2.447,
    2.365,
    2.306,
    2.262,
    2.228,
    2.201,
    2.179,
    2.160,
    2.145,
    2.131,
    2.120,
    2.110,
    2.101,
    2.093,
    2.086,
    2.080,
    2.074,
    2.069,
    2.064,
    2.060,
    2.056,
    2.052,
    2.048,
    2.045,
    2.042,
)


def t975(degrees: int) -> float:
    """The 0.975 quantile of Student's t for that number of degrees of freedom."""
    return T975[degrees] if 0 < degrees < len(T975) else 1.96


class Fit(NamedTuple):
    """A line fitted by ordinary least squares to one point per size of a committee: the fixed cost (the intercept), the cost per member (the slope), and what their 95 percent intervals and the confidence band of the line need."""

    fixed: float
    per_member: float
    fixed_interval: tuple[float, float] | None
    per_member_interval: tuple[float, float] | None
    # The standard error of the estimate; None when the fit has no degrees
    # of freedom to estimate it from, and so no interval.
    standard_error: float | None
    mean_size: float
    sum_of_squares: float
    sizes: int

    def half_band(self, size: float) -> float | None:
        """Half the width of the 95 percent confidence band of the line at a size of the committee; None when the fit gives no interval."""
        if self.standard_error is None:
            return None
        return (
            t975(self.sizes - 2)
            * self.standard_error
            * math.sqrt(
                1 / self.sizes + (size - self.mean_size) ** 2 / self.sum_of_squares
            )
        )


def fit_line(points: Sequence[tuple[float, float]]) -> Fit | None:
    """The least squares line through the points ``(size, latency)``; None through fewer than two, or through sizes that are all one.

    An interval needs the variance of the residuals, which needs one degree
    of freedom more than the two coefficients: two points give the line and
    no interval.
    """
    count = len(points)
    if count < 2:
        return None
    mean_size = sum(size for size, _ in points) / count
    mean_latency = sum(latency for _, latency in points) / count
    sum_of_squares = sum((size - mean_size) ** 2 for size, _ in points)
    if sum_of_squares == 0:
        return None
    per_member = (
        sum((size - mean_size) * (latency - mean_latency) for size, latency in points)
        / sum_of_squares
    )
    fixed = mean_latency - per_member * mean_size
    if count < 3:
        return Fit(fixed, per_member, None, None, None, mean_size, sum_of_squares, count)
    residuals = [latency - (fixed + per_member * size) for size, latency in points]
    variance = sum(residual * residual for residual in residuals) / (count - 2)
    standard_error = math.sqrt(variance)
    quantile = t975(count - 2)
    half_per_member = quantile * math.sqrt(variance / sum_of_squares)
    half_fixed = quantile * math.sqrt(
        variance * (1 / count + mean_size**2 / sum_of_squares)
    )
    return Fit(
        fixed,
        per_member,
        (fixed - half_fixed, fixed + half_fixed),
        (per_member - half_per_member, per_member + half_per_member),
        standard_error,
        mean_size,
        sum_of_squares,
        count,
    )

# The bars of a group of the time of the verifier, one per ledger and per
# function of the verifier, span this factor around their number of entries
# on the logarithmic axis: from that number divided by its square root to
# that number multiplied by it.
BAR_GROUP_FACTOR = 2.75

# ---- Reading the tables ------------------------------------------------------


def read_rows(path: Path) -> list[Row]:
    """The rows of a CSV table, each by the name of its column; none when the file is not there."""
    if not path.is_file():
        return []
    with path.open(newline="", encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


def number(text: str | None) -> float | None:
    """A cell as a number; None for an empty cell or one that holds no number."""
    if text is None or text == "":
        return None
    try:
        return float(text)
    except ValueError:
        return None


def is_measured(run: str) -> bool:
    """Whether a run is a measured one: the reporter names a warm-up `<cell>/warmup-N` and a measured run `<cell>/run-N`."""
    return run.rsplit("/", 1)[-1].startswith("run-")


def committed_measured(runs: Iterable[Row]) -> list[Row]:
    """The rows a figure draws: the committed measured runs of the cells without a fault (no fabricated view, no fault of the catalogue, no abort asked for).

    A cell with faults is measured for how its runs exit, which is a table
    in the paper (exit.csv) and no figure.
    """
    return [
        run
        for run in runs
        if run["status"] == "committed"
        and is_measured(run["run"])
        and run["conflicts"] in ("", "0")
        and not run["fault"]
        and not run["abortAt"]
    ]


def level_of(run: Row) -> str:
    return run["migrationGranularity"] or "packed"


def grouped(
    rows: Iterable[Row], key: Callable[[Row], tuple]
) -> dict[tuple, list[Row]]:
    """The rows under the key of each."""
    by: dict[tuple, list[Row]] = defaultdict(list)
    for row in rows:
        by[key(row)].append(row)
    return by


# ---- Statistics, as the reports compute them (eval-statistics.ts) ------------


def median(values: Sequence[float]) -> float:
    return statistics.median(values)


def percentile_nearest_rank(values: Sequence[float], p: float) -> float:
    """The p-th percentile by nearest rank: the value at rank ceil(p * n) of the ascending values."""
    ordered = sorted(values)
    rank = min(len(ordered), max(1, math.ceil(p * len(ordered))))
    return ordered[rank - 1]


def median_interval(
    values: Sequence[float], level: float = 0.95
) -> tuple[float, float, float] | None:
    """The narrowest interval of the median, among those of two order statistics, whose coverage reaches the level.

    The k-th and the (n + 1 - k)-th smallest values for the largest k whose
    coverage reaches the level; the coverage is that of the sign test,
    1 - 2 P(X <= k - 1) with X binomial of n and one half. None when even
    the whole range falls short of the level, as it does under six runs.
    """
    ordered = sorted(values)
    n = len(ordered)
    best = None
    for k in range(1, (n + 1) // 2 + 1):
        coverage = 1.0 - 2.0 * sum(math.comb(n, i) for i in range(k)) / 2**n
        if coverage < level:
            break
        best = (ordered[k - 1], ordered[n - k], coverage)
    return best


# ---- Drawing -----------------------------------------------------------------


def tag(axes: plt.Axes, index: int, text: str) -> None:
    """Names a panel in the corner of its axes, `(a) simulated pair`: a figure carries no title, and this is how panels are told apart."""
    axes.text(
        0.04,
        0.95,
        f"({chr(ord('a') + index)}) {text}",
        transform=axes.transAxes,
        ha="left",
        va="top",
        fontsize=7,
    )


def figure_legend(
    figure: plt.Figure, handles: Sequence[Artist], columns: int
) -> None:
    """One legend of the figure, in rows of the given number of columns above the panels: outside the axes, it covers no bar."""
    figure.legend(
        handles=list(handles),
        # Outside the canvas, above the panels: the layout of the figure
        # makes room for it, and it covers no bar.
        loc="outside upper center",
        ncol=min(len(handles), columns),
        borderaxespad=0.0,
        borderpad=0.0,
        columnspacing=1.4,
        handlelength=1.5,
        handletextpad=0.5,
    )


def legend_of(figure: plt.Figure, series: Sequence[Series], columns: int) -> None:
    """The legend of stacked bands. Two bands of one name (staging, in its two forms) are one entry."""
    labels: list[str] = []
    handles: list[Patch] = []
    for band in series:
        if band.label in labels:
            continue
        labels.append(band.label)
        handles.append(
            Patch(
                facecolor=band.colour,
                hatch=band.hatch,
                label=band.label,
                **BAR_EDGE,
            )
        )
    figure_legend(figure, handles, columns)


def write_data(path: Path, header: Sequence[str], rows: Sequence[Sequence[object]]) -> None:
    """The numbers a figure drew, as a CSV beside it."""
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(header)
        writer.writerows(rows)


def save(figure: plt.Figure, out_dir: Path, name: str, dpi: int) -> list[Path]:
    paths = [out_dir / f"{name}.pdf", out_dir / f"{name}.png"]
    figure.savefig(paths[0], **SAVE)
    figure.savefig(paths[1], dpi=dpi, **SAVE)
    plt.close(figure)
    return paths


def figure_width(panels: int) -> float:
    return DOUBLE_COLUMN_INCHES if panels > 1 else COLUMN_INCHES


def sweep_committee(runs: Sequence[Row]) -> tuple[str, str] | None:
    """The committee of the experiment on the number of entries: the one whose cells span the most numbers of entries, as (size, quorum); none without a run.

    The second experiment varies the committee at one number of entries
    alone, so its cells are told from those of the first by this rule
    without the script knowing the committee of the campaign; none of them
    is drawn against the number of entries.
    """
    spans: dict[tuple[str, str], set[int]] = defaultdict(set)
    for run in committed_measured(runs):
        entries = number(run["keyCount"])
        if entries:
            spans[(run["committeeSize"], run["quorumSize"])].add(int(entries))
    if not spans:
        return None
    return min(spans, key=lambda committee: (-len(spans[committee]), int(committee[0])))


# ---- Latency by phase ---------------------------------------------------------


def phase_ms(run: Row, phase: str) -> float:
    """The latency of one phase of a run, in milliseconds."""
    if phase == ENDORSEMENTS:
        return (number(run["endorseCStarMs"]) or 0.0) + (
            number(run["endorseDStarMs"]) or 0.0
        )
    return number(run[phase]) or 0.0


def phase_medians(rows: Sequence[Row]) -> dict[str, float]:
    """The median latency of each phase over the runs, by the column of runs.csv it is read from; the two endorsements are one phase."""
    return {
        phase.column: median([phase_ms(run, phase.column) for run in rows])
        for phase in PHASES
    }


def column_median(rows: Sequence[Row], column: str) -> tuple[float | None, int]:
    """The median of a column of runs.csv over the runs that hold a number in it, and how many they are; a column no run holds gives None."""
    values = [
        value
        for value in (number(run[column]) for run in rows)
        if value is not None
    ]
    return (median(values) if values else None), len(values)


def stack_phases(
    axes: plt.Axes, position: float, width: float, medians: dict[str, float], **style
) -> float:
    """Stacks the phases as one bar at the position, each band as high as its median; returns the top of the stack."""
    bottom = 0.0
    for phase in PHASES:
        height = medians[phase.column]
        axes.bar(
            position,
            height,
            bottom=bottom,
            width=width,
            color=phase.colour,
            **style,
            **BAR_EDGE,
        )
        bottom += height
    return bottom


def whisker(axes: plt.Axes, position: float, total: float, interval: tuple[float, float, float]) -> None:
    """The whisker of a stacked bar: the median of the runs end to end, and the interval of that median."""
    low, high, _ = interval
    axes.errorbar(
        [position],
        [total],
        yerr=[[total - low], [high - total]],
        color="black",
        capsize=2,
        elinewidth=0.7,
        capthick=0.7,
    )


def latency_by_entries(
    runs: Sequence[Row], committee: tuple[str, str]
) -> dict[tuple[str, str, str, int], list[Row]]:
    """The committed measured runs of the cells of that committee, by (asset, ledger, level, entries)."""
    cells: dict[tuple[str, str, str, int], list[Row]] = defaultdict(list)
    for run in committed_measured(runs):
        if (run["committeeSize"], run["quorumSize"]) != committee:
            continue
        entries = number(run["keyCount"])
        if not entries:
            continue
        cells[(run["asset"], run["ledger"], level_of(run), int(entries))].append(run)
    return cells


def figure_latency_by_entries(
    runs: Sequence[Row], out_dir: Path, dpi: int
) -> list[Path]:
    """Phase latency against the number of entries, one panel per ledger (and per asset): stacked bars, the levels side by side at each number of entries, the throughput as a line on the axis at the right, and the baseline of the single operator as a line on the panel of the local node."""
    committee = sweep_committee(runs)
    cells = latency_by_entries(runs, committee) if committee is not None else {}
    if not cells:
        print(
            "fig-latency-by-entries: not drawn, the tables hold no measured run without a fault"
        )
        return []
    assets = assets_in(cells)
    ledgers = [
        ledger for ledger in LEDGER_ORDER if any(key[1] == ledger for key in cells)
    ]
    # A row of panels is one asset, and its numbers of entries are its own:
    # what an entry is differs from one asset to another.
    sizes_of = {
        asset: sorted({key[3] for key in cells if key[0] == asset}) for asset in assets
    }
    # The axis of the throughput is one for the panels of a row: the rates of
    # two ledgers are read against the same scale, as the latencies are.
    top_rate_of = {
        asset: max(
            (
                column_median(rows, "keysPerSecond")[0] or 0.0
                for key, rows in cells.items()
                if key[0] == asset and key[2] == DEFAULT_LEVEL
            ),
            default=0.0,
        )
        for asset in assets
    }
    levels = [level for level in LEVEL_ORDER if any(key[2] == level for key in cells)]
    # The axis is logarithmic, so a group of bars is a factor wide: the bars
    # of the levels at one number of entries lie side by side from the left
    # of that number to its right, each the same factor from the next.
    slot_factor = ENTRY_GROUP_FACTOR ** (1 / len(levels))
    figure, grid = plt.subplots(
        len(assets),
        len(ledgers),
        figsize=(figure_width(len(ledgers)), PANEL_INCHES * len(assets)),
        squeeze=False,
        layout=LAYOUT,
    )

    data: list[list[object]] = []

    def note(
        kind: str,
        asset: str,
        ledger: str,
        level: str,
        entries: int,
        measure: str,
        value: float,
        low: object = "",
        high: object = "",
        count: int = 0,
    ) -> None:
        """One row of the data file: what was drawn, under the keys it was pooled by."""
        data.append(
            [kind, asset, *committee, ledger, level, entries, measure, value, low, high, count]
        )

    handles: list[Artist] = []
    throughput_drawn = False
    baseline_drawn = False
    index = 0
    for asset_index, asset in enumerate(assets):
        sizes = sizes_of[asset]
        for ledger_index, ledger in enumerate(ledgers):
            if not any(key[0] == asset and key[1] == ledger for key in cells):
                # A ledger without a cell of this asset has no panel: an axis
                # with nothing to draw has no scale to read.
                grid[asset_index][ledger_index].set_visible(False)
                continue
            axes = grid[asset_index][ledger_index]
            top = 0.0
            throughput: list[tuple[float, float]] = []
            baseline: list[tuple[float, float]] = []
            for entries in sizes:
                for slot, level in enumerate(levels):
                    rows = cells.get((asset, ledger, level, entries))
                    if not rows:
                        continue
                    left = entries * slot_factor ** (slot - len(levels) / 2)
                    width = left * (slot_factor - 1) * 0.92
                    medians = phase_medians(rows)
                    stack_phases(
                        axes,
                        left,
                        width,
                        medians,
                        align="edge",
                        hatch=LEVEL_HATCH.get(level),
                    )
                    top = max(top, sum(medians.values()))
                    count = len(rows)
                    for phase in PHASES:
                        note(
                            "phase",
                            asset,
                            ledger,
                            level,
                            entries,
                            phase.label,
                            medians[phase.column],
                            count=count,
                        )
                    # The bar is the median of each phase; the whisker is the
                    # interval of the median of the run end to end.
                    totals = [number(run["totalMs"]) or 0.0 for run in rows]
                    total = median(totals)
                    interval = median_interval(totals)
                    low, high = ("", "") if interval is None else interval[:2]
                    if interval is not None:
                        whisker(axes, left + width / 2, total, interval)
                        top = max(top, interval[1])
                    note(
                        "total",
                        asset,
                        ledger,
                        level,
                        entries,
                        "total",
                        total,
                        low,
                        high,
                        count,
                    )
                    if level != DEFAULT_LEVEL:
                        continue
                    # The throughput and the baseline are one line each, at
                    # the default level: every run has its throughput, and a
                    # baseline only a run on the local node, after a commit.
                    keys_per_second, keys_count = column_median(rows, "keysPerSecond")
                    if keys_per_second is not None:
                        throughput.append((entries, keys_per_second))
                        throughput_drawn = True
                        note(
                            "throughput",
                            asset,
                            ledger,
                            level,
                            entries,
                            "throughput",
                            keys_per_second,
                            count=keys_count,
                        )
                    baseline_ms, baseline_count = column_median(
                        rows, "baselineLatencyMs"
                    )
                    if baseline_ms is not None:
                        baseline.append((entries, baseline_ms))
                        baseline_drawn = True
                        top = max(top, baseline_ms)
                        note(
                            "baseline",
                            asset,
                            ledger,
                            level,
                            entries,
                            "baseline",
                            baseline_ms,
                            count=baseline_count,
                        )
            axes.set_xscale("log")
            axes.set_xticks(sizes, [f"{size:,}" for size in sizes])
            # The numbers of entries are the ticks, and nothing else is: on
            # an axis shorter than a decade, as a row of one number is, the
            # logarithmic axis would label its minor ticks too.
            axes.xaxis.set_minor_formatter(NullFormatter())
            axes.set_xlim(
                sizes[0] / ENTRY_GROUP_FACTOR**0.55,
                sizes[-1] * ENTRY_GROUP_FACTOR**0.55,
            )
            axes.set_ylim(0, top * 1.15)
            axes.set_xlabel("Number of entries")
            if ledger_index == 0:
                axes.set_ylabel("Latency (ms)")
            name = LEDGER_LABEL[ledger]
            if len(assets) > 1:
                name = f"{asset_label(asset)}, {name}"
            tag(axes, index, name)
            index += 1
            if baseline:
                # The baseline is a latency: it shares the axis of the bars.
                axes.plot(
                    [size for size, _ in baseline],
                    [ms for _, ms in baseline],
                    markersize=3,
                    markeredgecolor=EDGE,
                    markeredgewidth=0.4,
                    **BASELINE_STYLE,
                )
            # The throughput has its axis, at the right of the panel, from
            # zero to the top of the row, so that the panels of a row share
            # one scale; the panels but the last keep their right side free
            # for the next one, and read against the axis of the last.
            throughput_axes = axes.twinx()
            throughput_axes.grid(False)
            if throughput:
                throughput_axes.plot(
                    [size for size, _ in throughput],
                    [rate for _, rate in throughput],
                    markersize=3,
                    markeredgecolor=EDGE,
                    markeredgewidth=0.4,
                    **THROUGHPUT_STYLE,
                )
            if top_rate_of[asset] > 0:
                throughput_axes.set_ylim(0, top_rate_of[asset] * 1.1)
            if ledger_index == len(ledgers) - 1:
                throughput_axes.set_ylabel("Throughput (entries/s)")
            else:
                throughput_axes.tick_params(right=False, labelright=False)

    for phase in PHASES:
        handles.append(Patch(facecolor=phase.colour, label=phase.label, **BAR_EDGE))
    if len(levels) > 1:
        # With one level there is nothing to tell the bars of: the legend
        # names the phases alone.
        handles += [
            Patch(
                facecolor=LIGHT,
                hatch=LEVEL_HATCH.get(level),
                label=LEVEL_LABEL[level],
                **BAR_EDGE,
            )
            for level in levels
        ]
    if throughput_drawn:
        handles.append(
            Line2D(
                [],
                [],
                markersize=3,
                markeredgecolor=EDGE,
                label="throughput (right axis)",
                **THROUGHPUT_STYLE,
            )
        )
    if baseline_drawn:
        handles.append(
            Line2D(
                [],
                [],
                markersize=3,
                markeredgecolor=EDGE,
                label="single-operator baseline",
                **BASELINE_STYLE,
            )
        )
    figure_legend(figure, handles, 7)
    paths = save(figure, out_dir, "fig-latency-by-entries", dpi)
    write_data(
        out_dir / "fig-latency-by-entries.data.csv",
        [
            "kind",
            "asset",
            "committeeSize",
            "quorumSize",
            "ledger",
            "level",
            "entries",
            "measure",
            "msMedian",
            "low",
            "high",
            "runs",
        ],
        data,
    )
    return paths


# ---- Gas per entry (the first experiment) ------------------------------------


def usd_per_gas(runs: Sequence[Row]) -> float | None:
    """What one gas costs in USD in the table: the ratio of the column of the cost in USD to the column of the gas, over the rows that have both.

    The table computes the cost at two prices of the evaluation and the
    figure holds no price of its own: it takes the ratio off the table, so
    that its axis in USD says the price the table was written at. None for
    a table written before it held a cost in USD. A table whose rows
    disagree is an error: one axis would misstate the rows of another
    price.
    """
    ratios = {
        usd / gas
        for run in runs
        if (gas := number(run.get("targetGasTotal"))) is not None
        and gas > 0
        and (usd := number(run.get("targetGasTotalUsd"))) is not None
    }
    if not ratios:
        return None
    low, high = min(ratios), max(ratios)
    # The table rounds the cost to twelve significant digits: two ratios
    # are one price when they agree to nine.
    if high - low > 1e-9 * high:
        raise ValueError(
            "plots.py: runs.csv holds more than one price of a gas in USD; "
            "write the tables again, at one price"
        )
    return low


def usd_text(gas: float, usd: float | None) -> str:
    """What a gas costs in USD, to six significant digits; empty when the table holds no price."""
    return "" if usd is None else f"{gas * usd:.6g}"


def gas_per_entry(
    runs: Sequence[Row], committee: tuple[str, str]
) -> dict[tuple[str, str, int], dict[str, list[float]]]:
    """The gas of a run per entry, by entry point, over the cells of that committee: (asset, level, entries) -> column of the entry point -> one value per run. The claims of the users are one column of their own, for the runs at packed digest that made them. The node alone meters gas."""
    cells: dict[tuple[str, str, int], dict[str, list[float]]] = defaultdict(
        lambda: defaultdict(list)
    )
    for run in committed_measured(runs):
        if run["ledger"] != "node":
            continue
        if (run["committeeSize"], run["quorumSize"]) != committee:
            continue
        entries = number(run["keyCount"])
        if not entries:
            continue
        key = (run["asset"], level_of(run), int(entries))
        for band in GAS_SERIES:
            gas = number(run[band.column])
            if gas:
                cells[key][band.column].append(gas / entries)
        # A run of another level than packed digest claims nothing.
        claims = number(run.get("claimGasTotal"))
        if claims and number(run.get("claimCount")):
            cells[key][CLAIMS_SERIES.column].append(claims / entries)
    return cells


def figure_gas_per_entry(runs: Sequence[Row], out_dir: Path, dpi: int) -> list[Path]:
    """Gas per entry by entry point and by level, against the number of entries: a row of panels per asset, one panel per level in a row, stacked bars; the claims of the users apart over the bar of a run at packed digest; what the gas costs in USD on the axis at the right of a row."""
    committee = sweep_committee(runs)
    cells = gas_per_entry(runs, committee) if committee is not None else {}
    if not cells:
        print(
            "fig-gas-per-entry: not drawn, the tables hold no measured run on the node"
        )
        return []
    sizes = sorted({key[2] for key in cells})
    levels = [level for level in LEVEL_ORDER if any(key[1] == level for key in cells)]
    bands = [
        band
        for band in GAS_SERIES
        if any(cell.get(band.column) for cell in cells.values())
    ]
    claims_drawn = any(cell.get(CLAIMS_SERIES.column) for cell in cells.values())
    usd = usd_per_gas(runs)

    # Every bar is laid out before any is drawn: the gap that sets the
    # claims apart from the bar of its run is a share of the axis, and the
    # axis is known once every bar is.
    layout: dict[tuple[str, str, int], tuple[list[tuple[Series, float, int]], float | None, int]] = {}
    top = 0.0
    for (asset, level, entries), cell in cells.items():
        stack = [
            (band, median(cell[band.column]), len(cell[band.column]))
            for band in bands
            if band.column in cell
        ]
        claimed = cell.get(CLAIMS_SERIES.column)
        claims = median(claimed) if claimed else None
        layout[(asset, level, entries)] = (stack, claims, len(claimed or []))
        top = max(top, sum(height for _, height, _ in stack) + (claims or 0.0))
    # The axis ends where the tallest band, the claims of its run over it,
    # ends at the headroom; the gap is a share of the axis, as every band
    # is laid out against the same axis.
    limit = top / (GAS_HEADROOM - CLAIM_GAP_SHARE)
    gap = limit * CLAIM_GAP_SHARE

    figure, grid = plt.subplots(
        len(assets_in(cells)),
        len(levels),
        figsize=(figure_width(len(levels)), PANEL_INCHES * len(assets_in(cells))),
        sharey=True,
        squeeze=False,
        layout=LAYOUT,
    )
    data: list[list[object]] = []
    drawn = 0
    # The last panel drawn in a row, which carries the axis in USD.
    last_drawn: dict[int, plt.Axes] = {}
    for asset_index, asset in enumerate(assets_in(cells)):
        for level_index, level in enumerate(levels):
            axes = grid[asset_index][level_index]
            if not any(key[:2] == (asset, level) for key in cells):
                # An asset without a cell at that level has no panel.
                axes.axis("off")
                continue
            last_drawn[asset_index] = axes
            for entries in sizes:
                laid = layout.get((asset, level, entries))
                if laid is None:
                    continue
                stack, claims, claiming = laid
                bottom = 0.0
                for band, height, count in stack:
                    axes.bar(
                        entries,
                        height,
                        bottom=bottom,
                        width=entries * 0.55,
                        color=band.colour,
                        **BAR_EDGE,
                    )
                    data.append(
                        [
                            asset,
                            *committee,
                            level,
                            entries,
                            band.label,
                            height,
                            usd_text(height, usd),
                            count,
                        ]
                    )
                    bottom += height
                if claims is not None:
                    axes.bar(
                        entries,
                        claims,
                        bottom=bottom + gap,
                        width=entries * 0.55,
                        color=CLAIMS_SERIES.colour,
                        hatch=CLAIMS_SERIES.hatch,
                        **BAR_EDGE,
                    )
                    data.append(
                        [
                            asset,
                            *committee,
                            level,
                            entries,
                            CLAIMS_SERIES.label,
                            claims,
                            usd_text(claims, usd),
                            claiming,
                        ]
                    )
            axes.set_xscale("log")
            axes.set_xticks(sizes, [f"{size:,}" for size in sizes])
            # The minor ticks of a narrow range carry labels of their own,
            # which crowd the sizes.
            axes.xaxis.set_minor_formatter(NullFormatter())
            axes.set_xlim(sizes[0] / 10**0.5, sizes[-1] * 10**0.5)
            axes.set_xlabel("Number of entries")
            tag(
                axes,
                drawn,
                f"{asset_label(asset)}, {LEVEL_LABEL[level]}"
                if len(assets_in(cells)) > 1
                else LEVEL_LABEL[level],
            )
            if drawn == 0:
                axes.set_ylabel("Gas per entry (gas)")
            drawn += 1
    for row in grid:
        for axes in row:
            axes.set_ylim(0, limit)
    if usd is not None:
        # A tick of the axis in gas is a tick of the axis in USD at the
        # same height: the two axes are read off one bar alike.
        for axes in last_drawn.values():
            price = axes.twinx()
            price.set_ylim(0, limit * usd)
            price.set_yticks([tick * usd for tick in axes.get_yticks()])
            price.yaxis.set_major_formatter(
                FuncFormatter(lambda value, _: f"{value:.3g}")
            )
            price.set_ylabel("Cost per entry (USD)")
    legend_of(figure, bands + ([CLAIMS_SERIES] if claims_drawn else []), len(bands) + 1)
    paths = save(figure, out_dir, "fig-gas-per-entry", dpi)
    write_data(
        out_dir / "fig-gas-per-entry.data.csv",
        [
            "asset",
            "committeeSize",
            "quorumSize",
            "level",
            "entries",
            "entryPoint",
            "gasPerEntryMedian",
            "usdPerEntryMedian",
            "runs",
        ],
        data,
    )
    return paths


# ---- Latency by committee size (the second experiment) -----------------------


def committee_panels(runs: Sequence[Row]) -> list[tuple[tuple, dict[int, list[Row]]]]:
    """The groups of cells that differ by the size of their committee alone, with their runs by size."""
    def key(run: Row) -> tuple:
        return (
            run["ledger"],
            run["asset"],
            level_of(run),
            run["contracts"],
            run["holdersPerContract"],
            run["keys"],
        )

    panels = [
        (group, by_size)
        for group, by_size in (
            (group, grouped(rows, lambda run: int(run["committeeSize"])))
            for group, rows in grouped(committed_measured(runs), key).items()
        )
        if len(by_size) >= 2
    ]
    panels.sort(key=lambda panel: (LEDGER_ORDER.index(panel[0][0]), panel[0][1:]))
    return panels


# The bars of the fixed cost and of the cost per member of one phase stand
# one under the other, at this distance from the line of the phase.
COST_BAR_OFFSET = 0.2
FIXED_COST = "fixed cost"
COST_PER_MEMBER = "cost per member"
# The confidence band lies under the bars and the grid: a grey laid over
# what is behind it, light enough for the grid to show through.
BAND_ALPHA = 0.4


def cost_rows(
    sizes: Sequence[int], medians: dict[int, dict[str, float]]
) -> list[tuple[Series, str, float, tuple[float, float] | None, int]]:
    """The cost of each phase as a line through the medians of the phase, one point per size of the committee: (phase, term, estimate, 95 percent interval, sizes).

    The intercept is the fixed cost of the phase and the slope its cost per
    member. A phase that no line fits, for want of two sizes, has no row.
    """
    rows: list[tuple[Series, str, float, tuple[float, float] | None, int]] = []
    for phase in PHASES:
        fit = fit_line([(size, medians[size][phase.column]) for size in sizes])
        if fit is None:
            continue
        rows.append((phase, FIXED_COST, fit.fixed, fit.fixed_interval, fit.sizes))
        rows.append(
            (phase, COST_PER_MEMBER, fit.per_member, fit.per_member_interval, fit.sizes)
        )
    return rows


def figure_latency_by_committee(
    runs: Sequence[Row], out_dir: Path, dpi: int
) -> list[Path]:
    """Latency by phase against the size of the committee: a row of three panels per ledger (and per source) that has the sweep.

    The totals as stacked bars; the same per member, with the line fitted
    to the top of the stack and its 95 percent confidence band; and the
    fixed cost and the cost per member of each phase with their 95 percent
    intervals.
    """
    panels = committee_panels(runs)
    if not panels:
        print(
            "fig-latency-by-committee: not drawn, no cells differ by the size of their committee alone"
        )
        return []
    figure, grid = plt.subplots(
        len(panels),
        3,
        figsize=(DOUBLE_COLUMN_INCHES, PANEL_INCHES * len(panels)),
        squeeze=False,
        layout=LAYOUT,
    )
    data: list[list[object]] = []
    index = 0
    fit_drawn = False
    band_drawn = False
    for row_index, (group, by_size) in enumerate(panels):
        total_axes, member_axes, cost_axes = grid[row_index]
        sizes = sorted(by_size)
        medians = {size: phase_medians(by_size[size]) for size in sizes}
        # A ledger with two sweeps in the tables is told by its source too.
        name = LEDGER_LABEL[group[0]]
        if sum(panel[0][0] == group[0] for panel, _ in panels) > 1:
            name = f"{name}, {group[3]} x {group[4]}"

        # (a) The totals: one stacked bar per size of the committee.
        top = 0.0
        for size in sizes:
            height = stack_phases(total_axes, size, 0.6, medians[size])
            count = len(by_size[size])
            for phase in PHASES:
                data.append(
                    ["total", *group, size, phase.label, "", medians[size][phase.column], "", "", count]
                )
            # The bar is the median of each phase; the whisker is the
            # interval of the median of the run end to end.
            totals = [number(run["totalMs"]) or 0.0 for run in by_size[size]]
            total = median(totals)
            interval = median_interval(totals)
            highest = max(total, height)
            if interval is not None:
                whisker(total_axes, size, total, interval)
                highest = max(highest, interval[1])
            top = max(top, highest)
        total_axes.set_xticks(sizes)
        total_axes.set_xlim(0, max(sizes) + 1)
        total_axes.set_ylim(0, top * 1.15)
        total_axes.set_xlabel("Committee size (members)")
        total_axes.set_ylabel("Latency (ms)")
        tag(total_axes, index, f"{name}: total")
        index += 1

        # (b) Per member: each phase divided by the size of the committee,
        # and the line fitted to the top of the stack, with its band.
        member_top = 0.0
        tops: list[float] = []
        for size in sizes:
            per_member = {
                phase.column: medians[size][phase.column] / size for phase in PHASES
            }
            height = stack_phases(member_axes, size, 0.6, per_member)
            member_top = max(member_top, height)
            tops.append(sum(medians[size].values()))
            count = len(by_size[size])
            for phase in PHASES:
                data.append(
                    ["per member", *group, size, phase.label, "", per_member[phase.column], "", "", count]
                )
        fit = fit_line(list(zip(sizes, tops)))
        if fit is not None:
            # The line per member is the fixed cost over the size plus the
            # cost per member: a curve, drawn over the sizes of the panel.
            line = [
                size
                for size in (
                    sizes[0] + (sizes[-1] - sizes[0]) * step / 200 for step in range(201)
                )
                if size > 0
            ]
            fitted = [fit.fixed + fit.per_member * size for size in line]
            member_axes.plot(
                line, [value / size for value, size in zip(fitted, line)], **FIT_STYLE
            )
            fit_drawn = True
            halves = [fit.half_band(size) for size in line]
            if all(half is not None for half in halves):
                member_axes.fill_between(
                    line,
                    [
                        (value - half) / size
                        for value, half, size in zip(fitted, halves, line)
                    ],
                    [
                        (value + half) / size
                        for value, half, size in zip(fitted, halves, line)
                    ],
                    color=GREY,
                    alpha=BAND_ALPHA,
                    linewidth=0,
                    zorder=0,
                )
                band_drawn = True
                member_top = max(
                    member_top,
                    max(
                        (value + half) / size
                        for value, half, size in zip(fitted, halves, line)
                    ),
                )
        member_axes.set_xticks(sizes)
        member_axes.set_xlim(0, max(sizes) + 1)
        member_axes.set_ylim(0, member_top * 1.15)
        member_axes.set_xlabel("Committee size (members)")
        member_axes.set_ylabel("Latency per member (ms)")
        tag(member_axes, index, f"{name}: per member")
        index += 1

        # (c) The cost of the fit: for each phase, its fixed cost and its
        # cost per member, one under the other, with their intervals.
        highest_cost = 0.0
        lowest_cost = 0.0
        for position, (phase, term, estimate, interval, count) in enumerate(
            cost_rows(sizes, medians)
        ):
            low, high = ("", "") if interval is None else interval
            cost_axes.barh(
                position // 2 + (-COST_BAR_OFFSET if term == FIXED_COST else COST_BAR_OFFSET),
                estimate,
                height=0.36,
                color=phase.colour,
                hatch=None if term == FIXED_COST else HATCH,
                xerr=None if interval is None else [[estimate - low], [high - estimate]],
                error_kw={"ecolor": "black", "elinewidth": 0.7, "capthick": 0.7, "capsize": 2},
                **BAR_EDGE,
            )
            data.append(["cost", *group, "", phase.label, term, estimate, low, high, count])
            highest_cost = max(highest_cost, estimate, high or estimate)
            lowest_cost = min(lowest_cost, estimate, low or estimate)
        cost_axes.set_yticks(
            range(len(PHASES)), [phase.label for phase in PHASES], fontsize=6.5
        )
        # The first phase of a stack, at the bottom of a bar, is at the top,
        # and the tag of the panel has a line of its own above it.
        cost_axes.set_ylim(len(PHASES) - 0.5, -1.6)
        cost_axes.set_xlim(
            min(0.0, lowest_cost * 1.1), max(highest_cost, 0.0) * 1.15 or 1.0
        )
        cost_axes.set_xlabel("Latency (ms), and per member (ms)")
        tag(cost_axes, index, f"{name}: cost of the fit")
        index += 1

    # One legend of two rows: the phases of the stacks, then the signs of
    # the two panels beside. The columns of a legend are filled from top to
    # bottom, so each row keeps to its kind when the count is even.
    handles: list[Artist] = [
        Patch(facecolor=phase.colour, label=phase.label, **BAR_EDGE) for phase in PHASES
    ]
    handles.append(Patch(facecolor=LIGHT, label=FIXED_COST, **BAR_EDGE))
    handles.append(Patch(facecolor=LIGHT, hatch=HATCH, label=COST_PER_MEMBER, **BAR_EDGE))
    if fit_drawn:
        handles.append(Line2D([], [], label="line fitted to the total", **FIT_STYLE))
    if band_drawn:
        handles.append(Patch(facecolor=GREY, alpha=BAND_ALPHA, label="95% confidence band"))
    figure_legend(figure, handles, math.ceil(len(handles) / 2))
    paths = save(figure, out_dir, "fig-latency-by-committee", dpi)
    write_data(
        out_dir / "fig-latency-by-committee.data.csv",
        [
            "panel",
            "ledger",
            "asset",
            "level",
            "contracts",
            "holdersPerContract",
            "keys",
            "committeeSize",
            "phase",
            "term",
            "ms",
            "low",
            "high",
            "runs",
        ],
        data,
    )
    return paths


# ---- The verifier ------------------------------------------------------------


def verifier_series(
    runs: Sequence[Row], committee: tuple[str, str]
) -> dict[tuple[str, str, int], dict[str, list[float]]]:
    """What the verifier cost and what the artifacts weighed: (asset, ledger, entries) -> column -> one value per run.

    At packed, over the committed measured runs of the cells of that
    committee.
    """
    cells: dict[tuple[str, str, int], dict[str, list[float]]] = defaultdict(
        lambda: defaultdict(list)
    )
    for run in committed_measured(runs):
        if level_of(run) != "packed":
            continue
        if (run["committeeSize"], run["quorumSize"]) != committee:
            continue
        entries = number(run["keyCount"])
        if not entries:
            continue
        for column in [
            *[column for column, _ in VERIFIER_TIMES],
            *[column for column, _, _ in ARTIFACTS],
        ]:
            value = number(run[column])
            if value is not None:
                cells[(run["asset"], run["ledger"], int(entries))][column].append(
                    value
                )
    return cells


def figure_verifier(runs: Sequence[Row], out_dir: Path, dpi: int) -> list[Path]:
    """The verifier at packed against the number of entries, one series per ledger: its time (verification and blame side by side), and the sizes of the artifacts. A row of two panels per asset."""
    committee = sweep_committee(runs)
    cells = verifier_series(runs, committee) if committee is not None else {}
    if not cells:
        print(
            "fig-verifier: not drawn, the tables hold no measured run at packed without a fault"
        )
        return []
    assets = assets_in(cells)
    sizes = sorted({key[2] for key in cells})
    ledgers = [
        ledger for ledger in LEDGER_ORDER if any(key[1] == ledger for key in cells)
    ]
    tick_labels = [f"{size:,}" for size in sizes]
    figure, grid = plt.subplots(
        len(assets),
        2,
        figsize=(DOUBLE_COLUMN_INCHES, PANEL_INCHES * len(assets) + 0.25),
        squeeze=False,
        layout=LAYOUT,
    )
    data: list[list[object]] = []
    drawn_times: list[str] = []
    drawn_artifacts: list[str] = []

    for asset_index, asset in enumerate(assets):
        time_axes, size_axes = grid[asset_index]
        name = asset_label(asset)

        # (a) The time of the verifier: at each number of entries, the
        # verification and the blame of each ledger side by side.
        slots = len(ledgers) * len(VERIFIER_TIMES)
        slot_factor = BAR_GROUP_FACTOR ** (1 / slots)
        for ledger_index, ledger in enumerate(ledgers):
            for measure_index, (column, measure) in enumerate(VERIFIER_TIMES):
                slot = ledger_index * len(VERIFIER_TIMES) + measure_index
                lefts: list[float] = []
                widths: list[float] = []
                heights: list[float] = []
                for entries in sizes:
                    values = cells.get((asset, ledger, entries), {}).get(column)
                    if not values:
                        continue
                    # The axis is logarithmic, so a bar is a factor wide: the
                    # slots of the group lie from the left of the number of
                    # entries to its right, each the same factor from the next.
                    left = entries * slot_factor ** (slot - slots / 2)
                    lefts.append(left)
                    widths.append(left * (slot_factor - 1) * 0.92)
                    heights.append(median(values))
                    data.append(
                        [
                            "time",
                            asset,
                            *committee,
                            ledger,
                            entries,
                            measure,
                            median(values),
                            len(values),
                        ]
                    )
                if not heights:
                    continue
                time_axes.bar(
                    lefts,
                    heights,
                    width=widths,
                    align="edge",
                    color=LEDGER_COLOUR[ledger],
                    hatch=HATCH if measure == "blame" else None,
                    **BAR_EDGE,
                )
                if measure not in drawn_times:
                    drawn_times.append(measure)
        time_axes.set_xscale("log")
        time_axes.set_xticks(sizes, tick_labels)
        time_axes.set_xlim(sizes[0] / 10**0.5, sizes[-1] * 10**0.5)
        time_axes.set_xlabel("Number of entries")
        time_axes.set_ylabel("Time of the verifier (ms)")
        time_axes.set_ylim(0, time_axes.get_ylim()[1] * 1.1)
        tag(
            time_axes,
            2 * asset_index,
            "time of the verifier" if len(assets) == 1 else f"{name}: verifier time",
        )

        # (b) The sizes of the artifacts, on logarithmic axes: a line per
        # ledger and per artifact.
        for ledger in ledgers:
            for column, label, marker in ARTIFACTS:
                positions: list[float] = []
                weights: list[float] = []
                for entries in sizes:
                    values = cells.get((asset, ledger, entries), {}).get(column)
                    if not values:
                        continue
                    positions.append(entries)
                    weights.append(median(values))
                    data.append(
                        [
                            "size",
                            asset,
                            *committee,
                            ledger,
                            entries,
                            column,
                            median(values),
                            len(values),
                        ]
                    )
                if not weights:
                    continue
                size_axes.add_line(
                    Line2D(
                        positions,
                        weights,
                        color=LEDGER_COLOUR[ledger],
                        linestyle=LEDGER_LINE[ledger],
                        linewidth=1.0,
                        marker=marker,
                        markersize=3.5,
                        markeredgecolor=EDGE,
                        markeredgewidth=0.4,
                    )
                )
                if column not in drawn_artifacts:
                    drawn_artifacts.append(column)
        size_axes.set_yscale("log")
        size_axes.set_xscale("log")
        size_axes.set_xticks(sizes, tick_labels)
        size_axes.set_xlim(sizes[0] / 10**0.5, sizes[-1] * 10**0.5)
        size_axes.set_xlabel("Number of entries")
        size_axes.set_ylabel("Size of the artifacts (bytes)")
        tag(
            size_axes,
            2 * asset_index + 1,
            "size of the artifacts"
            if len(assets) == 1
            else f"{name}: artifact sizes",
        )

    # One legend, a column per kind of sign: the ledgers by their colour,
    # the two functions of the verifier by their hatch, the artifacts by
    # their marker. The columns of a legend are filled from top to bottom,
    # so the signs of a kind follow one another.
    handles: list[Artist] = [
        Line2D(
            [],
            [],
            color=LEDGER_COLOUR[ledger],
            linestyle=LEDGER_LINE[ledger],
            linewidth=1.0,
            label=LEDGER_LABEL[ledger],
        )
        for ledger in ledgers
    ]
    handles += [
        Patch(
            facecolor=GREY,
            hatch=HATCH if measure == "blame" else None,
            label=measure,
            **BAR_EDGE,
        )
        for _, measure in VERIFIER_TIMES
        if measure in drawn_times
    ]
    handles += [
        Line2D(
            [],
            [],
            color=EDGE,
            linestyle="none",
            marker=marker,
            markersize=3.5,
            markeredgecolor=EDGE,
            label=label,
        )
        for column, label, marker in ARTIFACTS
        if column in drawn_artifacts
    ]
    # Two rows, the shortest that keeps the legend within the width of the
    # figure.
    figure_legend(figure, handles, math.ceil(len(handles) / 2))
    paths = save(figure, out_dir, "fig-verifier", dpi)
    write_data(
        out_dir / "fig-verifier.data.csv",
        [
            "panel",
            "asset",
            "committeeSize",
            "quorumSize",
            "ledger",
            "entries",
            "measure",
            "median",
            "runs",
        ],
        data,
    )
    return paths



# ---- The cost of a staging call ----------------------------------------------


def staging_calls(
    runs: Sequence[Row], calls: Sequence[Row]
) -> dict[tuple[str, str, str], list[tuple[float, float]]]:
    """The duration of the staging calls of each measured run: (asset, ledger, level) -> (median, 95th percentile) of one run's calls, in milliseconds."""
    measured = {run["run"]: run for run in committed_measured(runs)}
    durations: dict[str, list[float]] = defaultdict(list)
    for call in calls:
        if (
            call["kind"] == "escrow-call"
            and call["method"] in STAGING_METHODS
            and call["run"] in measured
        ):
            duration = number(call["durationMs"])
            if duration is not None:
                durations[call["run"]].append(duration)
    cost: dict[tuple[str, str, str], list[tuple[float, float]]] = defaultdict(list)
    for name, values in durations.items():
        run = measured[name]
        cost[(run["asset"], run["ledger"], level_of(run))].append(
            (median(values), percentile_nearest_rank(values, 0.95))
        )
    return cost


def staging_gas(
    runs: Sequence[Row], receipts: Sequence[Row]
) -> dict[tuple[str, str, str], list[float]]:
    """The gas of each staging transaction of the measured runs: (asset, ledger, level) -> one value per transaction. Empty where no ledger meters gas."""
    measured = {run["run"]: run for run in committed_measured(runs)}
    gas: dict[tuple[str, str, str], list[float]] = defaultdict(list)
    for receipt in receipts:
        if (
            receipt["entryPoint"] in STAGING_METHODS
            and receipt["run"] in measured
        ):
            used = number(receipt["gasUsed"])
            if used:
                run = measured[receipt["run"]]
                gas[(run["asset"], run["ledger"], level_of(run))].append(used)
    return gas


def figure_staging_call(
    runs: Sequence[Row],
    calls: Sequence[Row],
    receipts: Sequence[Row],
    out_dir: Path,
    dpi: int,
) -> list[Path]:
    """The cost of a staging call by level: its duration per ledger, and the gas of its transaction where a ledger meters it. A bar per asset at each level when the tables hold more than one."""
    durations = staging_calls(runs, calls)
    gas = staging_gas(runs, receipts)
    if not durations:
        print(
            "fig-staging-call: not drawn, the tables hold no staging call of a measured run"
        )
        return []
    assets = assets_in([*durations, *gas])
    ledgers = [
        ledger for ledger in LEDGER_ORDER if any(key[1] == ledger for key in durations)
    ]
    gas_ledgers = [
        ledger for ledger in LEDGER_ORDER if any(key[1] == ledger for key in gas)
    ]
    # One row of panels of one width: the duration on each ledger, then the
    # gas on each ledger that meters it, so that no panel is left empty.
    panels = [(ledger, "duration") for ledger in ledgers] + [
        (ledger, "gas") for ledger in gas_ledgers
    ]
    figure, row = plt.subplots(
        1,
        len(panels),
        figsize=(figure_width(len(panels)), PANEL_INCHES),
        squeeze=False,
        layout=LAYOUT,
    )
    data: list[list[object]] = []
    for index, (ledger, figure_of) in enumerate(panels):
        axes = row[0][index]
        source = durations if figure_of == "duration" else gas
        levels = [
            level
            for level in LEVEL_ORDER
            if any(key[1:] == (ledger, level) for key in source)
        ]
        of_the_panel = [
            asset
            for asset in assets
            if any(key[0] == asset and key[1] == ledger for key in source)
        ]
        # The bars of the assets stand side by side within the width a
        # level has.
        width = 0.8 / len(of_the_panel)
        tops = []
        for level_index, level in enumerate(levels):
            for asset_index, asset in enumerate(of_the_panel):
                if (asset, ledger, level) not in source:
                    continue
                position = level_index - 0.4 + width * (asset_index + 0.5)
                colour = LEVEL_COLOUR[level]
                # With several assets, the hatch tells one from another.
                hatch = ASSET_HATCH.get(asset) if len(assets) > 1 else None
                if figure_of == "duration":
                    runs_of = source[(asset, ledger, level)]
                    # The bar is the median over the runs of the median of a
                    # run's calls; the whisker reaches the median of their 95th
                    # percentiles.
                    height = median([pair[0] for pair in runs_of])
                    p95 = median([pair[1] for pair in runs_of])
                    axes.bar(
                        position,
                        height,
                        width=width * 0.92,
                        color=colour,
                        hatch=hatch,
                        yerr=[p95 - height],
                        capsize=2,
                        error_kw={
                            "ecolor": "black",
                            "elinewidth": 0.7,
                            "capthick": 0.7,
                        },
                        **BAR_EDGE,
                    )
                    tops.append(p95)
                    data.append(
                        [asset, ledger, level, "durationMs", height, p95, len(runs_of)]
                    )
                else:
                    used = source[(asset, ledger, level)]
                    height = median(used)
                    axes.bar(
                        position,
                        height,
                        width=width * 0.92,
                        color=colour,
                        hatch=hatch,
                        **BAR_EDGE,
                    )
                    tops.append(height)
                    data.append(
                        [asset, ledger, level, "gasUsed", height, "", len(used)]
                    )
        axes.set_xticks(
            range(len(levels)), [LEVEL_LABEL[level] for level in levels]
        )
        axes.set_xlim(-0.6, len(levels) - 0.4)
        axes.set_ylim(0, max(tops) * 1.2)
        axes.set_xlabel("Level of migration granularity")
        axes.set_ylabel(
            "Duration of a staging call (ms)"
            if figure_of == "duration"
            else "Gas of a staging transaction (gas)"
        )
        tag(axes, index, LEDGER_LABEL[ledger])
    if len(assets) > 1:
        # The levels are read off the axis; the assets, which the axis does
        # not name, off the legend.
        figure_legend(
            figure,
            [
                Patch(
                    facecolor=LIGHT,
                    hatch=ASSET_HATCH.get(asset),
                    label=asset_label(asset),
                    **BAR_EDGE,
                )
                for asset in assets
            ],
            len(assets),
        )
    paths = save(figure, out_dir, "fig-staging-call", dpi)
    write_data(
        out_dir / "fig-staging-call.data.csv",
        ["asset", "ledger", "level", "figure", "median", "p95", "runs"],
        data,
    )
    return paths

# ---- The command -------------------------------------------------------------


def parse_arguments(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Draws the figures of the evaluation campaign from its CSV tables.",
    )
    parser.add_argument(
        "--csv-dir",
        type=Path,
        default=DEFAULT_CSV_DIR,
        help="the directory of the tables (default: local/reports/eval/csv at the root of the repository)",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=DEFAULT_OUT_DIR,
        help="where the figures are written (default: local/reports/eval/figures at the root of the repository)",
    )
    parser.add_argument(
        "--dpi",
        type=int,
        default=300,
        help="the resolution of the PNG files (default: 300)",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    arguments = parse_arguments(argv)
    runs = read_rows(arguments.csv_dir / RUNS_TABLE)
    if not runs:
        print(
            f"plots.py: no {RUNS_TABLE} in {arguments.csv_dir}; run `yarn eval:post-process` first",
            file=sys.stderr,
        )
        return 2
    arguments.out_dir.mkdir(parents=True, exist_ok=True)
    calls = read_rows(arguments.csv_dir / CALLS_TABLE)
    receipts = read_rows(arguments.csv_dir / RECEIPTS_TABLE)
    with plt.rc_context(STYLE):
        # In the order of the paper: the state size, the committee, then
        # the rest.
        try:
            written = [
                *figure_latency_by_entries(runs, arguments.out_dir, arguments.dpi),
                *figure_latency_by_committee(runs, arguments.out_dir, arguments.dpi),
                *figure_gas_per_entry(runs, arguments.out_dir, arguments.dpi),
                *figure_verifier(runs, arguments.out_dir, arguments.dpi),
                *(
                    figure_staging_call(
                        runs, calls, receipts, arguments.out_dir, arguments.dpi
                    )
                    if calls
                    else []
                ),
            ]
        except ValueError as error:
            # The figure in gas refuses a table that holds more than one
            # price of a gas in USD, and says so rather than draw one.
            print(str(error), file=sys.stderr)
            return 2
    if not calls:
        print(f"fig-staging-call: not drawn, no {CALLS_TABLE} in {arguments.csv_dir}")
    for path in written:
        print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
