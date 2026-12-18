"""The six tables of the evaluation campaign, as rows of cells, off its CSV
tables.

The tables read are those that post-process.ts writes under ``csv/`` in a
directory of reports (runs.csv, cells.csv and exit.csv) and
extrapolation.csv, which extrapolate.py writes beside them. Each of the
six functions takes the tables it reads and returns one table of the paper
before any format: a caption, the columns with their heads, and rows of
cells. A cell is a number with its unit, a figure with the interval of its
median or of its estimate, or a text. The writers (latex.py and
markdown.py) set a table: the unit in the head of the column and never in
a cell, the thousands separated, a dash for a value that does not apply.

``blocks``
    One line per block: the variables of the block, its runs, the share of
    its runs whose post-conditions hold, the latency of the run end to end
    and the gas of its target.
``post-conditions``
    The post-conditions of the level met, by level and ledger.
``exit``
    One line per violation and committee: the outcome, the time to see the
    fault and the time to the outcome, what the run spent before it, whom
    the verifier names, and whether the exit is clean.
``gas``
    The gas per entry of each entry point of the escrow, by level, on the
    local node, with its cost in USD.
``committee``
    The fixed cost and the cost per member of each phase, fitted on the
    blocks that differ by the size of their committee alone.
``extrapolation``
    The cost per entry of each phase, and the same slope on each half of
    the measured sizes.

The rows kept for a figure are the measured runs of the blocks that run
without a fault and committed, as in the figures: no fabricated view, no
abort asked for, no fault of the catalogue. A block under a fault is
measured for how its runs exit, and is in the table of the blocks and in
that of the exit alone.

The median of the runs of a block comes with the interval of its median:
the narrowest interval of two order statistics whose coverage reaches 95
percent, which with twenty runs is the 6th and the 15th of the sorted
runs. Under six runs no interval reaches the level, and the median stands
alone.

The price of the gas is read off runs.csv, which holds a cost in USD
beside each of its columns of gas, as the figure in gas reads it: the
table holds no price of its own. Only the local node meters gas.

A table with nothing in it is not an error: the function returns what it
lacks, and the entry point names it in its index.
"""

from __future__ import annotations

import csv
import math
import statistics
from collections import defaultdict
from pathlib import Path
from typing import Callable, Iterable, NamedTuple, Sequence

# The fit of the package (fit.py, beside the entry points of the figures and
# of the tables) is the one arithmetic of a line and of the intervals of its
# two costs. It is imported from the directory of the scripts, where an entry
# point looks for its modules first.
from fit import fit_line  # noqa: E402

# ---- The names of the campaign ----------------------------------------------

LEDGER_ORDER = ("evm-evm", "evm-fabric", "fabric-evm", "fabric-fabric")
LEDGER_LABEL = {
    "evm-evm": "EVM–EVM",
    "evm-fabric": "EVM–Fabric",
    "fabric-evm": "Fabric–EVM",
    "fabric-fabric": "Fabric–Fabric",
}
EVM_TARGET_LEDGERS = ("evm-evm", "fabric-evm")
LEDGER_TESTBEDS_NOTE = (
    "Ledger testbeds: EVM = Foundry anvil 1.5.1 in Docker "
    "(ghcr.io/foundry-rs/foundry:v1.5.1@sha256:3a70bfa9bd2c732a767bb60d12c8770b40e8f9b6cca28efc4b12b1be81c7f28e); "
    "Fabric = FabricTestLedgerV1 v2.1.0 "
    "(ghcr.io/hyperledger-cacti/cactus-fabric2-all-in-one:v2.1.0, Hyperledger Fabric 2.5.6, LevelDB)."
)

LEVEL_ORDER = ("full", "packed", "digest", "packed-digest")
LEVEL_LABEL = {"packed-digest": "packed digest"}

ASSET_ORDER = ("token", "oracle")
DEFAULT_ASSET = "oracle"

# The phases of a run whose latency runs.csv holds, in the order of the
# table, and the name of each in the paper.
PHASES = (
    ("agreeMs", "Agreement"),
    ("extractMs", "View extraction"),
    ("consolidateMs", "Consolidation"),
    ("endorseCStarMs", "H(V*) endorsement"),
    ("endorseDStarMs", "P_root endorsement"),
    ("stageMs", "Batch storage"),
    ("approveMs", "Approvals"),
    ("approvalRoundMs", "Approval round"),
    ("commitMs", "Commit"),
    ("migrationOtherMs", "Other"),
    ("totalMs", "Total"),
)

# The entry points of the escrow whose gas runs.csv holds.
ENTRY_POINTS = (
    ("gasPrepare", "Prepare"),
    ("gasStoreBatch", "StoreBatch"),
    ("gasClaim", "Claim"),
    ("gasApprove", "Approve"),
    ("gasCommit", "Commit"),
)

# The marks a note under a table explains.
DAGGER = "†"
DOUBLE_DAGGER = "‡"

# Target confidence level for order-statistic and OLS intervals (default 95%).
INTERVAL_LEVEL = 0.95

# What the bracket beside a median holds.
INTERVAL_NOTE = (
    "In brackets, the order-statistic confidence interval of the median "
    "obtained from the measured runs."
)

# The files of CSV the tables read.
RUNS = "runs.csv"
CELLS = "cells.csv"
EXIT = "exit.csv"
EXTRAPOLATION = "extrapolation.csv"

Row = dict[str, str]

# ---- The cells of a table ----------------------------------------------------


class Digits(NamedTuple):
    """A number as its figure shows it, taken apart for a writer to set: its sign, its part before the point, its part after it without the zeros that end it, and the power of ten when it is written as a mantissa times one (None in plain digits). Zero has no sign."""

    sign: str
    whole: str
    fraction: str
    power: int | None


# Below this power of ten a figure with significant digits is written as a
# mantissa times a power of ten: in plain digits it would carry six zeros
# after the point or more.
SMALLEST_PLAIN_POWER = -6


def rounded(value: float, decimals: int = 0, significant: int = 0) -> Digits:
    """A number rounded as a figure shows it: to the places after the point, or to the significant digits when they are named, which the magnitude of the figure leaves free from one row to another."""
    if significant:
        mantissa, _, exponent = format(abs(value), f".{significant - 1}e").partition(
            "e"
        )
        power = int(exponent)
        if power < SMALLEST_PLAIN_POWER:
            whole, _, fraction = mantissa.partition(".")
            return Digits("-" if value < 0 else "", whole, fraction, power)
        decimals = max(0, significant - 1 - power)
    whole, _, fraction = f"{abs(value):.{decimals}f}".partition(".")
    # A number that rounds to nothing has no sign: a minus before a zero
    # reads as a figure, and says nothing.
    empty = not whole.strip("0") and not fraction
    return Digits("" if empty or value >= 0 else "-", whole, fraction, None)


class Figure(NamedTuple):
    """A number of a cell of a table, before any format: its value, its unit and the figures it is shown with. ``decimals`` are the places after the point; ``significant``, when it is not zero, are the significant digits shown instead. ``None`` is a value that does not apply: the gas on a ledger that meters none. The unit is set in the head of the column, and never in the cell."""

    value: float | None
    unit: str
    decimals: int = 0
    significant: int = 0

    def digits(self) -> Digits | None:
        """The number as it is shown; None for a value that does not apply."""
        if self.value is None:
            return None
        return rounded(self.value, self.decimals, self.significant)


class Interval(NamedTuple):
    """A figure of a cell of a table with the low and the high of its interval, before any format: the median of the runs of a block with the interval of order statistics, or the coefficient of a fit with the interval of Student's t. The two are empty when no interval exists: under six runs for a median, under five points for the slope of a half. The value alone is empty when there is nothing to show."""

    value: float | None
    low: float | None
    high: float | None
    unit: str
    decimals: int = 0
    significant: int = 0

    def digits(self) -> tuple[Digits | None, Digits | None, Digits | None]:
        """The three numbers as they are shown, in their order."""
        return tuple(
            None if value is None else rounded(value, self.decimals, self.significant)
            for value in (self.value, self.low, self.high)
        )


class Text(NamedTuple):
    """A cell of text, before any format, and the mark a note under the table explains. A text that is empty is a cell that holds nothing: the fault of a block that runs without one."""

    value: str
    mark: str = ""


Cell = Figure | Interval | Text


class Column(NamedTuple):
    """A column of a table: the title of its head, the unit of its figures, and whether the head carries it. A column whose unit is carried by the title of its block instead leaves the head without it. A column is set to the left for text and to the right for figures, unless ``align`` says otherwise, as ``c`` for a short text in the centre. ``wrap`` names a column of text whose text may be longer than the width left to it: a writer lets it wrap when the block would be wider than the page, and one column of a block at most wraps."""

    title: str
    unit: str = ""
    unit_in_head: bool = True
    mark: str = ""
    align: str = ""
    wrap: bool = False


class Part(NamedTuple):
    """A block of rows of a table under one title, with the columns of its rows: a table of one block has no title, and one of several sets its title and the head of its columns above each block. The blocks of a table may read the same rows under other columns. A table may hold more than a page: a writer breaks the rows of a block as it must, and the title says which block the rows are of."""

    title: str
    columns: Sequence[Column]
    rows: Sequence[Sequence[Cell]]


class Note(NamedTuple):
    """A note under a table, and the mark it explains: empty for a note of the whole table."""

    mark: str
    text: str


# How a table is set: in the size of a footnote or in the smaller one, which
# the tables of many columns need; and over the whole width of the text or
# in one column of the page.
FOOTNOTE = "footnote"
SCRIPT = "script"
COLUMN = "column"
PAGE = "page"


class Table(NamedTuple):
    """One table of the paper, before any format: what the writers set."""

    name: str
    caption: str
    parts: Sequence[Part]
    notes: Sequence[Note]
    # The blocks and the runs of the campaign it was built from, for the index.
    cells: int
    runs: int
    span: str = PAGE
    size: str = FOOTNOTE


class Skipped(NamedTuple):
    """A table that is not written for want of data, and what it lacks."""

    reason: str


def check(table: Table) -> None:
    """Refuses a table that is built wrong, before a writer sets it: a row without one cell per column, a figure in a unit other than that of its column, a mark without a note. An error here is a bug of the function that built the table, and never a lack of data.

    A cell may carry more marks than one, as a fault that no run showed and
    that left no outcome to time: each of its marks is a character, and
    each needs its own note.
    """

    def marks(cells: Iterable[Cell | Column]) -> set[str]:
        # The characters of the marks of the cells, one mark each.
        return {
            character
            for cell in cells
            if isinstance(cell, (Text, Column)) and cell.mark
            for character in cell.mark
        }

    used: set[str] = set()
    for part in table.parts:
        if not part.rows:
            raise ValueError(f"the table {table.name} has a block with no row")
        if sum(column.wrap for column in part.columns) > 1:
            raise ValueError(
                f"the table {table.name} has a block with more than one column "
                "that wraps"
            )
        used |= marks(part.columns)
        for row in part.rows:
            if len(row) != len(part.columns):
                raise ValueError(
                    f"the table {table.name} has a row of {len(row)} cells "
                    f"where its columns are {len(part.columns)}"
                )
            used |= marks(row)
            for column, cell in zip(part.columns, row):
                if column.wrap and not isinstance(cell, Text):
                    raise ValueError(
                        f"the table {table.name} has a figure in the column "
                        f"{column.title}, which wraps"
                    )
                if isinstance(cell, Text):
                    continue
                if cell.unit != column.unit:
                    raise ValueError(
                        f"the table {table.name} has a figure in {cell.unit} "
                        f"under the column {column.title}, in {column.unit}"
                    )
    # A note explains each character of its mark as well.
    noted = {
        character for note in table.notes if note.mark for character in note.mark
    }
    for mark in sorted(used - noted):
        raise ValueError(
            f"the table {table.name} marks with {mark} and has no note for it"
        )


# ---- Reading the tables ------------------------------------------------------


class Csv(NamedTuple):
    """A table of CSV as the entry point read it: the name of its file, the names of its columns and its rows, each by the name of its column."""

    file: str
    columns: frozenset[str]
    rows: list[Row]

    def lacks(self, wanted: Iterable[str]) -> str | None:
        """The first of the columns the table does not hold, and None when it holds them all."""
        return next((column for column in wanted if column not in self.columns), None)


def read_csv(path: Path) -> tuple[Csv | None, str]:
    """The table of CSV at the path, and why none could be read when none could: there is no file there, it is empty, or its lines are not CSV."""
    if not path.is_file():
        return None, f"no {path.name} in {path.parent}"
    try:
        with path.open(newline="", encoding="utf-8") as handle:
            reader = csv.DictReader(handle, restval="")
            columns = reader.fieldnames
            rows = list(reader)
    except (OSError, UnicodeDecodeError, csv.Error) as error:
        return None, f"{path.name} cannot be read: {error}"
    if not columns:
        return None, f"{path.name} is empty"
    return Csv(path.name, frozenset(columns), rows), ""


class TableSpec(NamedTuple):
    """One of the six tables: its name, what it holds in a sentence for the index, the tables of CSV it reads, each with the columns it must hold, and the function that builds it. The function takes the tables it reads, in their order."""

    name: str
    holds: str
    reads: tuple[tuple[str, tuple[str, ...]], ...]
    build: Callable[..., Table | Skipped]


def lacking(
    spec: TableSpec, tables: dict[str, Csv | None], unreadable: dict[str, str]
) -> str | None:
    """Why a table cannot be built for want of what it reads, and None when it can be: a file of CSV that is not there or cannot be read, one that holds its header alone, a column it does not have."""
    reasons: list[str] = []
    for file, wanted in spec.reads:
        table = tables.get(file)
        if table is None:
            reasons.append(unreadable.get(file, f"no {file}"))
        elif not table.rows:
            reasons.append(f"{file} holds its header alone")
        else:
            missing = table.lacks(wanted)
            if missing is not None:
                reasons.append(f"{file} has no column {missing}")
    return "; ".join(reasons) or None


# ---- Reading a row -----------------------------------------------------------


def number(text: str | None) -> float | None:
    """A cell as a number; None for an empty cell, one that holds no number, or one that is not finite: it has no place in a figure."""
    if text is None or text == "":
        return None
    try:
        value = float(text)
    except ValueError:
        return None
    return value if math.isfinite(value) else None


def whole(text: str | None) -> int:
    """A cell as a whole number; 0 for one that holds none."""
    value = number(text)
    return 0 if value is None else int(value)


def thousands(count: int) -> str:
    """A count with its thousands separated, in a text of a table."""
    return f"{count:,}"


def rank(order: Sequence[str], name: str) -> int:
    """The place of a name in an order, and the one after the last when the name is not in it."""
    return order.index(name) if name in order else len(order)


def label(labels: dict[str, str], name: str) -> str:
    """A name as the paper writes it: by the table of labels, and with its hyphens as spaces when it is in none."""
    return labels.get(name, name.replace("-", " "))


def joined(names: Iterable[object]) -> str:
    """A list as a sentence writes it: ``1, 3 and 4``."""
    listed = [str(name) for name in names]
    if len(listed) < 2:
        return "".join(listed)
    return f"{', '.join(listed[:-1])} and {listed[-1]}"


# ---- The statistics, as the reports compute them -----------------------------


def median(values: Sequence[float]) -> float | None:
    """The median of the values: the middle one of the ordered values, and the mean of the two middle ones when they are an even number (eval-statistics.ts). None for no value."""
    return statistics.median(values) if values else None


def median_interval_coverage(count: int, level: float | None = None) -> float | None:
    """Exact binomial coverage obtained for `count` runs under target `level`."""
    if count < 2:
        return None
    target = INTERVAL_LEVEL if level is None else level
    best_cov: float | None = None
    for k in range(1, (count + 1) // 2 + 1):
        cov = 1.0 - 2.0 * sum(math.comb(count, i) for i in range(k)) / 2**count
        if cov < target:
            break
        best_cov = cov
    return best_cov if best_cov is not None else (1.0 - 2.0 / 2**count)


def interval_note_for_counts(counts: Iterable[int]) -> str:
    """Describes the target confidence and the exact coverage obtained across the run counts present in the table."""
    valid = sorted({c for c in counts if c >= 2})
    target_pct = f"{INTERVAL_LEVEL * 100:g}%"
    if not valid:
        return INTERVAL_NOTE
    parts = [
        f"{median_interval_coverage(c, INTERVAL_LEVEL) * 100:.1f}% at {c} runs"  # type: ignore[operator]
        for c in valid
    ]
    return (
        f"In brackets, the order-statistic confidence interval of the median "
        f"(target {target_pct}; obtained {', '.join(parts)})."
    )


def median_interval(
    values: Sequence[float], level: float | None = None
) -> tuple[float, float] | None:
    """The narrowest order-statistic interval of the median reaching `level`, or the full range [x_(1), x_(n)] when n >= 2 falls short of `level`; None only when n < 2."""
    target = INTERVAL_LEVEL if level is None else level
    ordered = sorted(values)
    count = len(ordered)
    if count < 2:
        return None
    best: tuple[float, float] | None = None
    for k in range(1, (count + 1) // 2 + 1):
        coverage = 1.0 - 2.0 * sum(math.comb(count, i) for i in range(k)) / 2**count
        if coverage < target:
            break
        best = (ordered[k - 1], ordered[count - k])
    return best if best is not None else (ordered[0], ordered[count - 1])


def of(
    values: Iterable[float | None], unit: str, decimals: int = 0, significant: int = 0
) -> Interval:
    """The median of the figures the runs hold, with the interval of the median by order statistics. The three are empty when no run holds the figure, and the interval when the runs are too few for one to reach 95 percent."""
    held = [value for value in values if value is not None]
    interval = median_interval(held)
    return Interval(
        median(held),
        interval[0] if interval is not None else None,
        interval[1] if interval is not None else None,
        unit,
        decimals,
        significant,
    )


def measured(run: Row) -> bool:
    """Whether a row of runs.csv is a measured run: the reporter names a warm-up `<cell>/warmup-N` and a measured run `<cell>/run-N`."""
    return run["run"].rsplit("/", 1)[-1].startswith("run-")


def committed_measured(runs: Iterable[Row]) -> list[Row]:
    """The rows a figure keeps: the committed measured runs of the blocks without a fault, as the figures keep them. A block with a fault is measured for how its runs exit, and that is a table of its own."""
    return [
        run
        for run in runs
        if run["status"] == "committed"
        and measured(run)
        and run["conflicts"] in ("", "0")
        and not run["fault"]
        and not run["abortAt"]
    ]


def level_of(run: Row) -> str:
    """The level of a block as its variables make it: packed when they name none."""
    return run["migrationGranularity"] or "packed"


def shape_of(run: Row) -> str:
    """The shape of the scope of a block: its contracts and the holders of each for the token, its records and its contracts for the oracle (as scopeEntriesOf counts the entries, in experiments.ts)."""
    contracts = run["contracts"]
    if (run["asset"] or DEFAULT_ASSET) == "oracle":
        return f"{thousands(whole(run['keys']))} + {thousands(whole(contracts))}"
    # The holders of a token block whose column is empty are the default.
    holders = whole(run["holdersPerContract"]) or 10
    return f"{thousands(whole(contracts))} × {thousands(holders)}"


def fault_of(run: Row) -> str:
    """The fault a block runs with, as the table of the blocks names it: its id in the catalogue, the members at fault, and the bounded wait where there is one. Empty for a block without one."""
    fault = run.get("fault", "")
    if not fault:
        return ""
    text = fault
    members = whole(run.get("faultyMembers"))
    if members:
        text += f" ({members})"
    wait = number(run.get("waitSeconds"))
    if wait is not None:
        text += f", wait {thousands(int(wait))} s"
    return text


def has_interval(part: Part) -> bool:
    """Whether a figure of a block of a table comes with its interval."""
    return any(
        isinstance(cell, Interval) and cell.low is not None
        for row in part.rows
        for cell in row
    )


def lacks_interval(part: Part) -> bool:
    """Whether a figure of a block of a table has a value and no interval."""
    return any(
        isinstance(cell, Interval) and cell.value is not None and cell.low is None
        for row in part.rows
        for cell in row
    )


# ---- The blocks --------------------------------------------------------------

# The notes of the table of the blocks.
SHAPE_NOTE = (
    "The shape of the scope of a block is its contracts and the holders of "
    "each for the token, and its records and its contracts for the oracle. "
    "N/Q is the size of the committee and its quorum."
)
FAULT_NOTE = (
    "A block under a fault of the catalogue is meant to abort, or to commit, "
    "as the catalogue prescribes: an aborted run holds none of the "
    "post-conditions, and what its runs must show is in the table of the exit."
)
NO_INTERVAL_NOTE = (
    "A median without its interval is that of a single run."
)
NO_GAS_NOTE = "A dash in gas: a target ledger that meters none (Fabric)."

CELL_RUNS = (
    "cell",
    "run",
    "status",
    "asset",
    "keys",
    "contracts",
    "holdersPerContract",
    "committeeSize",
    "quorumSize",
    "fault",
    "faultyMembers",
    "waitSeconds",
    "totalMs",
    "targetGasTotal",
)
CELL_COLUMNS = (
    "cell",
    "ledger",
    "level",
    "entries",
    "committeeSize",
    "quorumSize",
    "fault",
    "runs",
    "committedRuns",
    "abortedRuns",
    "postConditionsHoldRuns",
    "postConditionsShare",
    "guardrail",
)


def cell_key(cell: Row, runs: Sequence[Row]) -> tuple:
    """The place of a block among the others: by ledger, asset, number of entries and shape, level, committee, and the fault after the block that runs without one."""
    first = runs[0] if runs else {}
    return (
        rank(LEDGER_ORDER, cell["ledger"]),
        rank(ASSET_ORDER, first.get("asset") or DEFAULT_ASSET),
        whole(cell["entries"]),
        whole(first.get("contracts")),
        whole(first.get("holdersPerContract")),
        whole(first.get("keys")),
        rank(LEVEL_ORDER, cell["level"]),
        whole(cell["committeeSize"]),
        whole(cell["quorumSize"]),
        bool(cell["fault"]),
        cell["fault"],
        whole(first.get("faultyMembers")),
        whole(first.get("waitSeconds")),
    )


def cells_table(runs: Csv, cells: Csv) -> Table | Skipped:
    """The blocks of the campaign, one line per block of cells.csv: where it runs, the shape of its scope, its level and its committee, its runs, the share of its runs whose post-conditions hold, the latency of the run end to end with the interval of its median, and the gas of its target.

    The share is that of cells.csv. The latency and the gas are the medians
    over the measured runs of the block, under a fault as without one: the
    fault is named on the line, and what the runs of a block under a fault
    must show is in the table of the exit.
    """
    mine: dict[str, list[Row]] = defaultdict(list)
    for run in runs.rows:
        if measured(run):
            mine[run["cell"]].append(run)
    listed = sorted(
        ((cell, mine.get(cell["cell"], [])) for cell in cells.rows),
        key=lambda entry: cell_key(entry[0], entry[1]),
    )

    rows: list[list[Cell]] = []
    count_runs = 0
    no_gas = False
    for cell, mine_rows in listed:
        first = mine_rows[0] if mine_rows else {}
        count_runs += whole(cell["runs"])
        share = number(cell["postConditionsShare"])
        gas = [
            value
            for value in (number(run["targetGasTotal"]) for run in mine_rows)
            if value is not None
        ]
        no_gas = no_gas or (not gas and bool(mine_rows))
        rows.append(
            [
                Text(label(LEDGER_LABEL, cell["ledger"])),
                Text(label({}, first.get("asset") or DEFAULT_ASSET)),
                Text(shape_of(first) if first else "--"),
                Figure(number(cell["entries"]), ""),
                Text(label(LEVEL_LABEL, cell["level"])),
                Text(f"{whole(cell['committeeSize'])}/{whole(cell['quorumSize'])}"),
                Text(fault_of(first)),
                Figure(number(cell["runs"]), ""),
                Figure(None if share is None else share * 100, "%", 1),
                of((number(run["totalMs"]) for run in mine_rows), "ms", 1),
                Figure(median(gas), ""),
            ]
        )

    part = Part(
        "",
        (
            Column("Ledger"),
            Column("Asset"),
            Column("Shape"),
            Column("Entries"),
            Column("Level"),
            Column("N/Q", align="c"),
            Column("Fault"),
            Column("Runs"),
            Column("Met", "%"),
            Column("Latency", "ms"),
            Column("Gas"),
        ),
        rows,
    )
    notes = [Note("", SHAPE_NOTE)]
    if any(cell["fault"] for cell, _ in listed):
        notes.append(Note("", FAULT_NOTE))
    if has_interval(part):
        notes.append(
            Note(
                "",
                interval_note_for_counts(
                    len([r for r in mine_rows if number(r["totalMs"]) is not None])
                    for _, mine_rows in listed
                ),
            )
        )
    if lacks_interval(part):
        notes.append(Note("", NO_INTERVAL_NOTE))
    if no_gas:
        notes.append(Note("", NO_GAS_NOTE))
    return Table(
        "blocks",
        "The blocks of the campaign, one line per block: its runs, the share of "
        "its runs whose post-conditions hold, the latency of the run end to "
        "end, from its first phase to its outcome, and the gas of its target.",
        (part,),
        notes,
        cells=len(listed),
        runs=count_runs,
        size=SCRIPT,
    )


# ---- The post-conditions -----------------------------------------------------

UNDER_FAULT_NOTE = (
    "A block under a fault of the catalogue: its runs are meant to abort, or "
    "to commit, as the catalogue prescribes, and an aborted run holds no "
    "post-condition. What they must show is in the table of the exit."
)


def post_conditions_table(cells: Csv) -> Table | Skipped:
    """The post-conditions of the level met, by level and ledger: the blocks, their runs, how many of the runs committed and aborted, and the share of the runs whose post-conditions hold. The blocks under a fault are counted apart, under the level they ran at: an aborted run holds no post-condition, and would read as a failure of the level."""
    # For a key (ledger, level, under a fault): the blocks, the runs, the
    # runs that committed, those that aborted, the runs whose post-conditions
    # hold, and the runs of the blocks that say how many hold.
    counts: dict[tuple[str, str, bool], list[int]] = defaultdict(
        lambda: [0, 0, 0, 0, 0, 0]
    )
    for cell in cells.rows:
        count = counts[(cell["ledger"], cell["level"] or "packed", bool(cell["fault"]))]
        runs = whole(cell["runs"])
        held = number(cell["postConditionsHoldRuns"])
        count[0] += 1
        count[1] += runs
        count[2] += whole(cell["committedRuns"])
        count[3] += whole(cell["abortedRuns"])
        if held is not None and runs:
            count[4] += held
            count[5] += runs

    def place(key: tuple[str, str, bool]) -> tuple:
        ledger, level, under = key
        return (rank(LEDGER_ORDER, ledger), rank(LEVEL_ORDER, level), under)

    # One block per ledger, which the title of the block names: the table
    # then fits one column of the page.
    parts: list[Part] = []
    count_cells = 0
    count_runs = 0
    for ledger in sorted({key[0] for key in counts}, key=lambda name: rank(LEDGER_ORDER, name)):
        rows: list[list[Cell]] = []
        for key in sorted(counts, key=place):
            level, under = key[1], key[2]
            if key[0] != ledger:
                continue
            count_cells += counts[key][0]
            count_runs += counts[key][1]
            share = None if not counts[key][5] else 100 * counts[key][4] / counts[key][5]
            name = label(LEVEL_LABEL, level)
            rows.append(
                [
                    Text(f"{name}, under a fault", DAGGER) if under else Text(name),
                    Figure(counts[key][0], ""),
                    Figure(counts[key][1], ""),
                    Figure(counts[key][2], ""),
                    Figure(counts[key][3], ""),
                    Figure(share, "%", 1),
                ]
            )
        parts.append(
            Part(
                label(LEDGER_LABEL, ledger),
                (
                    Column("Level"),
                    Column("Blocks"),
                    Column("Runs"),
                    Column("Committed"),
                    Column("Aborted"),
                    Column("Met", "%"),
                ),
                rows,
            )
        )

    notes = [Note(DAGGER, UNDER_FAULT_NOTE)] if any(key[2] for key in counts) else []
    return Table(
        "post-conditions",
        "The post-conditions of the level met, by level and ledger: the blocks, "
        "their runs, how many of the runs committed and aborted, and the share "
        "of the runs whose post-conditions hold.",
        parts,
        notes,
        cells=count_cells,
        runs=count_runs,
        span=COLUMN,
    )


# ---- The exit ----------------------------------------------------------------

# What the table of the exit reads: the columns of exit.csv.
EXIT_COLUMNS = (
    "cell",
    "ledger",
    "fault",
    "faultyMembers",
    "waitSeconds",
    "committeeSize",
    "quorumSize",
    "level",
    "entries",
    "detection",
    "prescribed",
    "runs",
    "committedRuns",
    "abortedRuns",
    "abortReason",
    "outcomeAsPrescribedRuns",
    "detectedRuns",
    "detectionMsMedian",
    "detectionMsLow",
    "detectionMsHigh",
    "detectionMsP95",
    "exitMsMedian",
    "exitMsLow",
    "exitMsHigh",
    "exitMsP95",
    "runMsMedian",
    "runMsLow",
    "runMsHigh",
    "faultFreeMsMedian",
    "faultFreeMsLow",
    "faultFreeMsHigh",
    "overheadMs",
    "txBeforeOutcomeMedian",
    "gasBeforeOutcomeMedian",
    "faultyMemberTxMedian",
    "faultyMemberGasMedian",
    "writtenBytesBeforeOutcomeMedian",
    "cleanExitRuns",
    "blame",
    "blameAsPrescribedRuns",
    "blamedMembers",
    "blamedMembersMedian",
)

NOT_SAW_NOTE = (
    "No run showed the fault: it left no mark in the run, as a transaction "
    "the writer delays leaves none when the run commits under it."
)
NO_OUTCOME_NOTE = (
    "Nothing of the fault arrived before the run was over: there was no "
    "outcome of the fault to time."
)
COUNT_NOTE = (
    "A count over the runs of the block: of the outcome, the runs that ended "
    "as the catalogue prescribes; of the blame, the runs where the verifier "
    "named exactly the members it must name, and nobody else; of the exit, "
    "the runs whose exit is clean."
)


def exit_key(row: Row) -> tuple:
    """The place of a line of the exit among the others: by ledger, committee, and the fault."""
    return (
        rank(LEDGER_ORDER, row["ledger"]),
        whole(row["committeeSize"]),
        whole(row["quorumSize"]),
        row["fault"],
        whole(row["faultyMembers"]),
        whole(row["waitSeconds"]),
    )


# The columns the two blocks of the exit share: the violation and where it ran.
EXIT_KEY_COLUMNS = (
    Column("Violation"),
    Column("Ledger"),
    Column("N/Q", align="c"),
)


def outcome_of(row: Row) -> str:
    """The outcome of the block over its runs: that it commits or aborts, with the reason of the abort, and the two counts when the runs divided."""
    committed = whole(row["committedRuns"])
    aborted = whole(row["abortedRuns"])
    if aborted == 0:
        outcome = "commits"
    elif committed == 0:
        outcome = "aborts"
    else:
        outcome = f"commits {committed}, aborts {aborted}"
    return f"{outcome}: {row['abortReason']}" if row["abortReason"] else outcome


def exit_table(exits: Csv) -> Table | Skipped:
    """The exit under violations, one line per violation and committee, in two blocks: the outcome with the time to see the fault and the time to the outcome, each with the interval of its median; and what the run spent before the outcome, whom the verifier names, and whether the exit is clean. Every figure is what exit.csv holds, which is what the reporter measured as each run ran."""
    rows = sorted(exits.rows, key=exit_key)
    times: list[list[Cell]] = []
    spent: list[list[Cell]] = []
    count_runs = 0
    not_saw = False
    no_outcome = False
    no_gas = False
    for row in rows:
        runs = whole(row["runs"])
        count_runs += runs
        # A fault that no run showed, or that nothing arrived of before the
        # run was over, leaves a time empty: a zero would say it took none.
        mark = ""
        if whole(row["detectedRuns"]) == 0:
            mark += DAGGER
            not_saw = True
        if number(row["exitMsMedian"]) is None:
            mark += DOUBLE_DAGGER
            no_outcome = True
        as_prescribed = whole(row["outcomeAsPrescribedRuns"])
        key = [
            Text(fault_of(row), mark),
            Text(label(LEDGER_LABEL, row["ledger"])),
            Text(f"{whole(row['committeeSize'])}/{whole(row['quorumSize'])}"),
        ]
        times.append(
            key
            + [
                Text(f"{outcome_of(row)} ({as_prescribed}/{runs})"),
                Interval(
                    number(row["detectionMsMedian"]),
                    number(row["detectionMsLow"]),
                    number(row["detectionMsHigh"]),
                    "ms",
                    2,
                ),
                Interval(
                    number(row["exitMsMedian"]),
                    number(row["exitMsLow"]),
                    number(row["exitMsHigh"]),
                    "ms",
                    2,
                ),
            ]
        )
        gas = number(row["gasBeforeOutcomeMedian"])
        no_gas = no_gas or gas is None
        spent.append(
            key
            + [
                Figure(number(row["txBeforeOutcomeMedian"]), ""),
                Figure(gas, ""),
                Text(row["blame"]),
                # The names of one set are told apart by a comma, and the
                # sets by a semicolon: a pipe would end a cell in markdown.
                # The column wraps: the sets are as many as the runs named.
                Text(row["blamedMembers"].replace(";", ", ").replace(" | ", "; ")),
                Text(f"{whole(row['blameAsPrescribedRuns'])}/{runs}"),
                Text(f"{whole(row['cleanExitRuns'])}/{runs}"),
            ]
        )

    time_part = Part(
        "The outcome, and the time to see the fault and to reach it",
        EXIT_KEY_COLUMNS
        + (
            # The reason of an abort is as long as the code names it, and the
            # runs of a block may divide: the column wraps.
            Column("Outcome (as prescribed)", wrap=True),
            Column("Saw the fault", "ms"),
            Column("Outcome", "ms"),
        ),
        times,
    )
    spent_part = Part(
        "What the run spent before the outcome, and whom the verifier names",
        EXIT_KEY_COLUMNS
        + (
            Column("Tx before outcome"),
            Column("Gas before outcome"),
            Column("Must name"),
            Column("Named by the verifier", wrap=True),
            Column("Blame exact"),
            Column("Clean exit"),
        ),
        spent,
    )
    notes: list[Note] = []
    if has_interval(time_part):
        notes.append(
            Note(
                "",
                interval_note_for_counts(whole(row["runs"]) for row in rows),
            )
        )
    if not_saw:
        notes.append(Note(DAGGER, NOT_SAW_NOTE))
    if no_outcome:
        notes.append(Note(DOUBLE_DAGGER, NO_OUTCOME_NOTE))
    notes.append(Note("", COUNT_NOTE))
    if no_gas:
        notes.append(Note("", NO_GAS_NOTE))
    return Table(
        "exit",
        "The exit under violations, one line per violation and committee. A "
        "time is counted from the arrival of the fault; the outcome is told "
        "with the runs that ended as the catalogue prescribes, and the "
        "verifier's names with the runs that gave them.",
        (time_part, spent_part),
        notes,
        cells=len(rows),
        runs=count_runs,
        size=SCRIPT,
    )


# ---- The gas -----------------------------------------------------------------

GAS_RUNS = (
    *CELL_RUNS,
    "ledger",
    "migrationGranularity",
    "conflicts",
    "abortAt",
    "keyCount",
    "gasPrepare",
    "gasClaim",
    "gasApprove",
    "gasCommit",
    "claimCount",
    "claimGasTotal",
    "targetGasTotal",
)

# The columns of runs.csv where a cost in USD stands beside a gas: a column
# whose name ends in GasTotal, and the same name ending in Usd.
GAS_WITH_USD = (
    ("targetGasTotal", "targetGasTotalUsd"),
    ("claimGasTotal", "claimGasTotalUsd"),
    ("baselineGasTotal", "baselineGasTotalUsd"),
)

CLAIMS_NOTE = (
    "The claims of the users at packed digest, which the run leaves to them: "
    "one per entry, made after the run, outside its time and apart from its "
    "gas."
)
NO_PRICE_NOTE = (
    "runs.csv holds no cost in USD beside its gas: the price of the gas is "
    "not known, and the cost is not shown."
)


def usd_per_gas(runs: Sequence[Row]) -> float | None:
    """What one gas costs in USD in runs.csv: the ratio of a column of a cost in USD to the column of the gas beside it, over the rows that hold both. None for a table written before it held a cost in USD. A table whose rows hold more than one price is an error: one column would misstate the rows of another price."""
    ratios = {
        usd / gas
        for run in runs
        for gas_column, usd_column in GAS_WITH_USD
        if (gas := number(run.get(gas_column))) is not None
        and gas > 0
        and (usd := number(run.get(usd_column))) is not None
    }
    if not ratios:
        return None
    low, high = min(ratios), max(ratios)
    # The table rounds the cost to twelve significant digits: two ratios are
    # one price when they agree to nine.
    if high - low > 1e-9 * high:
        raise ValueError("runs.csv holds more than one price of a gas in USD")
    return low


def gas_of(run: Row, column: str) -> float | None:
    """The gas of an entry point of the escrow in a run. Supports both unified gasStoreBatch and legacy gasStage/gasStageBatch."""
    if column == "gasStoreBatch":
        if "gasStoreBatch" in run and run["gasStoreBatch"] != "":
            return number(run["gasStoreBatch"])
        s1 = number(run.get("gasStage"))
        s2 = number(run.get("gasStageBatch"))
        if s1 is None and s2 is None:
            return None
        return (s1 or 0.0) + (s2 or 0.0)
    if column != "gasClaim":
        return number(run[column])
    own = number(run["gasClaim"])
    after = number(run["claimGasTotal"])
    if own is None and after is None:
        return None
    return (own or 0.0) + (after or 0.0)


# The columns that say which block a line of the table in gas is of.
GAS_KEY_COLUMNS = (
    Column("Ledger"),
    Column("Asset"),
    Column("Shape"),
    Column("Level"),
    Column("N/Q", align="c"),
)


def gas_columns(unit: str, mark: str) -> tuple[Column, ...]:
    """The columns of a block of the table in gas: the block a line is of, then an entry point of the escrow each, in the unit of the block, which the title of the block carries. All is the gas of the target for the run."""
    return GAS_KEY_COLUMNS + tuple(
        Column(
            name,
            unit,
            unit_in_head=False,
            mark=mark if column == "gasClaim" else "",
        )
        for column, name in ENTRY_POINTS
    ) + (Column("All", unit, unit_in_head=False),)


def gas_table(runs: Csv) -> Table | Skipped:
    """The gas of the escrow per entry, by entry point and level, on EVM-target pairs, with its cost in USD: the median over the measured runs of each block of the gas of each entry point over the entries of the block. One line per ledger pair, shape of the scope, level and committee; the claim is the claims of the users after the run at packed digest."""
    node = [
        run
        for run in committed_measured(runs.rows)
        if run["ledger"] in EVM_TARGET_LEDGERS and (number(run["keyCount"]) or 0) > 0
    ]
    if not node:
        return Skipped("no measured run of a block without a fault on an EVM-target pair")
    try:
        price = usd_per_gas(runs.rows)
    except ValueError as error:
        return Skipped(str(error))

    by_cell: dict[str, list[Row]] = defaultdict(list)
    for run in node:
        by_cell[run["cell"]].append(run)

    def place(cell: str) -> tuple:
        first = by_cell[cell][0]
        return (
            rank(LEDGER_ORDER, first["ledger"]),
            rank(ASSET_ORDER, first["asset"] or DEFAULT_ASSET),
            whole(first["keyCount"]),
            whole(first["contracts"]),
            whole(first["holdersPerContract"]),
            rank(LEVEL_ORDER, level_of(first)),
            whole(first["committeeSize"]),
            whole(first["quorumSize"]),
        )

    gas_rows: list[list[Cell]] = []
    usd_rows: list[list[Cell]] = []
    any_claims = False
    for cell in sorted(by_cell, key=place):
        mine = by_cell[cell]
        first = mine[0]
        entries = number(first["keyCount"])
        assert entries is not None

        def per_entry(column: str) -> float | None:
            held = [
                value for run in mine if (value := gas_of(run, column)) is not None
            ]
            return median([value / entries for value in held])

        values = [per_entry(column) for column, _ in ENTRY_POINTS]
        values.append(per_entry("targetGasTotal"))
        any_claims = any_claims or values[len(ENTRY_POINTS) - 1] is not None
        key = [
            Text(label(LEDGER_LABEL, first["ledger"])),
            Text(label({}, first["asset"] or DEFAULT_ASSET)),
            Text(shape_of(first)),
            Text(label(LEVEL_LABEL, level_of(first))),
            Text(f"{whole(first['committeeSize'])}/{whole(first['quorumSize'])}"),
        ]
        gas_rows.append(key + [Figure(value, "gas") for value in values])
        usd_rows.append(
            key
            + [
                Figure(
                    None if price is None or value is None else value * price,
                    "USD",
                    0,
                    3,
                )
                for value in values
            ]
        )

    mark = DAGGER if any_claims else ""
    notes: list[Note] = []
    if price is None:
        notes.append(Note("", NO_PRICE_NOTE))
    else:
        notes.append(
            Note(
                "",
                f"At the price of runs.csv, a million gas costs {price * 1e6:.4g} USD.",
            )
        )
    if any_claims:
        notes.append(Note(DAGGER, CLAIMS_NOTE))
    return Table(
        "gas",
        "The gas of the escrow per entry, by ledger pair, entry point and level, "
        "on EVM-target pairs, and what it costs in USD.",
        (
            Part("Gas per entry", gas_columns("gas", mark), gas_rows),
            Part("Cost per entry (USD)", gas_columns("USD", mark), usd_rows),
        ),
        notes,
        cells=len(by_cell),
        runs=len(node),
    )


# ---- The committee -----------------------------------------------------------

PHASE_RUNS = (
    "cell",
    "run",
    "status",
    "conflicts",
    "abortAt",
    "fault",
    "ledger",
    "asset",
    "direction",
    "contracts",
    "holdersPerContract",
    "keys",
    "committeeSize",
    "quorumSize",
    "migrationGranularity",
    *(column for column, _ in PHASES),
)

# A line with the intervals of its two costs needs three sizes at least: two
# give a line with no residual to estimate an interval from (fit.py).
MINIMUM_SIZES = 3

FIT_NOTE = (
    "A line is fitted by ordinary least squares through the medians of each "
    "phase, one point per size of the committee: its intercept is the fixed "
    "cost of the phase and its slope its cost per member. In brackets, the "
    "95 percent interval of Student's t."
)


def bounds(interval: tuple[float, float] | None) -> tuple[float | None, float | None]:
    """The two ends of an interval, and two empty ends when there is none."""
    return (None, None) if interval is None else interval


def committee_groups(
    runs: Sequence[Row],
) -> list[tuple[tuple, list[tuple[int, int, list[Row]]]]]:
    """The groups of blocks that differ by the size of their committee alone, each with its blocks by size, from the smallest: the blocks of one ledger, asset, level, direction and shape of the scope, over three sizes at least. The second experiment varies the committee at one shape alone, so its blocks are told from the others without the grid of the campaign."""
    by_group: dict[tuple, dict[str, list[Row]]] = defaultdict(lambda: defaultdict(list))
    for run in runs:
        group = (
            run["ledger"],
            run["asset"] or DEFAULT_ASSET,
            run["direction"],
            level_of(run),
            run["contracts"],
            run["holdersPerContract"],
            run["keys"],
        )
        by_group[group][run["cell"]].append(run)

    def place(group: tuple) -> tuple:
        ledger, asset, _, level, *_ = group
        return (rank(LEDGER_ORDER, ledger), rank(ASSET_ORDER, asset)) + (
            rank(LEVEL_ORDER, level),
            group[4:],
        )

    groups: list[tuple[tuple, list[tuple[int, int, list[Row]]]]] = []
    for group in sorted(by_group, key=place):
        # By size, by quorum, and by the name of the block where two blocks
        # of a group stand on one size.
        cells = sorted(
            (
                (whole(rows[0]["committeeSize"]), whole(rows[0]["quorumSize"]), name, rows)
                for name, rows in by_group[group].items()
            ),
            key=lambda cell: cell[:3],
        )
        cells = [(size, quorum, rows) for size, quorum, _, rows in cells]
        if len({size for size, _, _ in cells}) >= MINIMUM_SIZES:
            groups.append((group, cells))
    return groups


def committee_table(runs: Csv) -> Table | Skipped:
    """The cost of a committee, per phase: the fixed cost and the cost per member of each phase, fitted on the blocks that differ by the size of their committee alone, with the intervals of Student's t. One block of the table per group of such blocks."""
    groups = committee_groups(committed_measured(runs.rows))
    if not groups:
        return Skipped(
            "no blocks of one ledger and one shape of the scope differ by the "
            "size of their committee alone over three sizes at least"
        )
    parts: list[Part] = []
    count_cells = 0
    count_runs = 0
    for group, cells in groups:
        ledger, asset, _, level, *_ = group
        count_cells += len(cells)
        count_runs += sum(len(rows) for _, _, rows in cells)
        rows: list[list[Cell]] = []
        for column, name in PHASES:
            points = []
            for size, _, mine in cells:
                latencies = [
                    value
                    for run in mine
                    if (value := number(run[column])) is not None
                ]
                if latencies:
                    points.append((size, statistics.median(latencies)))
            if len(points) < MINIMUM_SIZES:
                continue
            fitted = fit_line(points)
            fixed, per_member = fitted.fixed_cost_interval, fitted.cost_per_entry_interval
            rows.append(
                [
                    Text(name),
                    Interval(fitted.fixed_cost, *bounds(fixed), "ms", 0, 3),
                    Interval(fitted.cost_per_entry, *bounds(per_member), "ms", 0, 3),
                ]
            )
        sizes = sorted({size for size, _, _ in cells})
        parts.append(
            Part(
                f"{label(LEDGER_LABEL, ledger)}, {asset}, "
                f"{shape_of(cells[0][2][0])}, {label(LEVEL_LABEL, level)}: "
                f"committees of {joined(thousands(size) for size in sizes)} members",
                (
                    Column("Phase"),
                    Column("Fixed cost", "ms"),
                    # The head is shorter than the cost it names, for the
                    # table to fit one column of the page.
                    Column("Per member", "ms"),
                ),
                rows,
            )
        )
    return Table(
        "committee",
        "The cost of a committee, per phase: the fixed cost and the cost per "
        "member of each phase, fitted on the blocks that differ by the size of "
        "their committee alone.",
        parts,
        (Note("", FIT_NOTE),),
        cells=count_cells,
        runs=count_runs,
        span=COLUMN,
    )


# ---- The extrapolation -------------------------------------------------------

EXTRAPOLATION_COLUMNS = (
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

# The cost per entry is written per this number of entries. In milliseconds
# per entry, the slopes of a campaign span five orders of magnitude, and the
# smallest would need a power of ten.
PER_ENTRIES = 1000

SLOPE_NOTE = (
    "The slope is the cost per entry of the line fitted by ordinary least "
    "squares through the medians of the phase, one point per block, with its "
    "95 percent interval of Student's t. The halves carry the slope fitted on "
    "the blocks of the smaller half of the measured sizes and on those of the "
    "larger half: a slope that stays within the interval of the other half "
    "stays flat as the blocks grow."
)

# The halves of the sizes exist from four sizes, two for each half (fit.py,
# halved_slopes): under four, extrapolate.py writes their columns empty.
LEAST_SIZES_FOR_HALVES = 4

NO_HALVES_NOTE = (
    "A group with fewer than four sizes has no halves, and its four columns "
    "are a dash."
)


def slope_of(row: Row, prefix: str) -> Interval:
    """A slope that extrapolation.csv holds, in ms per 1,000 entries, with the low and the high of its interval; empty where the fit gives none."""
    return Interval(
        *(
            None if number(row[column]) is None else number(row[column]) * PER_ENTRIES
            for column in (f"{prefix}Ms", f"{prefix}LowMs", f"{prefix}HighMs")
        ),
        "ms",
        0,
        3,
    )


def span_of(text: str) -> str:
    """The sizes a half of the measured sizes holds, as extrapolation.csv writes them (``1-10``): its thousands separated and an en dash between the two ends. A text of another shape is its own."""
    first, sep, last = text.partition("-")
    if not (sep and first.isdigit() and last.isdigit()):
        return text
    return f"{thousands(int(first))}–{thousands(int(last))}"


def extrapolation_table(extrapolation: Csv) -> Table | Skipped:
    """The extrapolation, per ledger, asset, level and committee: for each phase, the cost per entry of the line fitted through the blocks of the group, and the test of half the slope, which is the slope fitted on each half of the measured sizes. Every figure is what extrapolation.csv holds. One block of the table per group of blocks."""
    fits: dict[tuple, dict[str, Row]] = defaultdict(dict)
    sizes: dict[tuple, set[int]] = defaultdict(set)
    for row in extrapolation.rows:
        if row["multiple"]:
            # A size beyond the measured ones: its fit is that of the rows of
            # the measured sizes.
            continue
        group = (
            row["ledger"],
            row["asset"],
            row["level"],
            row["direction"],
            row["committeeSize"],
            row["quorumSize"],
        )
        fits[group].setdefault(row["phase"], row)
        sizes[group].add(whole(row["entries"]))
    if not fits:
        return Skipped("extrapolation.csv holds no row at a measured size")

    def place(group: tuple) -> tuple:
        ledger, asset, level, _, committee, quorum = group
        return (
            rank(LEDGER_ORDER, ledger),
            rank(ASSET_ORDER, asset),
            rank(LEVEL_ORDER, level),
            whole(committee),
            whole(quorum),
        )

    parts: list[Part] = []
    count_cells = 0
    count_runs = 0
    no_halves = False
    for group in sorted(fits, key=place):
        phases = fits[group]
        ledger, asset, level, _, committee, quorum = group
        held = next(iter(phases.values()))
        count_cells += whole(held["cells"])
        count_runs += whole(held["runs"])
        smallest, largest = min(sizes[group]), max(sizes[group])
        no_halves = no_halves or len(sizes[group]) < LEAST_SIZES_FOR_HALVES
        span = (
            f"from {thousands(smallest)} to {thousands(largest)} entries"
            if smallest != largest
            else f"{thousands(smallest)} entries"
        )
        rows = [
            [
                Text(name),
                slope_of(phases[column], "costPerEntry"),
                Text(span_of(phases[column]["smallerHalfEntries"]) or "--"),
                slope_of(phases[column], "costPerEntrySmallerHalf"),
                Text(span_of(phases[column]["largerHalfEntries"]) or "--"),
                slope_of(phases[column], "costPerEntryLargerHalf"),
            ]
            for column, name in PHASES
            if column in phases
        ]
        parts.append(
            Part(
                f"{label(LEDGER_LABEL, ledger)}, {asset}, "
                f"{label(LEVEL_LABEL, level)}, N/Q {committee}/{quorum}: "
                f"{held['cells']} blocks, {thousands(whole(held['runs']))} runs, "
                f"{span}",
                (
                    Column("Phase"),
                    Column("Slope", "ms"),
                    Column("Smaller half: entries"),
                    Column("Smaller half", "ms"),
                    Column("Larger half: entries"),
                    Column("Larger half", "ms"),
                ),
                rows,
            )
        )
    notes = [Note("", SLOPE_NOTE)]
    if no_halves:
        notes.append(Note("", NO_HALVES_NOTE))
    if held["note"]:
        notes.append(Note("", held["note"]))
    return Table(
        "extrapolation",
        "The cost of a migration per entry, per ledger, asset, level and "
        "committee: for each phase, the slope of the line fitted through the "
        "blocks of the group, and the test of half the slope. The slopes are in "
        "milliseconds per 1,000 entries.",
        parts,
        notes,
        cells=count_cells,
        runs=count_runs,
        size=SCRIPT,
    )


# ---- The six tables ----------------------------------------------------------

# The tables in the order of the paper, what each holds, what each reads,
# and what builds it.
TABLES: tuple[TableSpec, ...] = (
    TableSpec(
        "blocks",
        "One line per block: its variables, its runs, the share of its runs "
        "whose post-conditions hold, the latency of the run end to end with "
        "the interval of its median, and the gas of its target.",
        ((RUNS, CELL_RUNS), (CELLS, CELL_COLUMNS)),
        cells_table,
    ),
    TableSpec(
        "post-conditions",
        "The post-conditions of the level met, by level and ledger: the "
        "blocks, the runs, those committed and aborted, and the share that holds.",
        ((CELLS, CELL_COLUMNS),),
        post_conditions_table,
    ),
    TableSpec(
        "exit",
        "One line per violation and committee: the outcome, the time to see "
        "the fault and the time to the outcome with the intervals of their "
        "medians, the cost before the outcome, the members the verifier "
        "names, and whether the exit is clean.",
        ((EXIT, EXIT_COLUMNS),),
        exit_table,
    ),
    TableSpec(
        "gas",
        "The gas per entry by ledger pair, entry point and level on EVM-target pairs, "
        "with its cost in USD.",
        ((RUNS, GAS_RUNS),),
        gas_table,
    ),
    TableSpec(
        "committee",
        "The fixed cost and the cost per member of each phase, fitted on "
        "the blocks that differ by the size of their committee alone.",
        ((RUNS, PHASE_RUNS),),
        committee_table,
    ),
    TableSpec(
        "extrapolation",
        "The cost per entry of each phase, per ledger, level and committee, "
        "with the slope of each half of the measured sizes.",
        ((EXTRAPOLATION, EXTRAPOLATION_COLUMNS),),
        extrapolation_table,
    ),
)
