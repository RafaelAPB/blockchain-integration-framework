#!/usr/bin/env python3
"""The cost of a migration against the size of its state: fitted on the
measured cells, and extrapolated beyond them.

The table read is runs.csv, which post-process.ts writes under ``csv/`` in
a directory of reports. The rows kept are those of the measured runs that
committed, of the cells that ran without a fault: no fabricated view
(``conflicts``), no abort asked for (``abortAt``), and no fault of the
catalogue (``fault``), as in the figures.

The rows kept are grouped by ledger, asset, level, direction, committee and
quorum, and one line is fitted per group and per phase. A cell gives one
point: the median latency of the phase over its runs, at its number of
entries.

The number of entries of a cell mirrors ``scopeEntriesOf`` in
src/test/typescript/experiments/utils/experiments.ts: the balances of the
holders of each contract for the token, ``holdersPerContract * contracts``,
with ten holders when the column is empty; and the records and one nonce per
contract for the oracle, ``keys + contracts``. Cells of one group that hold
the same number of entries in different shapes are points at the same size.

A line is fitted through the points of a group and a phase when they cover
three sizes at least: its intercept is the fixed cost of the phase and its
slope the cost per entry (fit.py). A group of fewer sizes gets no line: the
script says so, and goes on with the others.

What is written, to ``csv/extrapolation.csv`` in the directory of the
reports: one row per group, phase and size. At a measured size, the latency
of the line with its 95 percent prediction interval, which is the interval
of one new observation at that size and not that of the mean response,
beside the median that was measured. At each multiple of the largest
measured size that ``--beyond`` names, the same at a size no cell was
measured at, in a row that says it lies beyond what was measured. A figure
there is an extrapolation: it carries the label and the interval, and is
never a measurement. Every row carries the fit, with the 95 percent
intervals of its fixed cost and of its cost per entry, and how many cells
and runs it rests on.

Every row carries the diagnostic of linearity of its group and phase: the
cost per entry fitted on the cells of the smaller half of the measured
sizes and on those of the larger half, each with its interval, so that a
reader sees whether the cost per entry stays flat as the cells grow. The
first goal of the evaluation asks that the latency grow with the entries no
faster than linearly. The halves need four sizes, and their intervals five
points: where a group has fewer, the columns are empty.

Every row carries the same note, on what a line carries of the
checkpoints: each is one hash of the checkpoint before it and of the batch
it closes, so that their cost grows no faster than the entries.

A number is written as the other tables write it: the shortest decimal
that reads back as the same number, and nothing rounded for display.

From the directory of the package, with the Python environment of the
campaign (``local/venv`` at the root of the repository), over the tables
that post-process.ts wrote:

    local/venv/bin/python scripts/eval/extrapolate.py --report-dir <dir>
    local/venv/bin/python scripts/eval/extrapolate.py --report-dir <dir> --beyond 2,5,10

The exit code is 0 once the table is written, also when no group has three
sizes: the table then holds its header alone. It is 2 when runs.csv is not
there, when an argument is refused, and when the table cannot be read; the
usage is written on stderr with each of the three.
"""

from __future__ import annotations

import argparse
import csv
import math
import os
import sys
from pathlib import Path
from typing import NamedTuple, Sequence

# The module of the fit sits beside the script and is imported from here. A
# run by hand would leave its bytecode under __pycache__, which nothing in
# the repository ignores: the module is compiled in memory alone.
sys.dont_write_bytecode = True

import fit as fit_module  # noqa: E402
from fit import (  # noqa: E402
    MINIMUM_SIZES,
    Fit,
    HalfSlopes,
    TooFewSizesError,
    fit_batch_gas,
    fit_line,
    fit_loglog,
    fit_quadratic,
    fit_through_sizes,
    halved_slopes,
    interval_kind,
    median,
)

# ---- Where the tables are ----------------------------------------------------

CSV_DIRECTORY_NAME = "csv"
RUNS_TABLE = "runs.csv"
EXTRAPOLATION_TABLE = "extrapolation.csv"
SHAPES_LOGLOG_TABLE = "extrapolation-shapes-loglog.csv"
BATCHING_FORMULA_TABLE = "extrapolation-batching.csv"

# What the table is written to before it is renamed to its name.
PARTIAL_SUFFIX = ".partial"

# ---- What is read of runs.csv ------------------------------------------------

# The columns a group is made of. The level is written under its variable.
GROUP_COLUMNS = (
    "ledger",
    "asset",
    "migrationGranularity",
    "direction",
    "committeeSize",
    "quorumSize",
)
LEVEL_COLUMN = "migrationGranularity"

# The phases whose latency runs.csv holds, in the order of the table.
PHASES = (
    "agreeMs",
    "extractMs",
    "consolidateMs",
    "endorseCStarMs",
    "endorseDStarMs",
    "stageMs",
    "approveMs",
    "approvalRoundMs",
    "commitMs",
    "migrationOtherMs",
    "totalMs",
)

# The columns the number of entries of a cell is read from.
ASSET_COLUMN = "asset"
KEYS_COLUMN = "keys"
CONTRACTS_COLUMN = "contracts"
HOLDERS_COLUMN = "holdersPerContract"

# The columns that say which runs are kept.
CELL_COLUMN = "cell"
RUN_COLUMN = "run"
STATUS_COLUMN = "status"
CONFLICTS_COLUMN = "conflicts"
ABORT_COLUMN = "abortAt"
FAULT_COLUMN = "fault"

# The columns of runs.csv the script reads. An error names the file when one
# is not there: the file is not the table of the measured runs.
READ_COLUMNS = (
    CELL_COLUMN,
    RUN_COLUMN,
    STATUS_COLUMN,
    CONFLICTS_COLUMN,
    ABORT_COLUMN,
    FAULT_COLUMN,
    *GROUP_COLUMNS,
    ASSET_COLUMN,
    KEYS_COLUMN,
    CONTRACTS_COLUMN,
    HOLDERS_COLUMN,
    *PHASES,
)

# What a cell whose columns are empty is taken to be: what scopeEntriesOf
# takes (experiments.ts, and DEFAULT_TOKEN_HOLDERS of token-scenario.ts).
DEFAULT_ASSET = "oracle"
TOKEN_ASSET = "token"
DEFAULT_TOKEN_HOLDERS = 10

# The level of a cell whose column is empty: the tables always write one.
DEFAULT_LEVEL = "packed"

# ---- What is written ---------------------------------------------------------

# The columns of extrapolation.csv.
COLUMNS = (
    "ledger",
    "asset",
    "level",
    "direction",
    "committeeSize",
    "quorumSize",
    "phase",
    "entries",
    "beyond",
    "multiple",
    "measuredMedianMs",
    "predictedMs",
    "interval",
    "predictionLowMs",
    "predictionHighMs",
    "fixedCostMs",
    "costPerEntryMs",
    "fixedCostLowMs",
    "fixedCostHighMs",
    "costPerEntryLowMs",
    "costPerEntryHighMs",
    "degreesOfFreedom",
    "residualStandardErrorMs",
    "rSquared",
    "cells",
    "runs",
    "smallerHalfEntries",
    "costPerEntrySmallerHalfMs",
    "costPerEntrySmallerHalfLowMs",
    "costPerEntrySmallerHalfHighMs",
    "largerHalfEntries",
    "costPerEntryLargerHalfMs",
    "costPerEntryLargerHalfLowMs",
    "costPerEntryLargerHalfHighMs",
    "note",
)

# What every row says of the checkpoints a line carries.
NOTE = (
    "A linear fit carries the checkpoints: each is one hash of the checkpoint "
    "before it and of the batch it closes, so their cost grows no faster "
    "than the entries."
)

# ---- The command -------------------------------------------------------------

# The multiples of the largest measured size that are predicted when
# --beyond is left out.
DEFAULT_BEYOND = (2, 5, 10)

# How the script is called, as it says so when an argument is refused
# (argparse writes `usage: ` before it).
USAGE = "extrapolate.py --report-dir <dir> [--beyond 2,5,10] [--confidence 0.95]"


def confidence_level(text: str) -> float:
    try:
        val = float(text)
    except ValueError as err:
        raise argparse.ArgumentTypeError(
            f"{text!r} is not a confidence level in (0, 1)"
        ) from err
    if not math.isfinite(val) or val <= 0.0 or val >= 1.0:
        raise argparse.ArgumentTypeError(
            f"{text!r} must lie strictly between 0 and 1 (e.g. 0.95)"
        )
    return val


class TableError(Exception):
    """A table that cannot be read: not there, or not the table of the measured runs."""


def multiples(text: str) -> tuple[int, ...]:
    """The value of --beyond: whole numbers from two up, separated by commas, returned from the smallest, as the rows of the table follow one another. One is the largest measured size itself, which the table holds as measured."""
    values: list[int] = []
    for item in text.split(","):
        named = item.strip()
        # The digits of ASCII alone: other characters pass the test of a
        # digit and are refused by int().
        if not (named.isascii() and named.isdigit()) or int(named) < 2:
            raise argparse.ArgumentTypeError(
                f"{named!r} is not a whole number from two up; --beyond names "
                "the multiples of the largest measured size at which a latency "
                "is predicted, as 2,5,10"
            )
        if int(named) in values:
            raise argparse.ArgumentTypeError(f"{named} is named twice")
        values.append(int(named))
    return tuple(sorted(values))


def parse_arguments(argv: Sequence[str] | None) -> argparse.Namespace:
    """The arguments of the script. One that is unknown, missing or malformed is refused with the usage and the exit code 2."""
    parser = argparse.ArgumentParser(
        prog="extrapolate.py",
        usage=USAGE,
        description=(
            "Fits the cost of a migration against the size of its state, and "
            "extrapolates it beyond the measured sizes."
        ),
    )
    parser.add_argument(
        "--report-dir",
        type=Path,
        required=True,
        help="the directory of the reports, under whose csv/ runs.csv is",
    )
    parser.add_argument(
        "--beyond",
        type=multiples,
        default=DEFAULT_BEYOND,
        help=(
            "the multiples of the largest measured size at which a latency is "
            "predicted, separated by commas (default: 2,5,10)"
        ),
    )
    parser.add_argument(
        "--confidence",
        type=confidence_level,
        default=0.95,
        help="target confidence level in (0, 1) (default: 0.95)",
    )
    return parser.parse_args(argv)


# ---- Reading the table -------------------------------------------------------


class Group(NamedTuple):
    """The cells a line is fitted together: those of one ledger, asset, level, direction, committee and quorum."""

    ledger: str
    asset: str
    level: str
    direction: str
    committee: str
    quorum: str

    def order(self) -> tuple:
        """The place of the group among the others, for a reader to follow: by name, with the committee and the quorum as numbers."""
        return (
            self.ledger,
            self.asset,
            self.level,
            self.direction,
            float(self.committee),
            float(self.quorum),
        )

    def label(self) -> str:
        """The group as stdout names it."""
        return (
            f"{self.ledger} {self.asset} {self.level} {self.direction} "
            f"N{self.committee} Q{self.quorum}"
        )


class Run(NamedTuple):
    """A row of runs.csv as the fit keeps it."""

    cell: str
    entries: int
    # The latency of each phase the row holds a number for.
    latencies: dict[str, float]


class Cell(NamedTuple):
    """The runs kept of one cell, and the number of entries of the cell."""

    name: str
    entries: int
    runs: list[Run]


def whole_number(text: str, path: Path, run: str, column: str) -> int:
    """A cell of runs.csv as a whole number; an error that names the file, the run and the column when it holds none."""
    try:
        value = float(text)
    except ValueError:
        value = math.nan
    if not value.is_integer():
        raise TableError(
            f"{path}: the column {column} of the run {run} holds {text!r}, "
            "and not a whole number"
        )
    return int(value)


def entries_of(row: dict[str, str], path: Path) -> int:
    """The entries of the scope of a cell, as scopeEntriesOf counts them (experiments.ts)."""
    contracts = whole_number(
        row[CONTRACTS_COLUMN], path, row[RUN_COLUMN], CONTRACTS_COLUMN
    )
    if (row[ASSET_COLUMN] or DEFAULT_ASSET) == TOKEN_ASSET:
        # The holders of a token cell whose column is empty are the default.
        holders = (
            whole_number(row[HOLDERS_COLUMN], path, row[RUN_COLUMN], HOLDERS_COLUMN)
            if row[HOLDERS_COLUMN]
            else DEFAULT_TOKEN_HOLDERS
        )
        return holders * contracts
    keys = whole_number(row[KEYS_COLUMN], path, row[RUN_COLUMN], KEYS_COLUMN)
    return keys + contracts


def latency_of(row: dict[str, str], phase: str, path: Path) -> float:
    """The latency of a phase in a row; an error that names the file, the run and the column when the cell holds no number."""
    try:
        return float(row[phase])
    except ValueError:
        raise TableError(
            f"{path}: the column {phase} of the run {row[RUN_COLUMN]} holds "
            f"{row[phase]!r}, and not a number"
        ) from None


def is_primary_sweep_row(row: dict[str, str]) -> bool:
    """Excludes batch-size, duplicate/multi-caller, viewCheck=none, and multiprocess sub-sweeps from primary pooled size fits."""
    if row.get("packedBatching") == "true" or row.get("duplicateStagingCallers") == "true":
        return False
    batch = row.get("batchSize") or row.get("stageBatchSize", "")
    if batch not in ("", "16", "16.0"):
        return False
    callers = row.get("stagingCallers", "")
    if callers not in ("", "1", "1.0"):
        return False
    if row.get("viewCheck") == "none":
        return False
    if row.get("memberExecutionMode") == "multiprocess":
        return False
    return True


def run_of(row: dict[str, str], path: Path) -> Run | None:
    """The row as the fit keeps it; None for a run that is not a measured run of a cell without a fault, a conflict or an abort."""
    if row[STATUS_COLUMN] != "committed":
        return None
    if not is_primary_sweep_row(row):
        return None
    # The reporter names a warm-up `<cell>/warmup-N` and a measured run
    # `<cell>/run-N`.
    if not row[RUN_COLUMN].rsplit("/", 1)[-1].startswith("run-"):
        return None
    if row[FAULT_COLUMN] or row[ABORT_COLUMN]:
        return None
    # A cell without a conflict writes 0.
    if row[CONFLICTS_COLUMN] and (
        whole_number(row[CONFLICTS_COLUMN], path, row[RUN_COLUMN], CONFLICTS_COLUMN)
        != 0
    ):
        return None
    latencies = {
        phase: latency_of(row, phase, path) for phase in PHASES if row[phase]
    }
    return Run(row[CELL_COLUMN], entries_of(row, path), latencies)


def group_of(row: dict[str, str], path: Path) -> Group:
    """The group of a row: the six columns a line is fitted together by."""
    return Group(
        row["ledger"],
        row[ASSET_COLUMN] or DEFAULT_ASSET,
        row[LEVEL_COLUMN] or DEFAULT_LEVEL,
        row["direction"],
        str(whole_number(row["committeeSize"], path, row[RUN_COLUMN], "committeeSize")),
        str(whole_number(row["quorumSize"], path, row[RUN_COLUMN], "quorumSize")),
    )


def read_runs(path: Path) -> list[dict[str, str]]:
    """The rows of runs.csv, each by the name of its column. An error that names the file when it is not there, is empty, or lacks a column the fit reads."""
    if not path.is_file():
        raise TableError(f"no {path}; run `yarn eval:post-process` first")
    with path.open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle, restval="")
        names = reader.fieldnames
        if names is None:
            raise TableError(f"{path} is empty; run `yarn eval:post-process` first")
        # The columns are read in more than one role (the asset tells the
        # entries and the group): each is named once.
        missing = dict.fromkeys(
            column for column in READ_COLUMNS if column not in names
        )
        if missing:
            raise TableError(
                f"{path} has no column {', '.join(missing)}: it is not the "
                "table of the measured runs"
            )
        return list(reader)


def cell_of(name: str, runs: list[Run], path: Path) -> Cell:
    """The runs of one cell. An error when they disagree on the number of entries: they are then not the runs of one cell."""
    for run in runs:
        if run.entries != runs[0].entries:
            raise TableError(
                f"{path}: the runs of the cell {name} do not hold one number "
                "of entries"
            )
    return Cell(name, runs[0].entries, runs)


def cells_by_group(
    runs: Sequence[dict[str, str]], path: Path
) -> list[tuple[Group, list[Cell]]]:
    """The runs the fit keeps, by group and by cell, the cells by size and by name and the groups in the order of a reader. A row whose group or size cannot be read is an error that names the file."""
    kept: dict[Group, dict[str, list[Run]]] = {}
    for row in runs:
        run = run_of(row, path)
        if run is None:
            continue
        kept.setdefault(group_of(row, path), {}).setdefault(run.cell, []).append(run)
    groups = [
        (
            group,
            sorted(
                (cell_of(name, cell_runs, path) for name, cell_runs in cells.items()),
                key=lambda cell: (cell.entries, cell.name),
            ),
        )
        for group, cells in kept.items()
    ]
    return sorted(groups, key=lambda entry: entry[0].order())


# ---- The rows of a group -----------------------------------------------------


class Points(NamedTuple):
    """The points a phase of a group is fitted on, and what they rest on."""

    # One per cell: the number of entries, and the median latency over the
    # runs of the cell.
    points: list[tuple[float, float]]
    # The latencies measured at each size, over the cells of that size.
    measured: dict[int, list[float]]


def points_of(cells: Sequence[Cell], phase: str) -> Points:
    """The points of a phase of a group: a cell that holds no latency of the phase has none."""
    points: list[tuple[float, float]] = []
    measured: dict[int, list[float]] = {}
    for cell in cells:
        latencies = [
            run.latencies[phase] for run in cell.runs if phase in run.latencies
        ]
        if not latencies:
            continue
        points.append((cell.entries, median(latencies)))
        measured.setdefault(cell.entries, []).extend(latencies)
    return Points(points, measured)


def span_text(sizes: tuple[float, ...]) -> str:
    """The sizes a half of the sizes holds, from its first to its last."""
    return f"{int(sizes[0])}-{int(sizes[-1])}"


def half_columns(halves: HalfSlopes) -> list[object]:
    """The eight columns of the diagnostic of linearity, for each half from its sizes to the interval of its cost per entry. Empty where the halves give no slope, and the interval empty where they give none."""
    columns: list[object] = []
    for slope in (halves.smaller, halves.larger):
        columns += [
            None if slope is None else span_text(slope.sizes),
            None if slope is None else slope.value,
            None if slope is None or slope.interval is None else slope.interval[0],
            None if slope is None or slope.interval is None else slope.interval[1],
        ]
    return columns


def row_of_phase(
    group: Group,
    phase: str,
    fitted: Fit,
    halves: HalfSlopes,
    points: Points,
    measured_sizes: Sequence[int],
    beyond: tuple[int, ...],
) -> list[list[object]]:
    """The rows of a group and a phase: one per measured size, then one per multiple of the largest."""
    largest = measured_sizes[-1]
    runs = sum(len(latencies) for latencies in points.measured.values())
    rows: list[list[object]] = []
    sizes: list[tuple[int, bool, int | None]] = [
        (size, False, None) for size in measured_sizes
    ]
    sizes += [(multiple * largest, True, multiple) for multiple in beyond]
    for size, is_beyond, multiple in sizes:
        # Never None: a fit that was not refused has a residual degree of
        # freedom, so every interval exists.
        prediction = fitted.prediction_interval(size)
        assert prediction is not None
        rows.append(
            [
                *group,
                phase,
                size,
                is_beyond,
                multiple,
                None if is_beyond else median(points.measured[size]),
                fitted.predicted(size),
                interval_kind(prediction),
                prediction.low,
                prediction.high,
                fitted.fixed_cost,
                fitted.cost_per_entry,
                fitted.fixed_cost_interval[0],
                fitted.fixed_cost_interval[1],
                fitted.cost_per_entry_interval[0],
                fitted.cost_per_entry_interval[1],
                fitted.degrees_of_freedom,
                fitted.residual_standard_error,
                fitted.r_squared,
                fitted.points,
                runs,
                *half_columns(halves),
                NOTE,
            ]
        )
    return rows


def line_of_phase(fitted: Fit, halves: HalfSlopes) -> str:
    """What stdout says of a line: its fixed cost and its cost per entry with their intervals, R squared, what it rests on, and the cost per entry of each half of the sizes."""

    def shown(value: float, interval: tuple[float, float] | None) -> str:
        if interval is None:
            return f"{value:.6g} (no interval)"
        return f"{value:.6g} [{interval[0]:.6g}, {interval[1]:.6g}]"

    r_squared = (
        "none" if fitted.r_squared is None else format(fitted.r_squared, ".6g")
    )
    text = (
        f"fixed cost {shown(fitted.fixed_cost, fitted.fixed_cost_interval)} ms; "
        f"cost per entry "
        f"{shown(fitted.cost_per_entry, fitted.cost_per_entry_interval)} ms; "
        f"R squared {r_squared}; {fitted.points} cells"
    )
    if halves.smaller is None or halves.larger is None:
        return f"{text}; no cost per entry by half, which needs four sizes"
    by_half = (
        f"cost per entry on {span_text(halves.smaller.sizes)} entries: "
        f"{shown(halves.smaller.value, halves.smaller.interval)} ms; "
        f"on {span_text(halves.larger.sizes)} entries: "
        f"{shown(halves.larger.value, halves.larger.interval)} ms"
    )
    if halves.smaller.interval is None:
        by_half += " (an interval needs five cells)"
    return f"{text}; {by_half}"


def rows_of_group(
    group: Group, cells: Sequence[Cell], beyond: tuple[int, ...]
) -> tuple[list[list[object]], list[str]]:
    """The rows of one group for extrapolation.csv, and the lines stdout says of it.

    The sizes of the group are counted before any phase: a group of fewer
    than three sizes gets no line for any phase, and one line says so.
    """
    label = group.label()
    sizes = sorted({cell.entries for cell in cells})
    if len(sizes) < MINIMUM_SIZES:
        named = ", ".join(str(size) for size in sizes)
        return [], [
            f"{label} | no fit: {len(sizes)} distinct sizes ({named}) and "
            f"a fit needs {MINIMUM_SIZES}"
        ]
    rows: list[list[object]] = []
    lines: list[str] = []
    for phase in PHASES:
        points = points_of(cells, phase)
        try:
            fitted = fit_through_sizes(points.points)
        except TooFewSizesError as refusal:
            lines.append(f"{label} | {phase} | no fit: {refusal}")
            continue
        measured_sizes = sorted(points.measured)
        halves = halved_slopes(points.points)
        rows += row_of_phase(
            group, phase, fitted, halves, points, measured_sizes, beyond
        )
        lines.append(f"{label} | {phase} | {line_of_phase(fitted, halves)}")
    return rows, lines


# ---- Writing the table -------------------------------------------------------


def number_text(value: float) -> str:
    """A number as the tables write it (eval-csv.ts, csvField): the shortest decimal that reads back as the same number, laid out as `String` lays out a number in TypeScript. A number that is not one (not a number, an infinity) is empty: it has no place in a table."""
    if not math.isfinite(value):
        return ""
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    mantissa, _, exponent = repr(abs(value)).partition("e")
    whole, _, fraction = mantissa.partition(".")
    # The digits without their point, and the power of ten they are
    # multiplied by. The trailing zeros of a float that is whole ('5.0')
    # count for nothing.
    digits = (whole + fraction).lstrip("0")
    stripped = digits.rstrip("0")
    power = (
        (int(exponent) if exponent else 0)
        - len(fraction)
        + len(digits)
        - len(stripped)
    )
    digits = stripped or "0"
    count = len(digits)
    # The number is digits * 10 ** (place - count). Where the point goes,
    # and when the exponent is written, is what the conversion of a number
    # to a string does in ECMAScript.
    place = count + power
    if count <= place <= 21:
        return sign + digits + "0" * (place - count)
    if 0 < place <= 21:
        return sign + digits[:place] + "." + digits[place:]
    if -6 < place <= 0:
        return sign + "0." + "0" * -place + digits
    power_of_ten = place - 1
    return (
        sign
        + (digits if count == 1 else digits[0] + "." + digits[1:])
        + "e"
        + ("+" if power_of_ten >= 0 else "-")
        + str(abs(power_of_ten))
    )


def field(value: object) -> str:
    """One field of the table as it is written: RFC 4180, as the other tables are written."""
    if value is None:
        text = ""
    elif isinstance(value, bool):
        text = "true" if value else "false"
    elif isinstance(value, int):
        text = str(value)
    elif isinstance(value, float):
        text = number_text(value)
    else:
        text = str(value)
    if any(character in text for character in '",\r\n'):
        return '"' + text.replace('"', '""') + '"'
    return text


def write_table(path: Path, rows: Sequence[Sequence[object]]) -> None:
    """Writes the table to a temporary file and renames it once every line is in it, so that a run that fails midway leaves the table of the run before whole."""
    partial = path.with_name(path.name + PARTIAL_SUFFIX)
    lines = [",".join(field(value) for value in row) + "\n" for row in (COLUMNS, *rows)]
    partial.write_text("".join(lines), encoding="utf-8", newline="")
    partial.rename(path)


def extrapolated(
    runs: Sequence[dict[str, str]], path: Path, beyond: tuple[int, ...]
) -> tuple[list[list[object]], list[str]]:
    """The rows of extrapolation.csv off the rows of runs.csv, and the lines stdout says: one per group and phase, or one per group that got no fit."""
    rows: list[list[object]] = []
    lines: list[str] = []
    for group, cells in cells_by_group(runs, path):
        of_group, said = rows_of_group(group, cells, beyond)
        rows += of_group
        lines += said
    return rows, lines


def refused(message: str) -> int:
    """Says on stderr what could not be read, then how the script is called, and gives the exit code 2: a table that is not there is most often a directory given wrong."""
    print(f"extrapolate.py: {message}", file=sys.stderr)
    print(f"usage: {USAGE}", file=sys.stderr)
    return 2


def write_table_with_header(
    path: Path, header: Sequence[str], rows: Sequence[Sequence[object]]
) -> None:
    partial = path.with_name(path.name + PARTIAL_SUFFIX)
    lines = [",".join(field(value) for value in row) + "\n" for row in (header, *rows)]
    partial.write_text("".join(lines), encoding="utf-8", newline="")
    partial.rename(path)


SHAPES_LOGLOG_COLUMNS = (
    "ledger",
    "asset",
    "level",
    "contracts",
    "phase",
    "cells",
    "distinctSizes",
    "fixedCostMs",
    "costPerEntryMs",
    "rSquaredLinear",
    "log10Intercept",
    "powerExponent",
    "powerExponentLow",
    "powerExponentHigh",
    "rSquaredLogLog",
)

BATCHING_FORMULA_COLUMNS = (
    "kind",
    "ledger",
    "level",
    "stageBatchSize",
    "packedBatching",
    "stagingCallers",
    "entries",
    "medianTotalMs",
    "medianStageMs",
    "medianStageGasPerEntry",
    "analyticalBitmapSlots",
    "actualBoolMappingSlots",
    "analyticalSlotSavingsRatio",
    "alphaFixedMs",
    "betaPerEntryMs",
    "gammaPerMemberMs",
)


def write_auxiliary_fits(
    raw_rows: Sequence[dict[str, str]], path: Path, csv_dir: Path
) -> None:
    """Writes per-shape + log-log fits and batch/caller/bitmap/formula decompositions."""
    committed = [
        r
        for r in raw_rows
        if r.get(STATUS_COLUMN) == "committed"
        and r.get(RUN_COLUMN, "").rsplit("/", 1)[-1].startswith("run-")
        and not r.get(FAULT_COLUMN)
        and not r.get(ABORT_COLUMN)
        and (not r.get(CONFLICTS_COLUMN) or r.get(CONFLICTS_COLUMN) == "0")
    ]
    # 1. Per-shape (grouped by contracts count + pooled "all") and log-log fits.
    shape_rows: list[list[object]] = []
    primary = [r for r in committed if is_primary_sweep_row(r)]
    by_shape_group: dict[tuple[str, str, str, str], dict[str, list[tuple[int, float]]]] = {}
    for row in primary:
        entries = entries_of(row, path)
        level = row.get(LEVEL_COLUMN) or DEFAULT_LEVEL
        asset = row.get(ASSET_COLUMN) or DEFAULT_ASSET
        ledger = row.get("ledger", "")
        contracts = row.get(CONTRACTS_COLUMN, "1")
        if row.get("committeeSize") != "4":
            continue
        for shape_key in ("all", contracts):
            key = (ledger, asset, level, shape_key)
            cell_map = by_shape_group.setdefault(key, {})
            if row.get("totalMs"):
                cell_map.setdefault(row[CELL_COLUMN], []).append(
                    (entries, float(row["totalMs"]))
                )
    for (ledger, asset, level, contracts), cell_map in sorted(by_shape_group.items()):
        pts = [
            (float(vals[0][0]), median(v for _, v in vals))
            for _, vals in sorted(cell_map.items())
            if vals
        ]
        sizes = sorted({p[0] for p in pts})
        if len(sizes) < 2:
            continue
        lin = fit_line(pts)
        ll = fit_loglog(pts)
        shape_rows.append(
            [
                ledger,
                asset,
                level,
                contracts,
                "totalMs",
                len(pts),
                len(sizes),
                lin.fixed_cost,
                lin.cost_per_entry,
                lin.r_squared,
                None if ll is None else ll.intercept,
                None if ll is None else ll.exponent,
                None if ll is None or ll.exponent_interval is None else ll.exponent_interval[0],
                None if ll is None or ll.exponent_interval is None else ll.exponent_interval[1],
                None if ll is None else ll.r_squared,
            ]
        )
    write_table_with_header(csv_dir / SHAPES_LOGLOG_TABLE, SHAPES_LOGLOG_COLUMNS, shape_rows)

    # 2. Batch-size, packed-batching, analytical packed-digest bitmap savings, callers, and latency formula terms.
    batch_rows: list[list[object]] = []
    # Estimate gamma_per_member from N sweep on each ledger.
    gamma_by_ledger: dict[str, float] = {}
    for ledger in ("evm-evm", "evm-fabric", "fabric-evm", "fabric-fabric"):
        n_cells: dict[int, list[float]] = {}
        for r in primary:
            if (
                r.get("ledger") == ledger
                and (r.get(LEVEL_COLUMN) or DEFAULT_LEVEL) == "packed"
                and entries_of(r, path) == 1000
                and r.get("totalMs")
            ):
                n_cells.setdefault(int(float(r["committeeSize"])), []).append(
                    float(r["totalMs"])
                )
        if len(n_cells) >= 2:
            n_pts = [(float(n), median(vals)) for n, vals in sorted(n_cells.items())]
            gamma_by_ledger[ledger] = fit_line(n_pts).cost_per_entry

    alpha_beta: dict[tuple[str, str], tuple[float, float]] = {}
    for (ledger, _asset, level, shape_key), cell_map in by_shape_group.items():
        if shape_key != "all":
            continue
        pts = [(float(vals[0][0]), median(v for _, v in vals)) for vals in cell_map.values() if vals]
        if len({p[0] for p in pts}) >= 2:
            lin = fit_line(pts)
            alpha_beta[(ledger, level)] = (lin.fixed_cost, lin.cost_per_entry)

    by_cfg: dict[tuple[str, str, int, bool, int, int], list[dict[str, str]]] = {}
    for r in committed:
        if r.get("memberExecutionMode") == "multiprocess" or r.get("viewCheck") == "none":
            continue
        if r.get("committeeSize") != "4":
            continue
        ent = entries_of(r, path)
        lvl = r.get(LEVEL_COLUMN) or DEFAULT_LEVEL
        bs = int(float(r.get("stageBatchSize") or "16"))
        pb = r.get("packedBatching") == "true"
        wc = int(float(r.get("stagingCallers") or "1"))
        by_cfg.setdefault((r.get("ledger", ""), lvl, bs, pb, wc, ent), []).append(r)

    for (ledger, lvl, bs, pb, wc, ent), group_runs in sorted(by_cfg.items()):
        totals = [float(r["totalMs"]) for r in group_runs if r.get("totalMs")]
        stages = [float(r["stageMs"]) for r in group_runs if r.get("stageMs")]
        stage_gases = [
            (float(r.get("gasStage") or "0") + float(r.get("gasStageBatch") or "0")) / ent
            for r in group_runs
            if ent > 0 and (r.get("gasStage") or r.get("gasStageBatch"))
        ]
        bitmap_slots = math.ceil(ent / 256) if lvl == "packed-digest" else None
        bool_slots = ent if lvl == "packed-digest" else None
        savings = (
            float(bool_slots) / float(bitmap_slots)
            if bitmap_slots and bool_slots
            else None
        )
        ab = alpha_beta.get((ledger, lvl))
        batch_rows.append(
            [
                "batch-caller-cell",
                ledger,
                lvl,
                bs,
                pb,
                wc,
                ent,
                median(totals) if totals else None,
                median(stages) if stages else None,
                median(stage_gases) if stage_gases else None,
                bitmap_slots,
                bool_slots,
                savings,
                None if ab is None else ab[0],
                None if ab is None else ab[1],
                gamma_by_ledger.get(ledger),
            ]
        )
    write_table_with_header(csv_dir / BATCHING_FORMULA_TABLE, BATCHING_FORMULA_COLUMNS, batch_rows)


def main(argv: Sequence[str] | None = None) -> int:
    arguments = parse_arguments(argv)
    # The directory as the scripts of the package name it (path.resolve of
    # Node): absolute and without `..`, with its symbolic links as they are.
    directory = Path(os.path.abspath(arguments.report_dir))
    fit_module.CONFIDENCE = arguments.confidence
    runs_path = directory / CSV_DIRECTORY_NAME / RUNS_TABLE
    table_path = runs_path.with_name(EXTRAPOLATION_TABLE)
    try:
        raw_runs = read_runs(runs_path)
        rows, lines = extrapolated(raw_runs, runs_path, arguments.beyond)
        write_table(table_path, rows)
        write_auxiliary_fits(raw_runs, runs_path, runs_path.parent)
    except TableError as error:
        return refused(str(error))
    except OSError as error:
        return refused(f"{runs_path}: {error.strerror}")
    for line in lines:
        print(line)
    if not rows:
        print("no group has three sizes: the table holds its header alone")
    print(f"The extrapolation is in {table_path}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
