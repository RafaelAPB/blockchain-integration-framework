"""The tables of the campaign as arrays, and the statistics a panel draws.

A table is read into a ``Table``: its header, as the file names its columns,
and each of its columns as one array. A column whose cells that are not
empty all hold a number is an array of floats, with ``nan`` where a cell is
empty; any other is an array of text, with ``""`` where a cell is empty.

The tables are those that post-process.ts writes under ``csv/`` in a
directory of reports (eval-csv.ts), and extrapolation.csv, which
extrapolate.py writes beside them. They are read with the standard library
and numpy: the environment of the campaign has no pandas.

A block is identified as cells.csv and runs.csv name one together: its
ledger, its asset, its level, its number of entries, its committee and its
quorum, and the fault it runs with, the members at fault and its wait (the
columns of cells.csv); and the shape of its scope, which runs.csv holds in
``keys``, ``contracts`` and ``holdersPerContract`` and which tells two blocks
of one number of entries apart. runs.csv names the level under
``migrationGranularity``, and holds the entries of a block in the columns of
its scope, as scopeEntriesOf counts them (experiments.ts): the balances of
the holders of each contract for the token, and the records and one nonce
per contract for the oracle.

Every figure of a latency, a throughput or a cost draws the committed
measured runs of the blocks that ran without a fault, a fabricated view or
an abort asked for: ``measured``. The blocks with a fault are in the exit
frame, off exit.csv.

The statistics are those of the reports (eval-statistics.ts): the median of
a sample; its interval by order statistics, which holds whatever the
distribution of the runs is (the k-th and the (n + 1 - k)-th smallest values
for the largest k whose coverage reaches the level, which at 95 percent is
the sixth and the fifteenth of twenty runs); and the coefficient of
variation, the sample standard deviation over the mean. A line is fitted by
ordinary least squares with the intervals of Student's t that fit.py
computes, so that a figure and an extrapolation agree on a number.

Nothing is done at import.
"""

from __future__ import annotations

import csv
import functools
import math
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import NamedTuple

import numpy as np

# ---- The tables ------------------------------------------------------------------

CSV_DIRECTORY = "csv"
RUNS_TABLE = "runs.csv"
CALLS_TABLE = "calls.csv"
RECEIPTS_TABLE = "receipts.csv"
CELLS_TABLE = "cells.csv"
EXIT_TABLE = "exit.csv"
EXTRAPOLATION_TABLE = "extrapolation.csv"

# The columns that identify a block: those of cells.csv, and the columns of
# the scope of runs.csv that tell two blocks of one number of entries apart,
# as two shapes of the state are (ten contracts of ten holders and one of a
# hundred hold a hundred entries each). A table that holds one of them under
# another name, or not at all, is read in ``cell_columns``.
CELL_COLUMNS = (
    "ledger",
    "asset",
    "level",
    "entries",
    "keys",
    "contracts",
    "holdersPerContract",
    "committeeSize",
    "quorumSize",
    "fault",
    "faultyMembers",
    "waitSeconds",
)

# What a block whose columns are empty is taken to be: what the tables write
# for it (eval-csv.ts, variableValues).
DEFAULT_ASSET = "oracle"
TOKEN_ASSET = "token"
DEFAULT_TOKEN_HOLDERS = 10
DEFAULT_LEVEL = "packed"

# The two columns of the time of the verifier carry the name the tables gave
# it. A figure and a data file name it the verifier.
VERIFIER_COLUMNS = {
    "verification": "judgeVerificationMs",
    "blame": "judgeBlameMs",
}

# The confidence level of the interval of the median, and of a fit.
INTERVAL_LEVEL = 0.95


class TableError(Exception):
    """A table that cannot be read: not there, unreadable to its end, empty, or without a column asked for."""

    def __init__(self, path: Path, reason: str) -> None:
        super().__init__(f"{path}: {reason}")
        self.path = path
        self.reason = reason


def _number(text: object) -> float:
    """A cell as a number; nan where it is empty or holds none."""
    try:
        value = float(text)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return math.nan
    # A text that parses and is not a number (nan, inf) is not a number of a
    # table: the tables write none for it.
    return value if math.isfinite(value) else math.nan


def _short(value: float) -> str:
    """A number as the shortest text that reads back as it: a whole number without its point."""
    return str(int(value)) if value.is_integer() and abs(value) < 1e15 else f"{value:g}"


def _column(values: list[str]) -> np.ndarray:
    """A column as an array: of floats, with nan where a cell is empty, where every cell that is not empty holds a number; of text otherwise, and when every cell is empty."""
    numbers = np.full(len(values), np.nan)
    some = False
    for at, text in enumerate(values):
        if text == "":
            continue
        try:
            value = float(text)
        except ValueError:
            break
        if not math.isfinite(value):
            break
        numbers[at] = value
        some = True
    else:
        if some:
            return numbers
    # The text of a column repeats from row to row (a ledger, a name of
    # run): one object serves every row that holds it.
    seen: dict[str, str] = {}
    return np.array(
        [seen.setdefault(text, text) for text in values], dtype=object
    )


class Table:
    """A CSV table in memory: its header, and its columns as arrays of one length, the rows of the table."""

    def __init__(
        self, name: str, header: Sequence[str], columns: dict[str, np.ndarray]
    ) -> None:
        self.name = name
        self.header = list(header)
        self.columns = dict(columns)

    def __len__(self) -> int:
        """The rows of the table."""
        for array in self.columns.values():
            return int(array.size)
        return 0

    def empty(self) -> Table:
        """The table with none of its rows: its header and its columns as they are."""
        return Table(
            self.name, self.header, {name: array[:0] for name, array in self.columns.items()}
        )

    def has(self, column: str) -> bool:
        """Whether the table holds the column."""
        return column in self.columns

    def column(self, column: str) -> np.ndarray:
        """One column of the table as it was read."""
        try:
            return self.columns[column]
        except KeyError:
            raise TableError(Path(self.name), f"has no column {column}") from None

    def numbers(self, column: str) -> np.ndarray:
        """One column as floats: nan where a cell is empty or holds no number."""
        array = self.column(column)
        if array.dtype.kind in "fiu":
            return array.astype(float)
        return np.array([_number(text) for text in array], dtype=float)

    def texts(self, column: str) -> np.ndarray:
        """One column as text: "" where a cell is empty. A column of numbers gives each number shortly (`4`, and not `4.0`)."""
        array = self.column(column)
        if array.dtype.kind in "fiu":
            return np.array(
                [
                    _short(value) if not math.isnan(value) else ""
                    for value in array.astype(float)
                ],
                dtype=object,
            )
        return array

    def take(self, rows: np.ndarray) -> Table:
        """The rows of the table at the positions, in their order."""
        return Table(
            self.name,
            self.header,
            {name: array[rows] for name, array in self.columns.items()},
        )


def read_table(path: Path, columns: Sequence[str] | None = None) -> Table:
    """Reads a CSV table into a ``Table``.

    The table is RFC 4180, as the post-processing writes it. ``columns``
    keeps those alone: the tables of the calls and of the receipts hold
    millions of cells, and a figure reads four of their columns. The header
    names every column all the same. A row with fewer fields than the header
    leaves the rest empty, as DictReader does.

    An error, ``TableError``, when the file is not there, cannot be read to
    its end, is empty, or lacks a column asked for.
    """
    kept = None if columns is None else list(dict.fromkeys(columns))
    header: list[str] | None = None
    held: dict[str, list[str]] = {}
    try:
        with path.open(newline="", encoding="utf-8") as handle:
            reader = csv.reader(handle)
            for row in reader:
                if not row:
                    continue
                if header is None:
                    header = row
                    names = header if kept is None else kept
                    missing = [column for column in names if column not in header]
                    if missing:
                        raise TableError(
                            path, f"has no column {', '.join(missing)}"
                        )
                    wanted = [header.index(column) for column in names]
                    held = {column: [] for column in names}
                    continue
                if len(row) < len(header):
                    row = row + [""] * (len(header) - len(row))
                for column, at in zip(held, wanted):
                    held[column].append(row[at])
    except FileNotFoundError:
        raise TableError(path, "is not there") from None
    except OSError as error:
        raise TableError(path, error.strerror or str(error)) from error
    except csv.Error as error:
        raise TableError(path, str(error)) from error
    except UnicodeDecodeError:
        raise TableError(path, "is not text in UTF-8") from None
    if header is None:
        raise TableError(path, "is empty")
    return Table(
        path.name, header, {column: _column(values) for column, values in held.items()}
    )


class Tables(NamedTuple):
    """The tables of a directory of reports, each as it could be read."""

    directory: Path
    runs: Table | None
    calls: Table | None
    receipts: Table | None
    cells: Table | None
    exit: Table | None
    extrapolation: Table | None
    # The tables that could not be read, and why: absent, or unreadable.
    unreadable: tuple[str, ...]

    def any(self) -> bool:
        """Whether one table at least could be read."""
        return any(
            table is not None
            for table in (
                self.runs,
                self.calls,
                self.receipts,
                self.cells,
                self.exit,
                self.extrapolation,
            )
        )


# The columns a figure reads of the two tables off the operation logs.
CALLS_COLUMNS = ("run", "kind", "method", "durationMs")
RECEIPTS_COLUMNS = ("run", "entryPoint", "gasUsed")


def read_tables(report_dir: Path) -> Tables:
    """Reads the tables of a directory of reports, as far as they are there.

    The six tables are looked for under ``csv/``. extrapolation.csv is
    looked for under ``csv/``, where extrapolate.py writes it, and beside
    it. A table that is not there or cannot be read is None, and
    ``unreadable`` says which, and why.
    """
    directory = report_dir / CSV_DIRECTORY

    def read(path: Path, columns: Sequence[str] | None = None) -> Table | None:
        """The table at the path, or None with its saying in the problems."""
        try:
            return read_table(path, columns)
        except TableError as error:
            problems.append(f"{path.relative_to(report_dir)} {error.reason}")
            return None

    problems: list[str] = []
    extrapolation = read(directory / EXTRAPOLATION_TABLE)
    if extrapolation is None and problems[-1].endswith("is not there"):
        # Not under csv/: beside it, as the campaign names it. When it is
        # nowhere, it is said once.
        problems.pop()
        extrapolation = read(report_dir / EXTRAPOLATION_TABLE)
        if (
            extrapolation is None
            and problems
            and problems[-1].endswith("is not there")
        ):
            problems.pop()
            problems.append(f"{EXTRAPOLATION_TABLE} is not there")
    return Tables(
        directory=directory,
        runs=read(directory / RUNS_TABLE),
        calls=read(directory / CALLS_TABLE, CALLS_COLUMNS),
        receipts=read(directory / RECEIPTS_TABLE, RECEIPTS_COLUMNS),
        cells=read(directory / CELLS_TABLE),
        exit=read(directory / EXIT_TABLE),
        extrapolation=extrapolation,
        unreadable=tuple(problems),
    )


# ---- Selecting rows --------------------------------------------------------------


class _Empty:
    """The empty field of a column, as a selection asks for it."""

    def __repr__(self) -> str:
        return "EMPTY"


EMPTY = _Empty()


def empty(array: np.ndarray) -> np.ndarray:
    """A mask of the rows whose cell is empty: nan in a column of numbers, "" in one of text."""
    if array.dtype.kind in "fiu":
        return np.isnan(array)
    return array == ""


def _holds(array: np.ndarray, value: object) -> np.ndarray:
    """A mask of the rows whose array holds the value, or one of a tuple of values."""
    if value is EMPTY:
        return empty(array)
    if isinstance(value, tuple):
        if not value:
            return np.zeros(array.size, dtype=bool)
        return np.logical_or.reduce([_holds(array, one) for one in value])
    if array.dtype.kind in "fiu":
        number = _number(value)
        return np.zeros(array.size, dtype=bool) if math.isnan(number) else array == number
    return array == value


def levels(table: Table) -> np.ndarray:
    """The level of each row: its column ``level`` or ``migrationGranularity``, and packed where the block names none."""
    for name in ("level", "migrationGranularity"):
        if table.has(name):
            return np.array(
                [text or DEFAULT_LEVEL for text in table.texts(name)], dtype=object
            )
    return np.full(len(table), DEFAULT_LEVEL, dtype=object)


def assets(table: Table) -> np.ndarray:
    """The asset of each row: its column ``asset``, and the oracle where the block names none."""
    if not table.has("asset"):
        return np.full(len(table), DEFAULT_ASSET, dtype=object)
    return np.array(
        [text or DEFAULT_ASSET for text in table.texts("asset")], dtype=object
    )


def entries(table: Table) -> np.ndarray:
    """The entries of the scope of the block of each row, as scopeEntriesOf counts them; nan where the table holds no columns to count them from.

    The balances of the holders of each contract for the token, with ten
    holders where the block names none; the records and one nonce per
    contract for the oracle.
    """
    if not (table.has("contracts") and table.has("keys")):
        return np.full(len(table), np.nan)
    contracts = table.numbers("contracts")
    keys = table.numbers("keys")
    holders = (
        table.numbers("holdersPerContract")
        if table.has("holdersPerContract")
        else np.full(len(table), np.nan)
    )
    return np.where(
        assets(table) == TOKEN_ASSET,
        np.where(np.isnan(holders), float(DEFAULT_TOKEN_HOLDERS), holders) * contracts,
        keys + contracts,
    )


def committees(table: Table) -> np.ndarray:
    """The size of the committee of each row, and nan where the table holds none."""
    if not table.has("committeeSize"):
        return np.full(len(table), np.nan)
    return table.numbers("committeeSize")


def quorums(table: Table) -> np.ndarray:
    """The quorum of the committee of each row, and nan where the table holds none."""
    if not table.has("quorumSize"):
        return np.full(len(table), np.nan)
    return table.numbers("quorumSize")


def select(table: Table, **conditions: object) -> Table:
    """The rows of a table by what they hold.

    A condition names a column of the table, or what the table says of it:
    ``level`` is its column ``level`` or ``migrationGranularity``;
    ``committee`` is the size of the committee, or a pair ``(size, quorum)``;
    ``asset`` and ``entries`` are read as a block is identified. A value is
    one value, a tuple of them (any one), or ``EMPTY`` for an empty field. A
    variable left out is left free.

        select(runs, ledger="evm-evm", level="digest", committee=(4, 3), fault=EMPTY)
    """
    mask = np.ones(len(table), dtype=bool)
    for name, value in conditions.items():
        if name == "committee" and isinstance(value, tuple) and not table.has(name):
            size, quorum = value
            mask &= _holds(committees(table), size) & _holds(quorums(table), quorum)
            continue
        if not table.has(name):
            derived = {
                "level": levels,
                "asset": assets,
                "entries": entries,
                "committee": committees,
                "quorum": quorums,
            }
            if name not in derived:
                raise TableError(Path(table.name), f"has no column {name}")
            mask &= _holds(derived[name](table), value)
            continue
        mask &= _holds(table.column(name), value)
    return table.take(np.flatnonzero(mask))


def measured(table: Table) -> Table:
    """The committed measured runs of the blocks that ran without a fault, a fabricated view or an abort asked for: the rows every figure of a latency, a throughput or a cost draws.

    The reporter names a warm-up ``<cell>/warmup-N`` and a measured run
    ``<cell>/run-N``: the warm-ups are never drawn. A block with a fault is
    measured for how its runs exit, which is exit.csv and the exit frame.
    A table without the column ``status`` is not the table of the measured
    runs, and has none of their rows.
    """
    if not table.has("status"):
        return table.empty()
    rows = select(table, status="committed")
    if rows.has("run"):
        runs = rows.texts("run")
        rows = rows.take(
            np.flatnonzero(
                np.array(
                    [
                        name.rsplit("/", 1)[-1].startswith("run-")
                        for name in runs
                    ],
                    dtype=bool,
                )
            )
        )
    for column in ("fault", "abortAt"):
        if rows.has(column):
            rows = rows.take(np.flatnonzero(empty(rows.column(column))))
    if rows.has("conflicts"):
        conflicts = rows.column("conflicts")
        none = empty(conflicts)
        if conflicts.dtype.kind in "fiu":
            none |= conflicts == 0
        else:
            none |= conflicts == "0"
        rows = rows.take(np.flatnonzero(none))
    # Exclude auxiliary sub-sweeps (batch-size, duplicate/multi-caller,
    # viewCheck=none, multiprocess) from primary size/committee panels.
    if rows.has("packedBatching"):
        rows = rows.take(np.flatnonzero(rows.texts("packedBatching") != "true"))
    if rows.has("duplicateStagingCallers"):
        rows = rows.take(
            np.flatnonzero(rows.texts("duplicateStagingCallers") != "true")
        )
    for bs_col in ("batchSize", "stageBatchSize"):
        if rows.has(bs_col):
            bs = rows.texts(bs_col)
            rows = rows.take(np.flatnonzero(np.isin(bs, ("", "16", "16.0"))))
    if rows.has("stagingCallers"):
        wc = rows.texts("stagingCallers")
        rows = rows.take(np.flatnonzero(np.isin(wc, ("", "1", "1.0"))))
    if rows.has("viewCheck"):
        rows = rows.take(np.flatnonzero(rows.texts("viewCheck") != "none"))
    if rows.has("memberExecutionMode"):
        rows = rows.take(
            np.flatnonzero(rows.texts("memberExecutionMode") != "multiprocess")
        )
    return rows


def measured_all(table: Table) -> Table:
    """Committed measured runs without faults, including batch/caller/multiprocess sub-sweeps."""
    if not table.has("status"):
        return table.empty()
    rows = select(table, status="committed")
    if rows.has("run"):
        runs = rows.texts("run")
        rows = rows.take(
            np.flatnonzero(
                np.array(
                    [name.rsplit("/", 1)[-1].startswith("run-") for name in runs],
                    dtype=bool,
                )
            )
        )
    for column in ("fault", "abortAt"):
        if rows.has(column):
            rows = rows.take(np.flatnonzero(empty(rows.column(column))))
    if rows.has("conflicts"):
        conflicts = rows.column("conflicts")
        none = empty(conflicts)
        if conflicts.dtype.kind in "fiu":
            none |= conflicts == 0
        else:
            none |= conflicts == "0"
        rows = rows.take(np.flatnonzero(none))
    return rows


# ---- Blocks and groups -----------------------------------------------------------


def cell_columns(table: Table) -> dict[str, np.ndarray]:
    """The arrays that identify a block in a table, by the names of ``CELL_COLUMNS``: the columns of cells.csv beside those of the scope of runs.csv.

    A column the table holds under another name is derived (the level, the
    asset, the entries), and one it holds not at all is read as empty: the
    exit table has no columns of shape, and its blocks stand on one shape.
    """
    derived = {
        "asset": assets,
        "level": levels,
        "entries": entries,
        "committeeSize": committees,
        "quorumSize": quorums,
    }
    arrays: dict[str, np.ndarray] = {}
    for name in CELL_COLUMNS:
        if table.has(name):
            arrays[name] = table.column(name)
        elif name in derived:
            arrays[name] = derived[name](table)
        else:
            arrays[name] = np.full(len(table), "", dtype=object)
    return arrays


def _key(value: object) -> object:
    """A value of a key of a group: its number or its text, and None where there is none (no number, or empty text)."""
    if isinstance(value, np.floating):
        value = float(value)
    if isinstance(value, np.integer):
        value = int(value)
    if value is None or value == "":
        return None
    if isinstance(value, float) and math.isnan(value):
        return None
    return value


def _order(key: tuple) -> tuple:
    return tuple((0, 0.0) if value is None else (1, value) for value in key)


def groups(table: Table, by: Mapping[str, np.ndarray]) -> list[tuple[tuple, np.ndarray]]:
    """The rows of a table under the values of the arrays ``by`` names: one ``(key, rows)`` for each combination of their values, the keys in order.

    A key holds the values in the order of ``by``, and None where an array
    holds none: two rows with no value there are of one group.
    """
    names = list(by)
    if not names:
        return [((), np.arange(len(table)))]
    held: dict[tuple, list[int]] = {}
    columns = [by[name] for name in names]
    for at, values in enumerate(zip(*columns)):
        held.setdefault(tuple(_key(value) for value in values), []).append(at)
    return [
        (key, np.array(rows, dtype=int))
        for key, rows in sorted(held.items(), key=lambda item: _order(item[0]))
    ]


def cells(table: Table) -> list[tuple[tuple, np.ndarray]]:
    """The rows of a table by the block they belong to, the blocks in order: one ``(key, rows)`` per block, the key holding the values of ``CELL_COLUMNS``, in their order."""
    return groups(table, cell_columns(table))


def cell_count(table: Table) -> int:
    """How many blocks the rows of a table belong to: by their names where the table has them, and else as its columns identify them."""
    if table.has("cell"):
        return int(np.unique(table.texts("cell")).size)
    return len(cells(table))


def sweep_committee(table: Table) -> tuple[int, int] | None:
    """The committee of the experiment on the number of entries: the one whose blocks span the most numbers of entries, as ``(size, quorum)``; none without a run.

    The second experiment varies the committee at one number of entries
    alone, so its blocks are told from those of the first by this rule,
    without a figure knowing the committee of the campaign. Of two committees
    that span as many, the smaller is taken.
    """
    spans: dict[tuple[int, int], set[int]] = {}
    for key, _ in groups(
        table,
        {"committee": committees(table), "quorum": quorums(table), "entries": entries(table)},
    ):
        size, quorum, count = key
        if size is None or quorum is None or count is None:
            continue
        spans.setdefault((int(size), int(quorum)), set()).add(int(count))
    if not spans:
        return None
    return min(spans, key=lambda committee: (-len(spans[committee]), committee))


# ---- Statistics ------------------------------------------------------------------


def finite(values: Iterable[object]) -> np.ndarray:
    """The numbers among the values: nan and an infinity are left out."""
    if isinstance(values, np.ndarray) and values.dtype.kind == "f":
        return values[~np.isnan(values) & np.isfinite(values)]
    return np.array(
        [number for number in (_number(value) for value in values) if not math.isnan(number)],
        dtype=float,
    )


def median(values: Iterable[object]) -> float | None:
    """The median of the numbers among the values: the middle one of the ordered values, the mean of the two middle ones when they are an even number; none when there is none."""
    some = finite(values)
    return float(np.median(some)) if some.size else None


def median_interval_with_coverage(
    values: Iterable[object], level: float | None = None
) -> tuple[float, float, float] | None:
    """The narrowest order-statistic interval of the median reaching `level`, or the full range [x_(1), x_(n)] with its exact obtained coverage when n >= 2 falls short of `level`; None only when n < 2."""
    target = INTERVAL_LEVEL if level is None else level
    ordered = np.sort(finite(values))
    n = int(ordered.size)
    if n < 2:
        return None
    best: tuple[float, float, float] | None = None
    for k in range(1, (n + 1) // 2 + 1):
        below = sum(math.comb(n, at) for at in range(k))
        coverage = 1.0 - 2.0 * below / 2**n
        if coverage < target:
            break
        best = (float(ordered[k - 1]), float(ordered[n - k]), coverage)
    if best is not None:
        return best
    return (float(ordered[0]), float(ordered[n - 1]), 1.0 - 2.0 / 2**n)


def median_interval(
    values: Iterable[object], level: float | None = None
) -> tuple[float, float] | None:
    """The obtained order-statistic interval (low, high) for n >= 2; None when n < 2."""
    res = median_interval_with_coverage(values, level)
    return None if res is None else (res[0], res[1])


def coefficient_of_variation(values: Iterable[object]) -> float | None:
    """The coefficient of variation, the sample standard deviation over the mean; none with fewer than two values, or when the mean is zero."""
    some = finite(values)
    if some.size < 2:
        return None
    mean = float(some.mean())
    if mean == 0.0:
        return None
    return float(np.std(some, ddof=1)) / mean


class Stat(NamedTuple):
    """What a panel draws of a sample: its median, its obtained interval, how many values there are, the coefficient of variation, and the exact obtained confidence coverage."""

    median: float
    low: float | None
    high: float | None
    count: int
    cv: float | None
    coverage: float | None = None


def stats(values: Iterable[object]) -> Stat | None:
    """The median of a sample with its obtained interval, exact coverage, and coefficient of variation; none when the sample is empty."""
    some = finite(values)
    if not some.size:
        return None
    interval = median_interval_with_coverage(some)
    return Stat(
        float(np.median(some)),
        None if interval is None else interval[0],
        None if interval is None else interval[1],
        int(some.size),
        coefficient_of_variation(some),
        None if interval is None else interval[2],
    )


# ---- Student's t ---------------------------------------------------------------

HALF_CIRCLE = math.pi / 2.0


def _cosine_integral(theta: float, power: int) -> float:
    """The integral from 0 to theta of the cosine to a whole power: the reduction that integration by parts gives, from the powers 0 and 1 up."""
    if power == 0:
        return theta
    sine = math.sin(theta)
    cosine = math.cos(theta)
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
def _half_circle_integral(power: int) -> float:
    return _cosine_integral(HALF_CIRCLE, power)


def student_t_cdf(t: float, degrees: int) -> float:
    """The probability that Student's t with that many degrees of freedom is at most t.

    Under ``t = sqrt(degrees) tan(theta)`` the density of the law is the
    cosine to the power (degrees - 1), up to a constant, and the constant is
    fixed by the integral over the half circle. It is the closed form fit.py
    computes, for a whole number of degrees.
    """
    theta = math.atan(t / math.sqrt(degrees))
    power = degrees - 1
    return 0.5 + _cosine_integral(theta, power) / (2.0 * _half_circle_integral(power))


@functools.lru_cache(maxsize=None)
def t975(degrees: int) -> float:
    """The 0.975 quantile of Student's t, which spans the 95 percent interval of an estimate: the t the law is under with that probability, found by halving the interval that holds it."""
    low = 0.0
    high = 1.0
    while student_t_cdf(high, degrees) < 0.975:
        low = high
        high *= 2.0
    while True:
        middle = low + (high - low) / 2.0
        if middle <= low or middle >= high:
            # No number lies between the two ends.
            return middle
        if student_t_cdf(middle, degrees) < 0.975:
            low = middle
        else:
            high = middle


# ---- The fit of a line ----------------------------------------------------------


class Fit(NamedTuple):
    """A line fitted by ordinary least squares through points ``(size, latency)``: the fixed cost (the intercept) and the cost per member (the slope), with what stands beside them.

    An interval needs the variance of the residuals, which needs one degree
    of freedom more than the two coefficients: two points give the line and
    no interval.
    """

    fixed: float
    per_member: float
    fixed_interval: tuple[float, float] | None
    per_member_interval: tuple[float, float] | None
    degrees_of_freedom: int
    # The points the line rests on, one per size.
    sizes: int


def fit_line(points: Sequence[tuple[float, float]]) -> Fit | None:
    """The least squares line through the points ``(size, latency)``; none through fewer than two, or through points of one size.

    The intercept is the fixed cost of a phase and the slope its cost per
    member. The statistics are those of fit.py, so that a figure and a
    table of one phase agree on a number.
    """
    sizes = np.array([size for size, _ in points], dtype=float)
    latencies = np.array([latency for _, latency in points], dtype=float)
    count = int(sizes.size)
    if count < 2 or np.unique(sizes).size < 2:
        return None
    mean_size = float(sizes.mean())
    mean_latency = float(latencies.mean())
    from_mean_size = sizes - mean_size
    from_mean_latency = latencies - mean_latency
    sum_of_squares = float(from_mean_size @ from_mean_size)
    per_member = float(from_mean_size @ from_mean_latency) / sum_of_squares
    fixed = mean_latency - per_member * mean_size
    degrees = count - 2
    if degrees < 1:
        return Fit(fixed, per_member, None, None, degrees, count)
    residuals = from_mean_latency - per_member * from_mean_size
    variance = float(residuals @ residuals) / degrees
    quantile = t975(degrees)
    half_per_member = quantile * math.sqrt(variance / sum_of_squares)
    half_fixed = quantile * math.sqrt(variance * (1.0 / count + mean_size**2 / sum_of_squares))
    return Fit(
        fixed,
        per_member,
        (fixed - half_fixed, fixed + half_fixed),
        (per_member - half_per_member, per_member + half_per_member),
        degrees,
        count,
    )


# ---- The price of a gas ---------------------------------------------------------


def price_of_gas(table: Table) -> tuple[float, float] | None:
    """What one gas costs in USD in the table: the least and the greatest of the ratio of the column of the cost in USD to the column of the gas, over the rows that have both.

    The table computes the cost at two prices of the evaluation, and a
    figure holds no price of its own: it takes the ratio off the table, so
    that its axis in USD says the price the table was written at. None for a
    table that holds no cost in USD.
    """
    if not (table.has("targetGasTotal") and table.has("targetGasTotalUsd")):
        return None
    gas = table.numbers("targetGasTotal")
    usd = table.numbers("targetGasTotalUsd")
    with_both = (gas > 0) & ~np.isnan(usd)
    if not with_both.any():
        return None
    ratios = usd[with_both] / gas[with_both]
    return float(ratios.min()), float(ratios.max())
