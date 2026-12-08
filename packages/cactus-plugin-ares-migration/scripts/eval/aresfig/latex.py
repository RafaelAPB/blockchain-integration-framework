r"""The tables of the evaluation campaign as LaTeX.

A table is a float for a paper set with booktabs, and nothing beyond it:
the rules of booktabs, a caption above the table, a label, the unit of each
column in the head of the column, and a note under the table when a mark
needs one. A table wider than one column of the page is a ``table*``, over
the whole width of the text; a narrower one is a ``table``, in one column.
A figure is set in plain text: the thousands are separated by a thin space
written ``{,}`` in a figure and in a text alike, a percent is ``\%``, and
a minus is the sign of mathematics. A value that does not apply is a dash.

A table with more lines than a float can hold is written as floats one
after the other: the first holds the caption and the label, the others say
that they continue it, and each holds the head of its columns again.

A table of several blocks sets the title of each block above its rows, with
the head of its columns.

A column of text marked to wrap takes what the page leaves. The block is
measured as it stands, and the space between the columns of the block
grows first, up to 8 pt, so that no two figures of adjacent columns
stand close: where the block stands in the line as it is, the space grows
out of what the line leaves beyond it, and the column keeps its width;
where the block is wider than the line, the space grows out of what the
column can give, and the column takes what is left, and never less than
its longest word. Where the block is wider than the line even with the
column at its longest word, the column takes what the line leaves and the
space stays. There the text of the column wraps. What measures and what
wraps is in LaTeX alone, with no package.

Three names of the paper are set as the paper sets them, wherever a text
holds them as words: the committee and its quorum, and the two digests of
the plan.

From the directory of the package, with the Python environment of the
campaign (``local/venv`` at the root of the repository), the entry point
scripts/eval/render-tables.py writes one file of LaTeX per table, to be
read by a paper with ``\input``.
"""

from __future__ import annotations

import re
from typing import NamedTuple

from .tables import (
    COLUMN,
    FOOTNOTE,
    PAGE,
    SCRIPT,
    Cell,
    Column,
    Digits,
    Figure,
    Interval,
    Part,
    Table,
    Text,
    check,
)

# A value that does not apply: an en dash in LaTeX.
DASH = "--"

# The label of a table in LaTeX: the prefix and the name of the table.
LABEL_PREFIX = "tab:ares-"

# The most lines of the body a float holds, by the width of the table. A
# page of IEEE is 9.25 in high, and a row the height of a footnote is 9.5
# pt: seventy lines fit, and the caption, the notes and the margins take
# what these leave. The notes of a table of one column are set in a narrow
# measure, and take more lines.
LINES_PER_FLOAT = {PAGE: 44, COLUMN: 34}

# The most rows a block needs under its title and its head to begin in a
# float: a block that does not fit there whole begins in the next float
# unless this many of its rows, or half of them when it has fewer, fit.
LEAST_ROWS = 8

# The font of the body of a table by its size, and the space between two
# columns, which a table of many columns holds narrower.
SIZE = {FOOTNOTE: ("\\footnotesize", "4pt"), SCRIPT: ("\\scriptsize", "3pt")}

# How a column that wraps is measured: the block as it stands in a box, the
# cells of the column in another, and the words of its text in a third. What
# is computed of it is kept in registers of the kernel, for the length of a
# block: the width the column takes, the block the slack of the line is
# counted from, the slack, the space between two columns, and what the space
# takes of the slack.
BLOCK, COLUMN_BOX, WORDS = 0, 1, 2
WIDTH, START, SEPARATION, TAKEN, SLACK = (
    "\\dimen0",
    "\\dimen2",
    "\\dimen3",
    "\\dimen4",
    "\\dimen5",
)

# The most the space between two columns of a block grows, where a column of
# the block wraps: it grows from what the block sets, so that no two figures
# of adjacent columns stand one separation apart on each side.
MOST_SEPARATION = "8pt"

# How three names of the paper are set where a text holds them as words: the
# committee and its quorum, and the two digests of the plan. A table of
# markdown keeps the names as they are written.
TERMS = (
    (re.compile(r"(?<![A-Za-z0-9])N/Q(?![A-Za-z0-9])"), r"$n$/$Q_e$"),
    (re.compile(r"(?<![A-Za-z\\])([cd])\*(?![A-Za-z0-9])"), r"$\1^{*}$"),
)

# A column that wraps is set ragged, as a line of it is never stretched in
# the width left to it; and as wide as the register says.
RAGGED = "\\raggedright "
WRAPPED = "p{\\dimen0}"

# The rows of a block that has a column that wraps: set once under a name,
# measured, and set again. The name lives in the float of the table.
ROWS = "\\aresrows"

# The first line of a file of LaTeX: where it is from.
WRITTEN_BY = "% Written by scripts/eval/render-tables.py: change the script, not this file."

# What a character of a text is in LaTeX: the characters LaTeX reads
# otherwise, and the signs of the paper that are not ASCII.
SPECIAL = {
    "&": r"\&",
    "%": r"\%",
    "$": r"\$",
    "#": r"\#",
    "_": r"\_",
    "{": r"\{",
    "}": r"\}",
    "~": r"\textasciitilde{}",
    "^": r"\textasciicircum{}",
    "\\": r"\textbackslash{}",
    "×": r"$\times$",
    "−": "$-$",
    "–": "--",
    "—": "---",
    "†": r"\dag ",
    "‡": r"\ddag ",
    "µ": r"\textmu ",
    "±": r"$\pm$",
    "≤": r"$\leq$",
    "≥": r"$\geq$",
    "…": r"\ldots{}",
}


# A comma between two digits separates the thousands of a number in a text,
# as the shape of a scope or the sizes of a half.
THOUSANDS = re.compile(r"(?<=\d),(?=\d)")


def escape(text: str) -> str:
    """A text as LaTeX sets it: a character in no table of specials is its own, and one of another encoding is written with the command of LaTeX. The thousands of a number in the text are separated as a figure separates them, and the names of the paper are set as the paper sets them."""
    written = "".join(SPECIAL.get(character, character) for character in text)
    for name, written_as in TERMS:
        written = name.sub(written_as, written)
    return THOUSANDS.sub("{,}", written)


def mark(marks: str) -> str:
    """The marks of a cell, of a head or of a note, raised as LaTeX raises them."""
    return "".join(
        f"\\textsuperscript{{{escape(character).strip()}}}" for character in marks
    )


def number(digits: Digits) -> str:
    """A number as LaTeX sets it: its thousands separated by ``{,}``, its minus in mathematics, and a mantissa times a power of ten where it is written as one."""
    if digits.power is not None:
        mantissa = digits.whole + (f".{digits.fraction}" if digits.fraction else "")
        return f"${digits.sign}{mantissa}{{\\times}}10^{{{digits.power}}}$"
    # A plain comma after a digit ends a number with two spaces after it in
    # mathematics; in text it is a comma, and the braces make it one.
    whole = f"{int(digits.whole):,}".replace(",", "{,}")
    fraction = f".{digits.fraction}" if digits.fraction else ""
    return f"{'$-$' if digits.sign else ''}{whole}{fraction}"


def cell(value: Cell) -> str:
    """A cell of a table as LaTeX sets it."""
    if isinstance(value, Text):
        return escape(value.value) + mark(value.mark)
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
    return escape(title) + mark(column.mark)


def alignment(column: Column, value: Cell) -> str:
    """How a column is set: as its column says when it says it, and else to the left for text and to the right for figures."""
    return column.align or ("l" if isinstance(value, Text) else "r")


def specification(part: Part, wrapped: int | None = None) -> str:
    """The preamble of the tabular of a block: no padding at its two ends, so that its rules are as wide as the table. The column that wraps is set to the left where the block is measured, and as wide as the register says where it is set."""
    first = part.rows[0]
    return "@{}" + "".join(
        WRAPPED if index == wrapped else alignment(column, value)
        for index, (column, value) in enumerate(zip(part.columns, first))
    ) + "@{}"


class Block(NamedTuple):
    """A block of a table, or the part of one that a float holds: its title, the lines of its tabular with the head of its columns first, the preamble of its tabular, and, when a column of the block wraps, what keeps the table within the page: the preamble with the column measured, the cells of the column, and the words of its text."""

    title: str
    lines: list[str]
    specification: str
    wrapping: tuple[str, list[str], list[str]] | None = None

    def height(self) -> int:
        """The lines the block takes in a float: its lines, and one more for its title when it has one."""
        return len(self.lines) + (1 if self.title else 0)


def floats(table: Table) -> list[list[Block]]:
    """The blocks of the table as each float holds them.

    The rows of a block follow one another until the float is full. A block
    begins in a float under its title and its head when the whole of it fits
    there, or a good part of it: eight rows at least, or half of them when
    it has fewer. Else it begins in the next float, with its title and its
    head again.
    """
    limit = LINES_PER_FLOAT[table.span]
    result: list[list[Block]] = [[]]
    for part in table.parts:
        wrapped = next(
            (index for index, column in enumerate(part.columns) if column.wrap),
            None,
        )

        def line(cells: list[str]) -> str:
            if wrapped is not None:
                cells[wrapped] = RAGGED + cells[wrapped]
            return " & ".join(cells) + " \\\\"

        head_line = line([head(column) for column in part.columns])
        rows = [line([cell(value) for value in row]) for row in part.rows]
        wrapping = None
        if wrapped is not None:
            # The column alone, and each of its words: what it takes where
            # nothing narrows it, and the least it can take.
            texts = [head(part.columns[wrapped])] + [
                cell(row[wrapped]) for row in part.rows
            ]
            wrapping = (
                specification(part, wrapped),
                texts,
                [word for text in texts for word in text.split(" ") if word],
            )
        # A block costs its title, its head and its rows.
        lead = 2 if part.title else 1
        least = min(LEAST_ROWS, (len(rows) + 1) // 2)
        while True:
            held = result[-1]
            used = sum(block.height() for block in held)
            if held and used + lead + least > limit:
                result.append([])
                continue
            break
        # The space the title and the head leave under them in this float.
        taken = min(len(rows), limit - used - lead)
        held.append(
            Block(
                part.title,
                [head_line, *rows[:taken]],
                specification(part),
                wrapping,
            )
        )
        rows = rows[taken:]
        while rows:
            taken = min(len(rows), limit - lead)
            result.append(
                [
                    Block(
                        part.title,
                        [head_line, *rows[:taken]],
                        specification(part),
                        wrapping,
                    )
                ]
            )
            rows = rows[taken:]
    return result


def boxed(preamble: str, body: str, register: int) -> str:
    """A tabular set in a box, to measure it: it puts nothing on the page."""
    return f"\\sbox{register}{{\\begin{{tabular}}{{{preamble}}}{body}\\end{{tabular}}}}"


def setting(block: Block) -> list[str]:
    """The lines that set a block in its float: a tabular under the rules of booktabs. Where a column of the block wraps, the rows are set once under a name and the block is measured in boxes; the space between the columns grows first with the slack of the line, and the column takes what is left."""
    body = [
        "\\toprule",
        block.lines[0],
        "\\midrule",
        *block.lines[1:],
        "\\bottomrule",
    ]
    if block.wrapping is None:
        return [f"\\begin{{tabular}}{{{block.specification}}}", *body, "\\end{tabular}"]
    measured, texts, words = block.wrapping
    # The space between the columns of a block: one on each side of each of
    # its columns, less the two the block takes off its ends.
    columns = sum(character in "lcr" for character in block.specification)
    spaces = 2 * (columns - 1)
    return [
        f"\\def{ROWS}{{" + "\n".join(body[1:-1]) + "\n}",
        boxed(block.specification, f"\\toprule{ROWS}\\bottomrule", BLOCK),
        boxed("@{}l@{}", "\\\\".join(texts), COLUMN_BOX),
        boxed("@{}l@{}", "\\\\".join(words), WORDS),
        # The column as it is unwrapped, and the block as it stands: the
        # slack of the line is counted from the block unwrapped where it
        # stands in the line.
        f"{WIDTH}=\\wd{COLUMN_BOX}",
        f"{START}=\\wd{BLOCK}",
        "\\ifdim\\wd0>\\linewidth",
        # The block is wider than the line: the slack is counted from the
        # block with the column at its longest word, and the column starts
        # from there.
        f"\\advance{START} by -\\wd{COLUMN_BOX}\\advance{START} by \\wd{WORDS}",
        f"\\ifdim{START}>\\linewidth",
        # And wider than the line even so: the column takes what the line
        # leaves, and no less than its longest word; the space stays.
        f"\\advance{WIDTH} by \\linewidth\\advance{WIDTH} by -\\wd{BLOCK}",
        f"\\ifdim{WIDTH}<\\wd{WORDS}{WIDTH}=\\wd{WORDS}\\fi",
        f"{START}=\\linewidth",
        f"\\else{WIDTH}=\\wd{WORDS}\\fi",
        "\\fi",
        f"{SLACK}=\\linewidth\\advance{SLACK} by -{START}",
        *(
            [
                # The space between the columns takes the slack first, a
                # share for each of its sides, up to the most.
                f"{SEPARATION}={SLACK}\\divide{SEPARATION} by {spaces}"
                f"\\advance{SEPARATION} by \\tabcolsep",
                f"\\ifdim{SEPARATION}>{MOST_SEPARATION}{SEPARATION}={MOST_SEPARATION}\\fi",
                f"{TAKEN}={SEPARATION}\\advance{TAKEN} by -\\tabcolsep"
                f"\\multiply{TAKEN} by {spaces}",
            ]
            if spaces
            # A block of one column has no space between columns to grow.
            else [f"{SEPARATION}=\\tabcolsep", f"{TAKEN}=0pt"]
        ),
        # What is left is the column's, up to its width unwrapped.
        f"\\advance{SLACK} by -{TAKEN}",
        f"\\ifdim{SLACK}<0pt{SLACK}=0pt\\fi",
        f"\\advance{WIDTH} by {SLACK}",
        f"\\ifdim{WIDTH}>\\wd{COLUMN_BOX}{WIDTH}=\\wd{COLUMN_BOX}\\fi",
        "{\\setlength{\\tabcolsep}{" + SEPARATION + "}",
        f"\\begin{{tabular}}{{{measured}}}",
        "\\toprule",
        ROWS,
        "\\bottomrule",
        "\\end{tabular}}",
    ]


def notes(table: Table) -> str:
    """The notes under a table, in a block as wide as the float: one paragraph per note, a note of a mark under the mark it explains."""
    paragraphs = [
        (f"{mark(note.mark)} " if note.mark else "") + escape(note.text)
        for note in table.notes
    ]
    return "\\par\\smallskip\n\\parbox{\\linewidth}{" + "\\par ".join(paragraphs) + "}"


def latex(table: Table) -> str:
    """The table as LaTeX: a float with its caption above and its label, over the whole width of the text or in one column of the page as the table says; more than one float when the table is longer than a float holds, where the floats after the first say that they continue the table. A block of the table is a tabular of its own under the title of the block."""
    check(table)
    font, separation = SIZE[table.size]
    wide = table.span == PAGE
    environment = "table*" if wide else "table"
    placement = "[tp]" if wide else "[tbp]"
    label = f"{LABEL_PREFIX}{table.name}"
    written: list[str] = []
    for index, blocks in enumerate(floats(table)):
        lines = [f"\\begin{{{environment}}}{placement}", "\\centering"]
        if index == 0:
            lines += [f"\\caption{{{escape(table.caption)}}}", f"\\label{{{label}}}"]
        else:
            lines.append(f"\\textsc{{Table~\\ref{{{label}}} (continued)}} \\\\")
        lines.append(font)
        for position, block in enumerate(blocks):
            if position:
                # A block stands apart from the one before it, under a wide
                # space; its title then stands close to its own tabular.
                lines.append("\\par\\bigskip" if block.title else "\\par\\medskip")
            if block.title:
                # The title of a block is a line above its tabular, and wraps
                # as a line does: it never makes the table wider.
                lines.append(f"{{\\itshape {escape(block.title)}}}\\par\\smallskip")
            lines.append(f"\\setlength{{\\tabcolsep}}{{{separation}}}")
            lines += setting(block)
        if table.notes:
            lines.append(notes(table))
        lines.append(f"\\end{{{environment}}}")
        written.append("\n".join(lines))
    # The first line says where the file is from: a table is written again
    # by the entry point, and never edited by hand.
    return WRITTEN_BY + "\n" + "\n\n".join(written) + "\n"
