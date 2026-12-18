#!/usr/bin/env python3
"""The figures of the evaluation campaign as three condensed frames, drawn
from its CSV tables.

The tables are those that post-process.ts writes under ``csv/`` in a
directory of reports, and extrapolation.csv, which extrapolate.py writes
beside them. The figures read runs.csv, calls.csv, receipts.csv, exit.csv
and extrapolation.csv, and nothing else: what the post-processing wrote is
what is plotted.

A frame is one figure that answers one question of the evaluation, with
lettered panels, at the width of the text block of the paper. Each is saved as a
PDF and as a PNG, with the numbers it drew in a CSV per panel beside it
(``figures/data/<frame>-<letter>-<panel>.csv``), so that every mark of a
figure traces to the table it came from. ``figures/index.md`` says what each
panel shows, from how many blocks and runs, and what was skipped.

``frame-cost`` (six panels)
    What a migration costs: (a) the latency of each phase stacked against the
    number of entries, on EVM–Fabric; (b) the same on EVM–EVM, with the
    baseline of the single operator; (c) the entries per second against the
    entries, by ledger pair and level; (d) the gas per entry on EVM–EVM by
    entry point and by level, with its cost in ETH; (e) the latency against
    the size of the committee, in total and per member; (f) the fixed cost and
    the cost per member of each phase, with their intervals.
``frame-exit`` (three panels)
    What a run does when a member is at fault: (a) the time of the verifier,
    at verification and at blame; (b) the size of the views, of the proofs
    and of the evidence bundle; (c) every violation by committee, its time to
    see the fault and its time to the outcome.
``frame-appendix`` (three panels)
    (a) The cost of one staging call by level; (b) the latency of each phase
    against the committee; (c) the extrapolation of the latency against the
    entries.

A panel with no data is skipped and named in the index, and a frame whose
every panel is skipped is not saved; a frame whose tables refuse to be drawn
is not drawn, and the index says why. The figures never fail for lack of
data. The exit code is 0 when every requested frame was written or skipped
for lack of data, 1 on an unexpected frame exception, and 2 when an argument
is refused or no table can be read under ``csv/``.

A block of one asset is never pooled with a block of another: a frame draws
the asset with the most blocks, and the index names the others. Blocks with
faults are in no panel but the exit, which reads exit.csv. Warm-up runs are
never drawn. Gas is read from the rows on the local node alone, where a
ledger meters it; the cost in USD is the ratio the table holds beside each
gas, and the figures hold no price of their own.

The style is that of the frames of ``aresfig.style``: the feel of the
figures of Harmonia, at the size of the text of the paper.

From the directory of the package, with the Python environment of the
campaign (``local/venv`` at the root of the repository):

    local/venv/bin/python scripts/eval/render-figures.py --report-dir <dir> [--out-dir <dir>] [--format pdf|png|both] [--frames cost,exit,appendix]
"""

from __future__ import annotations

import argparse
import csv
import math
import os
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path

# The package of the figures sits beside the script and is imported from
# here. The interpreter is told to leave no bytecode under it.
sys.dont_write_bytecode = True

import matplotlib  # noqa: E402

matplotlib.use("Agg")

import matplotlib.pyplot as plt  # noqa: E402

from aresfig import derived, frames, io, style  # noqa: E402

FIGURES_DIRECTORY = "figures"
DATA_DIRECTORY = "data"
INDEX_FILE = "index.md"


def frame_names(text: str) -> tuple[str, ...]:
    """The value of ``--frames``: the frames to draw, by name and separated by commas; a name the registry does not know, or one named twice, is refused."""
    names = [named.strip() for named in text.split(",") if named.strip()]
    if not names:
        raise argparse.ArgumentTypeError("--frames names at least one frame")
    unknown = [named for named in names if named not in frames.FRAMES]
    if unknown:
        raise argparse.ArgumentTypeError(
            f"{', '.join(unknown)} is not a frame; the frames are "
            f"{', '.join(frames.FRAMES)}"
        )
    if len(set(names)) != len(names):
        raise argparse.ArgumentTypeError("--frames names a frame once at most")
    return tuple(names)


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


def parse_arguments(argv: Sequence[str] | None) -> argparse.Namespace:
    """The arguments of the script. One that is unknown, missing or malformed is refused with the usage and the exit code 2."""
    parser = argparse.ArgumentParser(
        prog="render-figures.py",
        description=(
            "Draws the figures of the evaluation campaign, as three condensed "
            "frames, from its CSV tables."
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
        default=None,
        help="where the figures are written (default: output in the directory of the reports)",
    )
    parser.add_argument(
        "--format",
        choices=("pdf", "png", "both"),
        default="both",
        help="the files of a frame: a PDF, a PNG at 300 dpi, or both (default: both)",
    )
    parser.add_argument(
        "--frames",
        type=frame_names,
        default=tuple(frames.FRAMES),
        help="the frames to draw, separated by commas (default: every frame)",
    )
    parser.add_argument(
        "--confidence",
        type=confidence_level,
        default=0.95,
        help="target confidence level in (0, 1) (default: 0.95)",
    )
    return parser.parse_args(argv)


def field(value: object) -> str:
    """One field of a data file: a number as the shortest text that reads back as it, and empty where there is none."""
    if value is None:
        return ""
    if isinstance(value, float):
        return "" if math.isnan(value) else str(value)
    return str(value)


def write_data(path: Path, header: Sequence[str], rows: Sequence[Sequence[object]]) -> None:
    """The numbers a panel drew, as a CSV beside its frame: one row per mark, under a header that names the block or the series."""
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(header)
        for row in rows:
            writer.writerow(field(value) for value in row)


def save(figure, name: str, directory: Path, fmt: str) -> list[Path]:
    """Saves a frame as a PDF and as a PNG of 300 dots to the inch, at exactly the size it was drawn: cropped to what it holds, it would come out narrower, and the paper, scaling it back to its width, would enlarge its type."""
    written: list[Path] = []
    if fmt in ("pdf", "both"):
        path = directory / f"{name}.pdf"
        figure.savefig(path)
        written.append(path)
    if fmt in ("png", "both"):
        path = directory / f"{name}.png"
        figure.savefig(path, dpi=style.PNG_DPI)
        written.append(path)
    plt.close(figure)
    return written


def cell_line(tables: io.Tables) -> str:
    """What the tables hold of the measured runs, for the head of the index."""
    if tables.runs is None:
        return "The table of the measured runs (csv/runs.csv) could not be read."
    runs = io.measured(tables.runs)
    return (
        "The panels draw the committed measured runs of the blocks that ran "
        f"without a fault: {many(io.cell_count(runs), 'block')}, {many(len(runs), 'run')}."
    )


def many(count: int, thing: str) -> str:
    """A count with its noun, in the plural where there is more than one."""
    return f"{frames.tick_text(count)} {thing}{'' if count == 1 else 's'}"


def write_index(
    path: Path,
    report_dir: Path,
    tables: io.Tables,
    drawn: Mapping[str, tuple[frames.Frame | None, list[Path]]],
    failed: Mapping[str, str],
) -> None:
    """The index of the figures: one line per frame and per panel, with what each shows, from how many blocks and runs, and what was skipped for lack of data."""
    lines = [
        "# Figures of the evaluation",
        "",
        f"The frames are drawn from the tables under `{report_dir / io.CSV_DIRECTORY}`.",
        "",
        style.LEDGER_TESTBEDS_NOTE,
        "",
        cell_line(tables),
        "",
        "| Frame | Panels drawn | Panels skipped | Files |",
        "| --- | --- | --- | --- |",
    ]
    for name, (frame, written) in drawn.items():
        panels = () if frame is None else frame.panels
        prepared = [panel for panel in panels if isinstance(panel, frames.Prepared)]
        skipped = [panel for panel in panels if isinstance(panel, frames.Skipped)]
        files = ", ".join(str(file) for file in written) or (
            f"none: not drawn, {failed[name]}"
            if name in failed
            else "none: every panel was skipped"
        )
        why = "none" if not skipped else ", ".join(f"({panel.letter})" for panel in skipped)
        lines.append(f"| {name} | {len(prepared)} of {len(panels)} | {why} | {files} |")
    lines += [
        "",
        "## Panels",
        "",
        "| Frame | Panel | What it shows | Blocks | Runs | Data | Skipped, or partial |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for frame, _ in drawn.values():
        if frame is None:
            continue
        for panel in frame.panels:
            if isinstance(panel, frames.Skipped):
                lines.append(
                    f"| {frame.name} | ({panel.letter}) {panel.slug} | {panel.shows} | "
                    f"0 | 0 | none | skipped: {panel.reason} |"
                )
            else:
                data = f"{DATA_DIRECTORY}/{frame.name}-{panel.letter}-{panel.slug}.csv"
                said = "none" if panel.partial is None else f"partial: {panel.partial}"
                lines.append(
                    f"| {frame.name} | ({panel.letter}) {panel.slug} | {panel.shows} | "
                    f"{panel.cells} | {panel.runs} | {data} | {said} |"
                )
    notes = [
        f"{frame.name}: {note}"
        for frame, _ in drawn.values()
        if frame is not None
        for note in frame.notes
    ]
    if notes:
        lines += ["", "## Notes", ""] + [f"- {note}" for note in notes]
    if failed:
        lines += ["", "## Frames not drawn", ""] + [
            f"- {name}: {reason}" for name, reason in failed.items()
        ]
    if tables.unreadable:
        lines += ["", "## Tables not read", ""] + [
            f"- {problem}" for problem in tables.unreadable
        ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main(argv: Sequence[str] | None = None) -> int:
    try:
        arguments = parse_arguments(argv)
    except SystemExit as error:
        # argparse said the usage and the error: the exit code is its own.
        return int(error.code)
    io.INTERVAL_LEVEL = arguments.confidence
    report_dir = Path(os.path.abspath(arguments.report_dir))
    tables = io.read_tables(report_dir)
    if not tables.any():
        print(
            f"render-figures.py: no table can be read under {tables.directory}; "
            "run the post-processing first",
            file=sys.stderr,
        )
        return 2
    out_dir = arguments.out_dir if arguments.out_dir is not None else report_dir / "output"
    figures = out_dir / FIGURES_DIRECTORY
    data = figures / DATA_DIRECTORY
    figures.mkdir(parents=True, exist_ok=True)
    data.mkdir(parents=True, exist_ok=True)
    drawn: dict[str, tuple[frames.Frame | None, list[Path]]] = {}
    failed: dict[str, str] = {}
    with matplotlib.rc_context():
        palette = style.use()
        for name in arguments.frames:
            try:
                frame = frames.FRAMES[name](tables, palette)
            except Exception as error:  # noqa: BLE001
                # A frame the tables refused is not drawn; the others go on.
                plt.close("all")
                failed[name] = f"{type(error).__name__}: {error}"
                print(f"{name}: not drawn: {failed[name]}", file=sys.stderr)
                drawn[name] = (None, [])
                continue
            for panel in frame.panels:
                if isinstance(panel, frames.Prepared):
                    write_data(
                        data / f"{name}-{panel.letter}-{panel.slug}.csv",
                        panel.header,
                        panel.rows,
                    )
            if not any(isinstance(panel, frames.Prepared) for panel in frame.panels):
                plt.close(frame.figure)
                print(f"{name}: not drawn, every panel was skipped for lack of data")
                drawn[name] = (frame, [])
                continue
            written = save(frame.figure, name, figures, arguments.format)
            drawn[name] = (frame, written)
            for path in written:
                print(path)
            if name == "cost":
                derived.write_derived_tables(tables, data)
    write_index(figures / INDEX_FILE, report_dir, tables, drawn, failed)
    print(figures / INDEX_FILE)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
