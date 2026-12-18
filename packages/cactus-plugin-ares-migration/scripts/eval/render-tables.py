#!/usr/bin/env python3
"""The six tables of the evaluation campaign, as LaTeX and as markdown.

The tables read are those that post-process.ts writes under ``csv/`` in a
directory of reports (runs.csv, cells.csv and exit.csv), and
extrapolation.csv, which extrapolate.py writes among them. The figures are
drawn from the tables of CSV alone, never from the reports, and so are the
tables of the paper: what the post-processing wrote is what is set.

The tables, in the order of the paper:

``blocks``
    One line per block: its variables, its runs, the share of its runs
    whose post-conditions hold, the latency of the run end to end with the
    interval of its median, and the gas of its target.
``post-conditions``
    The post-conditions of the level met, by level and ledger.
``exit``
    One line per violation and committee: the outcome, the time to see the
    fault and the time to the outcome with the intervals of their medians,
    the cost before the outcome, the members the verifier names, and
    whether the exit is clean.
``gas``
    The gas per entry by entry point and level on the local node, with its
    cost in USD at the price that runs.csv holds beside its gas.
``committee``
    The fixed cost and the cost per member of each phase, fitted on the
    blocks that differ by the size of their committee alone.
``extrapolation``
    The cost per entry of each phase, with the slope of each half of the
    measured sizes.

What is written, to ``tables/`` in the directory of the output: one file
of LaTeX and one of markdown per table (``<name>.tex`` and ``<name>.md``),
and ``index.md``, with one line per table: what it holds, from how many
blocks and runs, and what was skipped for want of data.

A table is never a failure for want of data: one with nothing to set is
skipped, and the index says why (a file of CSV that is not there or holds
its header alone, a column it does not have). A file of a render before,
of a table that this one skips, is left where it is and named in the index.

The exit code is 0 once the arguments are taken and a table of CSV can be
read, also when every table is skipped. It is 2 when an argument is
refused and when no table of CSV can be read in the directory of the
reports; the usage is written on stderr with each. An option is named
whole: a prefix of an option is refused as one that is unknown.

From the directory of the package, with the Python environment of the
campaign (``local/venv`` at the root of the repository), over the tables
that post-process.ts wrote:

    local/venv/bin/python scripts/eval/render-tables.py --report-dir <dir>
    local/venv/bin/python scripts/eval/render-tables.py --report-dir <dir> --out-dir <dir> --formats latex,markdown
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from typing import Sequence

# The package of the figures and of the tables sits beside the entry points
# and is imported from here. A run by hand would leave its bytecode under
# __pycache__: the modules are compiled in memory alone, as the
# extrapolation does.
sys.dont_write_bytecode = True

from aresfig import latex, markdown, tables  # noqa: E402

# ---- Where the tables are ----------------------------------------------------

CSV_DIRECTORY_NAME = "csv"
OUTPUT_DIRECTORY_NAME = "output"
TABLES_DIRECTORY_NAME = "tables"
INDEX = "index.md"

# ---- What is written ---------------------------------------------------------

LATEX = "latex"
MARKDOWN = "markdown"

# The formats a table is written in, by their name in --formats: the
# extension of the file and the function that writes it.
WRITERS = {
    LATEX: (".tex", latex.latex),
    MARKDOWN: (".md", markdown.markdown),
}
DEFAULT_FORMATS = "latex,markdown"

# ---- The command -------------------------------------------------------------

# How the script is called, as it says so when an argument is refused
# (argparse writes `usage: ` before it).
USAGE = (
    "render-tables.py --report-dir <dir> "
    "[--out-dir <dir>] [--formats latex,markdown] [--confidence 0.95]"
)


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


def formats(text: str) -> tuple[str, ...]:
    """The value of --formats: latex, markdown or the two, separated by a comma, in the order they are named above. One that is unknown, or none at all, is refused."""
    named = [kind.strip() for kind in text.split(",") if kind.strip()]
    if not named or any(kind not in WRITERS for kind in named):
        raise argparse.ArgumentTypeError(
            f"{text!r} is not {LATEX}, {MARKDOWN} or the two separated by a "
            "comma; --formats names the formats the tables are written in"
        )
    return tuple(kind for kind in WRITERS if kind in named)


def parse_arguments(argv: Sequence[str] | None) -> argparse.Namespace:
    """The arguments of the script. One that is unknown, missing or malformed is refused with the usage and the exit code 2."""
    parser = argparse.ArgumentParser(
        prog="render-tables.py",
        usage=USAGE,
        # An option is named whole or not at all: a prefix of an option is
        # another option misspelt, and is refused as one that is unknown.
        allow_abbrev=False,
        description=(
            "Writes the six tables of the evaluation campaign, as LaTeX and "
            "as markdown, from its tables of CSV."
        ),
    )
    parser.add_argument(
        "--report-dir",
        type=Path,
        required=True,
        help="the directory of the reports, under whose csv/ the tables are",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        help=(
            "where the tables are written, under tables/ (default: output "
            "in the directory of the reports)"
        ),
    )
    parser.add_argument(
        "--formats",
        type=formats,
        default=tuple(WRITERS),
        help="the formats the tables are written in, separated by commas "
        f"(default: {DEFAULT_FORMATS})",
    )
    parser.add_argument(
        "--confidence",
        type=confidence_level,
        default=0.95,
        help="target confidence level in (0, 1) (default: 0.95)",
    )
    return parser.parse_args(argv)


# ---- Reading the tables ------------------------------------------------------


def read_tables(directory: Path) -> tuple[dict[str, tables.Csv | None], dict[str, str]]:
    """The tables of CSV the six tables read, and why each could not be read when it could not. extrapolation.csv is looked for among the other tables, where extrapolate.py writes it, and at the root of the directory of the reports."""
    among = directory / CSV_DIRECTORY_NAME
    paths = {
        tables.RUNS: among / tables.RUNS,
        tables.CELLS: among / tables.CELLS,
        tables.EXIT: among / tables.EXIT,
        # The contract of the campaign has it at the root as well.
        tables.EXTRAPOLATION: next(
            (
                path
                for path in (
                    among / tables.EXTRAPOLATION,
                    directory / tables.EXTRAPOLATION,
                )
                if path.is_file()
            ),
            among / tables.EXTRAPOLATION,
        ),
    }
    read: dict[str, tables.Csv | None] = {}
    unreadable: dict[str, str] = {}
    for file, path in paths.items():
        read[file], unreadable[file] = tables.read_csv(path)
    return read, unreadable


# ---- The index ---------------------------------------------------------------


def read_line(read: dict[str, tables.Csv | None], directory: Path) -> str:
    """What the index says of the tables of CSV it read: how many rows each holds, and of which it holds none."""
    said: list[str] = []
    for file, table in read.items():
        if table is None:
            said.append(f"no {file}")
        elif file == tables.RUNS:
            cells = len({row["cell"] for row in table.rows})
            said.append(f"{file} ({len(table.rows)} runs of {cells} blocks)")
        elif file == tables.EXTRAPOLATION:
            said.append(f"{file} ({len(table.rows)} rows)")
        else:
            said.append(f"{file} ({len(table.rows)} blocks)")
    return f"Read under `{directory}`: " + "; ".join(said) + "."


def index(
    read: dict[str, tables.Csv | None],
    directory: Path,
    written: dict[str, tuple[tables.Table, list[Path]]],
    skipped: dict[str, str],
    stale: dict[str, list[str]],
    out: Path,
) -> str:
    """The index of the tables: one line per table, in the order of the paper, with what it holds, from how many blocks and runs, the files written, and what was skipped for want of data."""
    lines = [
        "# The tables of the campaign",
        "",
        tables.LEDGER_TESTBEDS_NOTE,
        "",
        read_line(read, directory),
        "",
        "| Table | Written | Holds | Blocks | Runs | Skipped for want of data |",
        "| :--- | :--- | :--- | ---: | ---: | :--- |",
    ]
    for spec in tables.TABLES:
        holds, cells, runs, files, why = spec.holds, "--", "--", "", ""
        if spec.name in written:
            table, paths = written[spec.name]
            cells, runs = str(table.cells), str(table.runs)
            files = ", ".join(
                f"[{path.name}]({path.name})" for path in paths
            )
        else:
            why = skipped[spec.name]
            if stale.get(spec.name):
                why += " Left from a render before: " + ", ".join(
                    f"`{name}`" for name in stale[spec.name]
                )
        lines.append(
            f"| `{spec.name}` | {files} | {holds} | {cells} | {runs} | {why} |"
        )
    lines += ["", f"The tables are in `{out}`.", ""]
    return "\n".join(lines)


# ---- Writing -----------------------------------------------------------------


def main(argv: Sequence[str] | None = None) -> int:
    arguments = parse_arguments(argv)
    tables.INTERVAL_LEVEL = arguments.confidence
    # The directory as the scripts of the package name it (path.resolve of
    # Node): absolute and without `..`, with its symbolic links as they are.
    directory = Path(os.path.abspath(arguments.report_dir))
    out = Path(os.path.abspath(arguments.out_dir or directory / OUTPUT_DIRECTORY_NAME))
    written_to = out / TABLES_DIRECTORY_NAME
    read, unreadable = read_tables(directory)
    if all(table is None for table in read.values()):
        print(
            f"render-tables.py: no table of CSV can be read under "
            f"{directory / CSV_DIRECTORY_NAME} ("
            + "; ".join(unreadable.values())
            + "); run `yarn eval:post-process` first",
            file=sys.stderr,
        )
        print(f"usage: {USAGE}", file=sys.stderr)
        return 2

    written_to.mkdir(parents=True, exist_ok=True)
    written: dict[str, tuple[tables.Table, list[Path]]] = {}
    skipped: dict[str, str] = {}
    stale: dict[str, list[str]] = {}
    for spec in tables.TABLES:
        reason = tables.lacking(spec, read, unreadable)
        built = None if reason else spec.build(*(read[file] for file, _ in spec.reads))
        if reason or isinstance(built, tables.Skipped):
            skipped[spec.name] = reason or built.reason
            # A file of a render before stays where it is: the index names it,
            # so that none takes it for a table of this render.
            stale[spec.name] = [
                f"{spec.name}{extension}"
                for extension, _ in WRITERS.values()
                if (written_to / f"{spec.name}{extension}").is_file()
            ]
            print(f"{spec.name}: skipped, {skipped[spec.name]}")
            continue
        paths: list[Path] = []
        for kind in arguments.formats:
            extension, writer = WRITERS[kind]
            path = written_to / f"{spec.name}{extension}"
            path.write_text(writer(built), encoding="utf-8")
            paths.append(path)
        written[spec.name] = (built, paths)
        print(
            f"{spec.name}: {built.cells} blocks, {built.runs} runs; "
            + ", ".join(str(path.relative_to(out)) for path in paths)
        )

    index_path = written_to / INDEX
    index_path.write_text(
        index(read, directory, written, skipped, stale, written_to),
        encoding="utf-8",
    )
    print(f"The index of the tables is in {index_path}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
