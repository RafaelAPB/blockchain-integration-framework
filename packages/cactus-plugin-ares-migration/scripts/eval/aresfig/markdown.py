"""The tables of the evaluation campaign as markdown.

A table is its caption and a pipe table: the unit of each column in the
head of the column, a note under the table when a mark needs one, and a
value that does not apply as a dash. A table of several blocks is a pipe
table per block, under the title of the block.

From the directory of the package, with the Python environment of the
campaign (``local/venv`` at the root of the repository), the entry point
scripts/eval/render-tables.py writes one file of markdown per table.
"""

from __future__ import annotations

from .tables import Cell, Column, Digits, Figure, Interval, Part, Table, Text, check

# A value that does not apply.
DASH = "--"

# The digits of a power of ten, raised.
RAISED = str.maketrans("0123456789-", "⁰¹²³⁴⁵⁶⁷⁸⁹⁻")

# How a column is set in a pipe table, by how LaTeX sets it: to the left for
# text, to the right for figures.
RULE = {"l": ":---", "r": "---:", "c": ":---:"}


def escape(text: str) -> str:
    """A text as a cell of a pipe table holds it: a pipe is escaped, as it would end the cell, and a line is one line."""
    return text.replace("|", "\\|").replace("\n", " ")


def number(digits: Digits) -> str:
    """A number as plain text: its thousands separated by a comma, and a mantissa times a power of ten, raised, where it is written as one."""
    if digits.power is not None:
        mantissa = digits.whole + (f".{digits.fraction}" if digits.fraction else "")
        power = str(digits.power).translate(RAISED)
        return f"{digits.sign}{mantissa} × 10{power}"
    whole = f"{int(digits.whole):,}"
    fraction = f".{digits.fraction}" if digits.fraction else ""
    return f"{digits.sign}{whole}{fraction}"


def cell(value: Cell) -> str:
    """A cell of a table as a pipe table holds it."""
    if isinstance(value, Text):
        return escape(value.value) + value.mark
    if isinstance(value, Figure):
        digits = value.digits()
        return DASH if digits is None else number(digits)
    median, low, high = value.digits()
    if median is None:
        return DASH
    if low is None or high is None:
        return number(median)
    return f"{number(median)} [{number(low)}, {number(high)}]"


def head(column: Column) -> str:
    """The head of a column: its title, the unit of the column in parentheses when the head carries it, and the mark a note explains."""
    title = column.title
    if column.unit and column.unit_in_head:
        title += f" ({column.unit})"
    return escape(title) + column.mark


def line(cells: list[str]) -> str:
    """A line of a pipe table."""
    return "| " + " | ".join(cells) + " |"


def alignment(column: Column, value: Cell) -> str:
    """How a column is set: as its column says when it says it, and else to the left for text and to the right for figures."""
    return RULE[column.align or ("l" if isinstance(value, Text) else "r")]


def block(part: Part) -> list[str]:
    """The lines of a block of a table: its title when it has one, the head of its columns, the line that says how they are set, and one line per row."""
    lines: list[str] = []
    if part.title:
        lines += [f"**{part.title}**", ""]
    lines.append(line([head(column) for column in part.columns]))
    lines.append(
        line(
            [
                alignment(column, value)
                for column, value in zip(part.columns, part.rows[0])
            ]
        )
    )
    lines.extend(line([cell(value) for value in row]) for row in part.rows)
    return lines


def markdown(table: Table) -> str:
    """The table as markdown: its caption in a lead of its own, a pipe table per block of the table, and the notes under them."""
    check(table)
    lines = [f"**{table.caption}**", ""]
    for part in table.parts:
        lines += [*block(part), ""]
    for note in table.notes:
        lines += [(f"{note.mark} " if note.mark else "") + note.text, ""]
    return "\n".join(lines).rstrip("\n") + "\n"
