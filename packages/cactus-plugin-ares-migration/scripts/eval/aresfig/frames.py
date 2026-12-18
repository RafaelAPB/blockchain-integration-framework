"""The frames of the evaluation: one function per frame, and the registry.

A frame is drawn from the tables a directory of reports holds, in two
passes. The first draws the panels without their legends and reads the
canvas. The legend of a panel on its own is set inside its axes, at the
first of its corners where nothing is drawn under it. A panel whose legend
would mislead beside the legend of the frame keeps its own inside it: where
no corner is free, the axis of its values is given headroom until one is.
The legend of any other panel that found no free corner goes to the legend
of the frame, above the panels; so does the legend of a panel that leaves
its to the frame, whatever corner of it is free. A legend that several
panels share is always the frame's. The legend of the frame is one box: a
column for the handles that read together, from the top down, a title over
each group where the frame names one, and as few rows as let its columns
stand in the width of the frame. The second pass draws the frame as it is
saved. The frame grows by the height of the legend of the frame, its row of
titles included, so that a panel keeps the size every frame gives it, and
the corners the first pass found free are free in the frame that is saved.

The panels of a frame stand in a grid; a panel of many rows, as a table,
spans the rows of its column. Nothing a frame draws stands nearer the edge of
its image than ``style.EDGE_INCHES`` on any of its four sides: the frame
grows by that room above and under its panels, and its panels give up a
little of their width to it.

A panel with no data is skipped: its place in the frame stays, with its
letter and the reason, and the index names it. A panel whose data hold few
points is drawn with them, and the index says what is partial.

Every figure draws the committed measured runs of the blocks that ran
without a fault (``io.measured``), and pools nothing of one asset with
another: a frame draws the asset with the most blocks, and the index names
the others. Blocks of one number of entries in different shapes of the state
are pooled at that number: what an entry costs is read per entry. The
committee of the panels against the number of entries is the one whose blocks
span the most numbers of entries (``io.sweep_committee``).
"""

from __future__ import annotations

import math
import textwrap
from collections.abc import Callable, Iterable, Mapping, Sequence
from typing import NamedTuple

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
from matplotlib.artist import Artist  # noqa: E402
from matplotlib.legend import Legend  # noqa: E402
from matplotlib.lines import Line2D  # noqa: E402
from matplotlib.patches import Patch  # noqa: E402
from matplotlib.text import FontProperties, Text  # noqa: E402
from matplotlib.ticker import (  # noqa: E402
    FixedLocator,
    FuncFormatter,
    LogLocator,
    MaxNLocator,
    MultipleLocator,
    NullFormatter,
    NullLocator,
)
from matplotlib.transforms import (  # noqa: E402
    Bbox,
    ScaledTranslation,
    blended_transform_factory,
)

from . import io, style  # noqa: E402

# ---- Numbers as the paper writes them --------------------------------------------

# The most decimals a tick label holds: enough for any step an axis takes.
TICK_DECIMALS = 10

# A power of ten up to this one is written as a plain number (10,000), and
# from the next on (100,000) as a power, which is shorter on an axis.
PLAIN_POWER = 4


def tick_text(value: float, _position: int | None = None) -> str:
    """A tick label as the paper writes a number: a whole number with its thousands, and no more decimals than the tick holds."""
    if not math.isfinite(value) or abs(value) < 1e-12:
        return "0"
    return f"{value:,.{TICK_DECIMALS}f}".rstrip("0").rstrip(".")


def log_text(value: float, _position: int | None = None) -> str:
    """The label of a tick of a logarithmic axis: a power of ten as a plain number with its thousands up to ten thousand, and beyond it as a power; a tick between two powers (two, five) as its multiple."""
    exponent = math.floor(math.log10(value))
    mantissa = round(value / 10**exponent)
    if -PLAIN_POWER <= exponent <= PLAIN_POWER:
        return tick_text(value)
    multiple = "" if mantissa == 1 else f"{mantissa}\\times "
    return f"${multiple}10^{{{exponent}}}$"


def _rank(order: Sequence[str], value: object) -> tuple[int, str]:
    """The place of a value in an order, and its name after the order's when it is not in it."""
    return (order.index(str(value)), "") if str(value) in order else (len(order), str(value))


def _place(bands: Sequence[style.Band], key: str) -> int:
    """The place of a band among bands, by its key."""
    return [band.key for band in bands].index(key)


def _ordered(order: Sequence[str], values: Iterable[object]) -> list[str]:
    """The values in the order, and the ones the order does not know after them, by name."""
    return [str(value) for value in sorted(set(values), key=lambda value: _rank(order, value))]


def _join(values: Iterable[float]) -> str:
    """Numbers in a sentence of the index, with their thousands."""
    return ", ".join(tick_text(value) for value in values)


def _left_out(without: Sequence[float]) -> str:
    """What the index says of the points a logarithmic axis could not hold."""
    return "a median that is not positive at " + _join(without) + " entries is not on the axis"


def _staged_gas(
    gas: Mapping[tuple[str, str], io.Stat], ledger: str, level: str
) -> tuple[object, object, object]:
    """The gas of a staging transaction of a ledger pair and level, as three fields of a table of data: its median and its interval, and empty where the target ledger meters none."""
    if ledger not in style.EVM_TARGET_LEDGERS or (ledger, level) not in gas:
        return (None, None, None)
    stat = gas[(ledger, level)]
    return (stat.median, stat.low, stat.high)


def _sweeps_left_out(others: Sequence[Sweep]) -> str:
    """What the index says of the sweeps that lost their ledger to a sweep with more runs."""
    return "one sweep by ledger; left out: " + "; ".join(
        _sweep_name(sweep) for sweep in others
    )



def _by_level(
    items: Iterable[tuple[tuple[str, float], object]]
) -> list[tuple[tuple[str, float], object]]:
    """The items keyed by (level, number of entries), the levels in their order and the numbers from the smallest."""
    return sorted(items, key=lambda item: (_rank(style.LEVEL_ORDER, item[0][0]), item[0][1]))


# ---- The records of a panel ------------------------------------------------------


class Prepared(NamedTuple):
    """A panel with data, ready to be drawn twice: what it shows, the numbers it drew, and the function that draws it in fresh axes."""

    letter: str
    slug: str
    shows: str
    cells: int
    runs: int
    header: tuple[str, ...]
    rows: list[tuple]
    # The corners where the legend of the panel may sit, the first where it should.
    corners: tuple[str, ...]
    # What is partial in the panel, said in the index; None in a whole one.
    partial: str | None
    # Draws the panel in fresh axes, and returns the handles of its legend.
    # A panel that keeps its legend inside is drawn a second time with the
    # headroom it was given, as a second argument.
    draw: Callable[..., list[Artist]]
    # The height of a row the panel asks for, in inches, where it holds a
    # line per row; 0 for the height every frame gives a row.
    height: float = 0.0
    # True where the legend of the panel is read in no other, and stands
    # inside the panel: where no corner is free, the axis of the values is
    # given headroom until one is.
    inside: bool = False
    # True where the legend of the panel stands in the legend of the frame,
    # whatever corner of the panel is free.
    frame: bool = False


class Skipped(NamedTuple):
    """A panel with no data to draw: its place in the frame, and why."""

    letter: str
    slug: str
    shows: str
    reason: str


class Frame(NamedTuple):
    """A frame as it is saved: its figure, its panels in the order of their letters, and what the index says beside them."""

    name: str
    figure: plt.Figure
    panels: tuple[Prepared | Skipped, ...]
    notes: tuple[str, ...]


class Stack(NamedTuple):
    """The phases of a group of runs as a stack: the median of each band over the runs, the last being what the medians of the others leave of the median of the run end to end, so that the stack is as high as that median; and that median with its interval."""

    heights: tuple[float, ...]
    total: io.Stat
    cells: int
    runs: int


class Sweep(NamedTuple):
    """The blocks that differ by the size of their committee alone: of one ledger, asset, level and shape of the scope, with the rows of each size."""

    ledger: str
    asset: str
    level: str
    keys: float
    contracts: float
    holders: float
    by_size: dict[int, np.ndarray]


# ---- The assembly of a frame -----------------------------------------------------

# The legend, in a box with rounded corners and a light edge, inside a
# panel or above the frame. The handles are a little longer and taller than
# the default: the shape of a phase has to show more than one stroke of its
# hatch in its swatch.
LEGEND = {
    "fancybox": True,
    "edgecolor": style.LEGEND_EDGE,
    "facecolor": "white",
    "framealpha": 1.0,
    "borderpad": 0.4,
    "labelspacing": 0.3,
    "handlelength": 2.0,
    "handleheight": 0.9,
    "handletextpad": 0.5,
    "columnspacing": 1.2,
    "borderaxespad": 0.4,
    "fontsize": 6.5,
}

# The corners a panel offers its legend, in the order of preference: the
# upper left first, where the curves of a frame that grow leave room.
CORNERS = ("upper left", "lower right", "upper right", "lower left")

# The height of a frame is at most this, in inches, whatever its rows.
TALLEST_FRAME_INCHES = 7.5

# By each of these, one after the other, the top of the axis of the values of
# a panel is lifted until the legend of the panel finds a free corner: a
# quarter of a decade at a time.
HEADROOM = tuple(10 ** (step / 4.0) for step in range(1, 9))

# The title over a group of the legend of a frame: the size of the legend one
# step smaller.
TITLE_SIZE = 6.0


def _room(figure: plt.Figure) -> tuple[float, float, float, float]:
    """Where the layout of a frame lays its panels out, as (left, bottom, width, height) in fractions of the figure: the figure less the room ``_margins`` kept on it for its four sides."""
    side, foot = figure.inset
    width, height = figure.get_size_inches()
    return side / width, foot / height, 1.0 - 2 * side / width, 1.0 - 2 * foot / height


def _margins(figure: plt.Figure) -> None:
    """Holds the margins of a frame where its size changes: the layout lays out in the room ``_room`` names, the figure less ``style.EDGE_INCHES`` on each of its four sides over and above the pad the layout holds around a panel, so that nothing a frame draws stands nearer the edge of the image than that. The room is kept on the figure itself, as (side, foot) in inches: a frame being saved draws with its layout engine taken away."""
    pads = figure.get_layout_engine().get()
    figure.inset = (
        max(0.0, style.EDGE_INCHES - pads["w_pad"]),
        max(0.0, style.EDGE_INCHES - pads["h_pad"]),
    )
    figure.get_layout_engine().set(rect=_room(figure))


def _figure(
    grid: Sequence[Sequence[int]], width_ratios: Sequence[float] | None, height: float
) -> tuple[plt.Figure, list[plt.Axes]]:
    """An empty frame of the width of the paper: in each cell of ``grid`` the panel of that place among the panels, a panel that fills a column from row to row spanning them. The constrained layout spaces the panels so that no label meets another, inside the room a frame keeps free on its four sides. Returns the figure and the axes of each panel, in the order of the panels."""
    figure = plt.figure(figsize=(style.FRAME_WIDTH_INCHES, height), layout="constrained")
    _margins(figure)
    rows, columns = len(grid), len(grid[0])
    spec = figure.add_gridspec(rows, columns, width_ratios=width_ratios)
    spans: dict[int, list[int]] = {}
    for row, line in enumerate(grid):
        if len(line) != columns:
            raise ValueError(f"row {row} of the grid holds {len(line)} cells, not {columns}")
        for column, at in enumerate(line):
            if at in spans:
                if spans[at][1] != row or spans[at][2] != column:
                    raise ValueError(f"panel {at} fills cells apart from one another")
                # The panel goes on over the rows of its column.
                spans[at][1] = row + 1
            else:
                spans[at] = [row, row + 1, column]
    axes = []
    for at in sorted(spans):
        top, bottom, column = spans[at]
        axes.append(figure.add_subplot(spec[top:bottom, column]))
    return figure, axes


def _letter(axes: plt.Axes, letter: str) -> None:
    """The letter of a panel in bold at its top left, just above the axes: inside them it could meet a legend."""
    axes.set_title(f"({letter})", loc="left", fontweight="bold", pad=3.0)


def _skip(axes: plt.Axes, panel: Skipped) -> None:
    """The place of a panel that was skipped: its letter, and the reason in grey where its axes would be."""
    _letter(axes, panel.letter)
    axes.axis("off")
    axes.text(
        0.02,
        0.96,
        textwrap.fill(panel.reason, 44),
        transform=axes.transAxes,
        ha="left",
        va="top",
        fontsize=6.5,
        color="#777777",
        linespacing=1.35,
    )


def _canvas(figure: plt.Figure) -> np.ndarray:
    """The canvas of the figure as it is drawn, with no grid on it: a grid is a texture, and no legend hides it."""
    hidden = []
    for axes in figure.axes:
        for line in (*axes.get_xgridlines(), *axes.get_ygridlines()):
            if line.get_visible():
                line.set_visible(False)
                hidden.append(line)
    figure.canvas.draw()
    canvas = np.asarray(figure.canvas.buffer_rgba()).copy()
    for line in hidden:
        line.set_visible(True)
    return canvas


def _clear(canvas: np.ndarray, box: Bbox) -> bool:
    """Whether nothing is drawn under a box of the canvas, read off its buffer; a pixel of margin around the box is held too.

    The buffer of the canvas holds its rows from the top down, and a box is
    given from the bottom up: the rows are read backwards.
    """
    height, width = canvas.shape[:2]
    x0, x1 = max(0, math.floor(box.x0) - 1), min(width, math.ceil(box.x1) + 1)
    y0, y1 = max(0, math.floor(box.y0) - 1), min(height, math.ceil(box.y1) + 1)
    if x1 <= x0 or y1 <= y0:
        return False
    # A pale pixel is a ground (the texture of a shaded zone); a darker one
    # is a mark.
    return not np.any(canvas[height - y1 : height - y0, x0:x1, :3] < 250)


def _panels_height(figure: plt.Figure, axes: Sequence[plt.Axes]) -> float:
    """The height of the given panels, in inches."""
    return sum(one.get_position().height for one in axes) * figure.get_figheight()


def _pixels(renderer: object, points: float) -> float:
    return renderer.points_to_pixels(points)


def _handle_width(handle: Artist, renderer: object) -> float:
    """The width a handle takes in a legend, in pixels: its line, the space after it, and its label in the type of the legend."""
    size = LEGEND["fontsize"]
    width, _, _ = renderer.get_text_width_height_descent(
        str(handle.get_label()), FontProperties(size=size), ismath=False
    )
    return _pixels(renderer, (LEGEND["handlelength"] + LEGEND["handletextpad"]) * size) + width


def _blank() -> Artist:
    """A handle that draws nothing and says nothing: it completes a column of the legend of the frame under a group shorter than the others."""
    return Line2D([], [], linestyle="none", marker="", color="none", label=" ")


def _column_width(column: Sequence[Artist], renderer: object) -> float:
    """The width of a column of the legend of the frame, in pixels: its widest handle."""
    return max(_handle_width(handle, renderer) for handle in column)


def _cut_columns(groups: Sequence[Sequence[Artist]], rows: int) -> list[list[Artist]]:
    """The handles cut into columns of at most ``rows``, no group sharing a column with another."""
    return [group[at : at + rows] for group in groups for at in range(0, len(group), rows)]


def _packed_columns(groups: Sequence[Sequence[Artist]], rows: int) -> list[list[Artist]]:
    """The handles cut into columns of at most ``rows``: what a group leaves under the rows is followed in its column by what the next groups leave, as far as the rows hold."""
    columns: list[list[Artist]] = []
    tail: list[Artist] = []
    for group in groups:
        whole = len(group) // rows * rows
        columns += [group[at : at + rows] for at in range(0, whole, rows)]
        rest = list(group[whole:])
        if len(tail) + len(rest) > rows:
            columns.append(tail)
            tail = []
        tail += rest
    if tail:
        columns.append(tail)
    return columns


Group = tuple[str | None, Sequence[Artist]]


def _frame_legend(
    figure: plt.Figure, groups: Sequence[Group]
) -> tuple[Legend, int, dict[int, str]]:
    """The legend of the frame, above the panels: one box, and a column for the handles that read together, from the top down (the phases of a stack in their order, the levels, the ledgers), a title over each group that has one.

    A group longer than the rows is cut into columns of its own. The legend
    takes as few rows as let its columns stand in the width of the frame;
    where one column per group is too wide at any number of rows, the short
    columns are packed; where even that is too wide, the handles are poured
    into the columns with no break between the groups. Returns the legend,
    its rows and, by the column that opens a group, its title.
    """
    size = LEGEND["fontsize"]
    renderer = figure.canvas.get_renderer()
    room = figure.bbox.width - 2 * _pixels(renderer, LEGEND["borderpad"] + 0.6) * size
    spacing = _pixels(renderer, LEGEND["columnspacing"] * size)
    lines = [list(handles) for _, handles in groups]
    widest = max(len(line) for line in lines)
    for cut in (_cut_columns, _packed_columns):
        for rows in range(1, widest + 1):
            columns = cut(lines, rows)
            if _legend_width(columns, spacing, renderer) <= room:
                break
        else:
            continue
        break
    else:
        handles = [handle for line in lines for handle in line]
        rows = widest
        columns = [handles[at : at + rows] for at in range(0, len(handles), rows)]
    # A legend fills its columns from the top: a column of the layout is a
    # run of consecutive handles, and one shorter than the rows is completed
    # with blanks, under its handles. A title stands over the column that
    # opens the group it names.
    opens = {id(line[0]): title for title, line in groups if title and line}
    ordered: list[Artist] = []
    titles: dict[int, str] = {}
    for column_at, column in enumerate(columns):
        for at in range(rows):
            handle = column[at] if at < len(column) else _blank()
            ordered.append(handle)
            if id(handle) in opens:
                titles[column_at] = opens[id(handle)]
    legend = figure.legend(
        ordered,
        [handle.get_label() for handle in ordered],
        loc="outside upper center",
        ncol=len(columns),
        **LEGEND,
    )
    # A legend of a figure anchors itself to the figure as a whole. This one
    # anchors itself to the room the layout lays out in, its top line
    # lowered until the frame of the legend stands as far from the edge of
    # the image as the panels: the layout holds the height of the legend
    # from that line. Where the frame stands under the line is measured
    # once, after a draw.
    under: list[float] = [0.0]
    legend.get_bbox_to_anchor = lambda: _anchor(figure, under)
    figure.canvas.draw()
    renderer = figure.canvas.get_renderer()
    stood = figure.bbox.height - legend.get_window_extent(renderer).y1
    wanted = _pixels(renderer, 72.0 * (style.EDGE_INCHES + 0.005))
    under[0] = max(0.0, wanted - stood) / figure.dpi
    if titles:
        # The legend holds the row of the titles by a title of its own, set
        # at the left of its box: it names the group of its first column
        # where that column opens one, and holds the row for the others.
        legend.set_title(titles.get(0, " "), prop=dict(size=TITLE_SIZE))
        legend.set_alignment("left")
    return legend, rows, titles


def _anchor(figure: plt.Figure, under: Sequence[float]) -> Bbox:
    """The anchor of the legend of the frame: the room the layout lays out in, its top line lowered by ``under[0]`` inches."""
    left, bottom, width, height = _room(figure)
    return Bbox.from_bounds(
        left, bottom, width, height - under[0] / figure.get_figheight()
    ).transformed(figure.transFigure)


def _titles(figure: plt.Figure, legend: Legend, rows: int, titles: Mapping[int, str]) -> None:
    """The titles over the groups of the legend of the frame, in the first row of its box: the title of the legend names the group of its first column; each other stands at the left edge of the column that opens its group, on the same line, and is drawn over the box."""
    own = legend.get_title()
    renderer = figure.canvas.get_renderer()
    size = FontProperties(size=TITLE_SIZE)
    # The box of a text stands from under its descent: the line of its
    # letters is at that height over the bottom of the box.
    low = own.get_window_extent(renderer).y0
    descent = max(
        renderer.get_text_width_height_descent(text, size, ismath=False)[2]
        for text in (own.get_text() or " ", "lp")
    )
    for column_at, title in titles.items():
        if column_at == 0:
            continue
        # A column of the legend holds a run of consecutive handles.
        x = legend.legend_handles[column_at * rows].get_window_extent(renderer).x0
        figure.text(
            x / figure.bbox.width,
            (low + descent) / figure.bbox.height,
            title,
            fontsize=TITLE_SIZE,
            ha="left",
            va="baseline",
            zorder=legend.get_zorder() + 1.0,
        )


def _legend_width(
    columns: Sequence[Sequence[Artist]], spacing: float, renderer: object
) -> float:
    """The width of the legend of the frame as laid out, in pixels, beyond the edge of its box."""
    return sum(_column_width(column, renderer) for column in columns) + spacing * (
        len(columns) - 1
    )


def _free_corner(
    axes: plt.Axes,
    handles: Sequence[Artist],
    corners: Sequence[str],
    canvas: np.ndarray,
    renderer: object,
) -> str | None:
    """The first of the corners where the legend of a panel stands whole inside the axes and over nothing drawn; None where there is none. The legends it tries are removed, the one that stands excepted."""
    frame = axes.get_window_extent(renderer)
    for corner in corners:
        legend = axes.legend(handles=handles, loc=corner, **LEGEND)
        box = legend.get_window_extent(renderer)
        within = (
            frame.containsx(box.x0)
            and frame.containsx(box.x1)
            and frame.containsy(box.y0)
            and frame.containsy(box.y1)
        )
        if within and _clear(canvas, box):
            return corner
        legend.remove()
    return None


def _redraw(
    figure: plt.Figure, axes: plt.Axes, panel: Prepared, headroom: float
) -> list[Artist]:
    """Draws a panel again in its axes, with headroom over its values, and returns the handles of its legend. The axes that shared the abscissa of the panel are gone first, as the panel draws them again."""
    for twin in list(axes.get_shared_x_axes().get_siblings(axes)):
        if twin is not axes:
            figure.delaxes(twin)
    axes.clear()
    return panel.draw(axes, headroom)


def _assemble(
    name: str,
    panels: Sequence[Prepared | Skipped],
    notes: Sequence[str],
    *,
    grid: Sequence[Sequence[int]],
    width_ratios: Sequence[float] | None = None,
    height: float | None = None,
    legend_groups: Sequence[Group] = (),
) -> Frame:
    """Draws the panels into a frame, in the two passes of the module, and returns the frame.

    ``grid`` names the panel of each of its cells by its place among the
    panels: a panel named from row to row of a column spans their rows.
    ``legend_groups`` are the groups of the legend of the frame that several
    panels share, each with its title where the frame names one: a group for
    the handles that read together. The handles of the panels whose legend
    found no free corner, and of those whose legend is the frame's, follow
    them, untitled, a panel per group. A panel whose numbers refuse to be
    drawn is skipped, with the reason in the index.
    """
    panels = list(panels)
    held = sorted({at for line in grid for at in line})
    if held != list(range(len(panels))):
        raise ValueError(
            f"the grid names the panels {held}, not the {len(panels)} of the frame"
        )
    rows = len(grid)
    # The panels of the first column of the grid: their height is the height
    # the frame gives back.
    column = list(dict.fromkeys(line[0] for line in grid))
    wanted = max(
        (panel.height for panel in panels if isinstance(panel, Prepared)),
        default=0.0,
    )
    height = (
        min(TALLEST_FRAME_INCHES, max(rows * style.PANEL_HEIGHT_INCHES, wanted))
        if height is None
        else height
    ) + 2 * style.EDGE_INCHES

    # The first pass: the panels alone, the canvas as they leave it, and
    # where the legend of each has a free corner.
    figure, placed = _figure(grid, width_ratios, height)
    asks: list[tuple[int, plt.Axes, list[Artist]]] = []
    for at, (panel, axes) in enumerate(zip(panels, placed)):
        if isinstance(panel, Skipped):
            _skip(axes, panel)
            continue
        try:
            handles = panel.draw(axes)
        except (ValueError, TypeError, KeyError, IndexError, ZeroDivisionError) as error:
            # The numbers of the tables refused the panel: it is skipped
            # with the reason, and the frame goes on.
            panels[at] = panel = Skipped(
                panel.letter,
                panel.slug,
                panel.shows,
                f"not drawn, its tables gave {type(error).__name__}: {error}",
            )
            _skip(axes, panel)
            continue
        if handles:
            asks.append((at, axes, handles))
    canvas = _canvas(figure)
    nominal = _panels_height(figure, [placed[at] for at in column])
    renderer = figure.canvas.get_renderer()
    inside: dict[int, str] = {}
    lifted: dict[int, float] = {}
    carried: list[list[Artist]] = []
    for at, axes, handles in asks:
        if panels[at].frame:
            carried.append(handles)
            continue
        placed_corner = None
        # A panel that keeps its legend inside is drawn again, with headroom
        # over its values, until a corner of it is free.
        lifts = (1.0, *HEADROOM) if panels[at].inside else (1.0,)
        for headroom in lifts:
            if headroom != 1.0:
                handles = _redraw(figure, axes, panels[at], headroom)
                canvas = _canvas(figure)
            placed_corner = _free_corner(
                axes, handles, panels[at].corners, canvas, renderer
            )
            if placed_corner is not None:
                break
        if placed_corner is None:
            carried.append(handles)
        else:
            inside[at] = placed_corner
            if headroom != 1.0:
                lifted[at] = headroom
    plt.close(figure)

    # The second pass: the frame as it is saved.
    figure, placed = _figure(grid, width_ratios, height)
    for at, (panel, axes) in enumerate(zip(panels, placed)):
        if isinstance(panel, Skipped):
            _skip(axes, panel)
            continue
        if at in lifted:
            handles = panel.draw(axes, lifted[at])
        else:
            handles = panel.draw(axes)
        if at in inside:
            axes.legend(handles=handles, loc=inside[at], **LEGEND)
    said = {handle.get_label() for _, line in legend_groups for handle in line}
    groups = list(legend_groups) + [
        (None, handles)
        for handles in carried
        if handles and handles[0].get_label() not in said
    ]
    if groups:
        legend, legend_rows, titles = _frame_legend(figure, groups)
        # The legend takes its height from the panels; the frame gives it
        # back, and the panels are as tall as they were in the first pass.
        figure.canvas.draw()
        for _ in range(8):
            short = nominal - _panels_height(figure, [placed[at] for at in column])
            if short < 0.002:
                break
            figure.set_size_inches(
                style.FRAME_WIDTH_INCHES, figure.get_figheight() + short
            )
            _margins(figure)
            figure.canvas.draw()
        if titles:
            figure.canvas.draw()
            _titles(figure, legend, legend_rows, titles)
    return Frame(name, figure, tuple(panels), tuple(notes))


# ---- Handles of a legend ---------------------------------------------------------

# The size of the marker of a band drawn with a face of white, as what stands
# outside the phases is where it may lie under another band: a little larger
# than the markers of the frames, that it stays seen under them.
HOLLOW_MARK = 4.4

# The size of the markers of the frames where a panel sets none of its own.
MARK = 3.2


def _line(
    band: style.Band,
    line: str = "-",
    colour: str | None = None,
    face: str | None = None,
    edge: str = style.EDGE,
    size: float = 3.2,
) -> Line2D:
    """The handle of a series drawn as a line: its colour and its marker, in the line style given. A band drawn in a colour not its own (what stands outside the phases is white, and draws in the edge) takes it here, with the face of its marker; its marker may be edged in another colour and drawn to another size."""
    own = band.colour if colour is None else colour
    return Line2D(
        [],
        [],
        color=own,
        linestyle=line,
        marker=band.marker,
        markersize=size,
        markerfacecolor=own if face is None else face,
        markeredgecolor=edge,
        markeredgewidth=0.5 if edge == style.EDGE else 0.9,
        label=band.label,
    )


def _band_handle(band: style.Band) -> Patch:
    """The handle of a band of a stack: its shape alone, on white, as a stack takes the colour of its level."""
    return Patch(
        facecolor="white",
        hatch=band.hatch,
        edgecolor=style.EDGE,
        hatchcolor=style.EDGE,
        linewidth=0.4,
        label=band.label,
    )


def _swatch(colour: str, label: str) -> Patch:
    """The handle of a level in a stack: the colour of its stacks."""
    return Patch(facecolor=colour, edgecolor="none", label=label)


def _ledger_handle(palette: style.Palette, ledger: str) -> Line2D:
    """The handle of a ledger: the line style and the width every series of the ledger draws."""
    return Line2D(
        [],
        [],
        color="black",
        linestyle=palette.ledger_lines.get(ledger, "-"),
        linewidth=palette.ledger_widths.get(ledger, 1.0),
        label=style.LEDGER_LABEL.get(ledger, ledger),
    )


def _level_handle(palette: style.Palette, level: str) -> Line2D:
    """The handle of a level drawn as a line: its colour and its marker, as a solid line."""
    return Line2D(
        [],
        [],
        color=palette.levels.get(level, "#7f7f7f"),
        linestyle="-",
        marker=palette.level_markers.get(level, "o"),
        markersize=3.2,
        markeredgecolor=style.EDGE,
        markeredgewidth=0.5,
        label=style.LEVEL_LABEL.get(level, level),
    )


def _mark(label: str, marker: str, colour: str, face: str | None = None) -> Line2D:
    """The handle of a marker on its own: filled; hollow, with a white face; or a ring, with no face."""
    return Line2D(
        [],
        [],
        linestyle="none",
        marker=marker,
        color=colour,
        markerfacecolor=colour if face is None else face,
        markersize=3.4,
        markeredgecolor=colour if face == "none" else style.EDGE,
        markeredgewidth=0.7 if face == "none" else 0.4,
        label=label,
    )


def _interval() -> Line2D:
    """The handle of an interval drawn through a value: a bar with a cap over its middle, as the whiskers over the stacks of the frame of the cost."""
    return Line2D(
        [],
        [],
        color="black",
        linestyle="-",
        linewidth=0.7,
        marker="|",
        markersize=MARK,
        markeredgewidth=0.7,
        label="95% interval",
    )


# ---- Axes ------------------------------------------------------------------------


def _grid(axes: plt.Axes) -> None:
    """The texture of a light grid along the values, where a stack is read against a scale."""
    axes.grid(axis="y", color="#8c8c8c", alpha=0.18, linewidth=0.4)


def _linear_values(axes: plt.Axes, low: float, high: float, label: str) -> None:
    """The axis of the values of a panel: from low to high, its ticks as the paper writes a number, and its label. The limits stand: a curve drawn later does not move them."""
    axes.set_ylim(low, high)
    axes.autoscale(axis="y", enable=False)
    ticks = axes.get_yticks()
    axes.set_yticks(ticks[(ticks >= low) & (ticks <= high)])
    axes.yaxis.set_major_formatter(FuncFormatter(tick_text))
    axes.set_ylabel(label)


def _entries_room(sizes: Sequence[float]) -> tuple[float, float]:
    """The room on each side of the numbers of entries, in decades: that of the stacks of the first and of the last group, and a little more, so that a tick label under a group stays clear of the edge of the axes."""
    halves = _half_widths(sizes)
    return (halves[0] + 0.05, halves[-1] + 0.05) if halves else (0.25, 0.25)


def _entries_axis(axes: plt.Axes, sizes: Sequence[float], room: Sequence[float]) -> None:
    """The axis against the number of entries: logarithmic, a tick at each number the tables hold and no other, with the room given in decades on each side. The limits stand: a curve drawn later does not move them."""
    axes.set_xscale("log")
    axes.set_xticks(list(sizes))
    axes.set_xticklabels([tick_text(size) for size in sizes])
    axes.xaxis.set_minor_locator(NullLocator())
    axes.set_xlim(sizes[0] * 10**-room[0], sizes[-1] * 10**room[1])
    axes.autoscale(axis="x", enable=False)
    axes.set_xlabel("Number of entries")


def _log_axis(
    axes: plt.Axes, values: Iterable[float], label: str, axis: str = "y", headroom: float = 1.0
) -> None:
    """An axis of values that span powers of ten: logarithmic, said in its label, its limits a little beyond the values, and the top lifted by the headroom where one is given; its ticks at the powers of ten, and at two and five of them over a short span. The limits stand: a curve drawn later does not move them."""
    positive = [value for value in values if value > 0 and math.isfinite(value)]
    low, high = min(positive) / 1.6, max(positive) * 1.6 * headroom
    locator = axes.xaxis if axis == "x" else axes.yaxis
    if axis == "x":
        axes.set_xscale("log")
        axes.set_xlim(low, high)
        axes.autoscale(axis="x", enable=False)
        axes.set_xlabel(f"{label}, log scale")
    else:
        axes.set_yscale("log")
        axes.set_ylim(low, high)
        axes.autoscale(axis="y", enable=False)
        axes.set_ylabel(f"{label}, log scale")
    locator.set_major_locator(
        LogLocator(base=10, subs=(1.0, 2.0, 5.0) if high < low * 300 else (1.0,))
    )
    locator.set_minor_formatter(NullFormatter())
    locator.set_major_formatter(FuncFormatter(log_text))


def _touch(axes: plt.Axes, step: float) -> bool:
    """Whether the labels of the ticks of the abscissa at a step would touch one another lying flat: the layout is asked how wide the axes stands, and the widest of them is set against the room between two ticks."""
    low, high = axes.get_xlim()
    ticks = [tick for tick in np.arange(math.ceil(low / step) * step, high, step)]
    if len(ticks) < 2:
        return False
    axes.figure.get_layout_engine().execute(axes.figure)
    renderer = axes.figure.canvas.get_renderer()
    size = style.STYLE["xtick.labelsize"]
    widest = max(
        renderer.get_text_width_height_descent(
            tick_text(tick), FontProperties(size=size), ismath=False
        )[0]
        for tick in ticks
    )
    places = axes.transData.transform([(tick, 0.0) for tick in ticks])[:, 0]
    return bool(np.min(np.diff(places)) < widest + 2.0)


def _round_up(value: float) -> float:
    """The smallest of the round steps (one, two, two and a half, five and ten of a power of ten) that is not below a value."""
    unit = 10.0 ** math.floor(math.log10(value))
    for mantissa in (1.0, 2.0, 2.5, 5.0, 10.0):
        if mantissa >= value / unit - 1e-9:
            return mantissa * unit
    return 10.0 * unit


def _labelled(axes: plt.Axes, step: float) -> float:
    """The step at which the abscissa labels its round ticks, from a step up: the smallest round step whose labels lie side by side without touching on the axes."""
    low, high = axes.get_xlim()
    while step < high - low and _touch(axes, step):
        step = _round_up(step * (1.0 + 1e-9))
    return step


# A label of a tick of an abscissa that goes to a second line stands this
# many times the type of a tick under the first, and the tick of the label is
# longer by as much, that it reaches the label.
SECOND_LINE = 1.2


def _under(axes: plt.Axes, label: Text, lines: int, drop: float) -> None:
    """A label of a tick of the abscissa of an axes ``lines`` lines under the first, each of ``drop`` pixels, and the tick of the label longer by as much."""
    figure = axes.figure
    label.set_transform(
        label.get_transform()
        + ScaledTranslation(
            0.0, -lines * drop / figure.dpi, figure.dpi_scale_trans
        )
    )
    for tick in axes.xaxis.get_major_ticks():
        if tick.label1 is label:
            tick.tick1line.set_markersize(
                tick.tick1line.get_markersize() + lines * drop * 72.0 / figure.dpi
            )


def _apart(axes: plt.Axes, ticks: Sequence[float]) -> None:
    """The labels of the ticks of an abscissa, each read on its own: two labels next to each other keep half the type of a tick of air between their edges. Where two would stand nearer lying flat, they stand upright if that gives them more room, as it does where the labels are long; and where two would still stand nearer, the second goes to a new line under the first, which its tick, longer, reaches. The layout is asked first how wide the axes stands."""
    if len(ticks) < 2:
        return
    axes.figure.get_layout_engine().execute(axes.figure)
    renderer = axes.figure.canvas.get_renderer()
    size = style.STYLE["xtick.labelsize"]
    font = FontProperties(size=size)
    labels = axes.get_xticklabels()
    held = [
        renderer.get_text_width_height_descent(
            label.get_text(), font, ismath="$" in label.get_text()
        )
        for label in labels
    ]
    flat = [width for width, _, _ in held]
    tall = [height for _, height, _ in held]
    places = axes.transData.transform([(tick, 0.0) for tick in ticks])[:, 0]
    air = _pixels(renderer, 0.5 * size)

    def tightest(widths: Sequence[float]) -> float:
        """The least air between the edges of two labels next to each other."""
        return min(
            float(far - near) - (wide + other) / 2.0
            for near, far, wide, other in zip(
                places, places[1:], widths, widths[1:]
            )
        )

    if tightest(flat) >= air:
        return
    widths = tall if tightest(tall) > tightest(flat) else flat
    if widths is tall:
        _stand(labels)
    ends: list[float] = []
    drop = _pixels(renderer, SECOND_LINE * size)
    for label, place, width in zip(labels, places, widths):
        line = 0
        while line < len(ends) and place - width / 2.0 < ends[line] + air:
            line += 1
        if line == len(ends):
            ends.append(place + width / 2.0)
        else:
            ends[line] = place + width / 2.0
        if line:
            _under(axes, label, line, drop)


def _stand(labels: Iterable[Text]) -> None:
    """The labels of the ticks of an abscissa upright, their top at their tick."""
    for label in labels:
        label.set_rotation(90)
        label.set_rotation_mode("anchor")
        label.set_ha("center")
        label.set_va("top")


def _upright(axes: plt.Axes) -> None:
    """The labels of the ticks of the abscissa stand upright where, lying flat, they would touch one another: the last resort of an axis too narrow for two round labels."""
    ticks = axes.get_xticks()
    if len(ticks) > 1 and _touch(axes, ticks[1] - ticks[0]):
        _stand(axes.get_xticklabels())


def _committee_axis(axes: plt.Axes, sizes: Sequence[float], room: float) -> None:
    """The abscissa of a panel against the size of the committee: linear, a tick and a label at each size the tables hold, and ``room`` members of air on each side; the labels are kept each on its own."""
    axes.set_xticks(sizes, [tick_text(size) for size in sizes])
    axes.set_xlim(max(0.0, sizes[0] - room), sizes[-1] + room)
    axes.autoscale(axis="x", enable=False)
    axes.set_xlabel("Committee size (members)")
    _apart(axes, sizes)


def _twin(axes: plt.Axes, colour: str, label: str) -> plt.Axes:
    """A second axis on the right of a panel, for a curve of its own: its spines thin, and its ticks and its label in the colour of the curve."""
    twin = axes.twinx()
    twin.spines[["left", "top"]].set_visible(False)
    twin.spines["right"].set_color(colour)
    twin.grid(False)
    twin.tick_params(axis="y", colors=colour, which="both")
    twin.set_ylabel(label, color=colour)
    return twin


def _half_widths(sizes: Sequence[float]) -> list[float]:
    """Half the room a group of stacks has around its number of entries, in decades: the lesser of the gaps to its neighbours, and never much more than half a decade."""
    logs = [math.log10(size) for size in sizes]
    halves = []
    for at, centre in enumerate(logs):
        # The gaps to the neighbours on both sides, by their size.
        gaps = [
            abs(other - centre)
            for other in logs[max(0, at - 1) : at] + logs[at + 1 : at + 2]
        ]
        halves.append(min(0.46, 0.46 * min(gaps)) if gaps else 0.46)
    return halves


def _slots(
    sizes: Sequence[float], places: int, beside: float = 0.0
) -> dict[tuple[float, int], tuple[float, float]]:
    """Where the stacks of each number of entries stand on the logarithmic axis: ``places`` side by side, left to right, and where ``beside`` is not zero, a room that wide in places after them, for what is read beside a group and not on it. Returns the (left, width) of each place at each number, in entries: the room after the stacks under the place -1."""
    slots = {}
    for size, centre, half in zip(
        sizes, (math.log10(size) for size in sizes), _half_widths(sizes)
    ):
        span = 2 * half / (places + beside)
        for place in range(places):
            left = centre - half + span * (place + 0.08)
            slots[(size, place)] = (10**left, 10 ** (left + span * 0.84) - 10**left)
        # The room after the stacks: its middle, read on the logarithmic
        # axis, stands about two thirds of the width of a stack from the
        # last of them.
        slots[(size, -1)] = (
            10 ** (centre - half + span * (places - 0.08)),
            10 ** (centre + half) - 10 ** (centre - half + span * (places - 0.08)),
        )
    return slots


def _open(
    start: float, end: float, taken: Sequence[tuple[float, float]]
) -> list[tuple[float, float]]:
    """The parts of a run from ``start`` to ``end`` that lie over none of the spans taken, each a (left, right) on the same axis."""
    parts = []
    at = start
    for left, right in taken:
        if right <= at or left >= end:
            continue
        if left > at:
            parts.append((at, left))
        at = max(at, right)
    if at < end:
        parts.append((at, end))
    return parts


def _along(pair: tuple[tuple[float, float], tuple[float, float]], x: float) -> float:
    """The value of the line from one (place, value) to another at a place between them, the places read on a logarithmic axis."""
    (start, low), (end, high) = pair
    return low + (high - low) * (x - start) / (end - start)


def _ink(colour: str) -> str:
    """The colour of the shapes over a face: white over a dark colour, the ink over a light one."""
    red, green, blue = matplotlib.colors.to_rgb(colour)
    luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    return "white" if luminance < 0.45 else style.EDGE


def _whisker(axes: plt.Axes, x: float, stat: io.Stat) -> None:
    """The median of a sample at a position, with the interval of that median.

    Both stand on the top of a stack, half over its bands: the interval is
    drawn in black over a line of white a little wider, and the marker of
    the median is edged in white, that each stays seen over the colour of
    every level and over the white of the axes.
    """
    if stat.low is not None and stat.high is not None:
        error = [[stat.median - stat.low], [stat.high - stat.median]]
        for colour, width, cap, order in (
            ("white", 1.9, 2.2, 5.0),
            ("black", 0.6, 1.6, 5.5),
        ):
            axes.errorbar(
                [x],
                [stat.median],
                yerr=error,
                color=colour,
                linestyle="none",
                capsize=cap,
                elinewidth=width,
                capthick=width,
                zorder=order,
            )
    axes.plot(
        [x],
        [stat.median],
        marker="o",
        markersize=MARK,
        color="black",
        markeredgecolor="white",
        markeredgewidth=0.6,
        linestyle="none",
        zorder=6,
    )


def _stack(
    axes: plt.Axes,
    left: float,
    width: float,
    bands: Sequence[style.Band],
    heights: Sequence[float],
    colour: str,
) -> None:
    """Stacks the bands at the position, each as high as it is given, from the bottom up.

    The stack takes the colour of its level, and each band the shape of its
    phase or of its entry point: the edges of the band and the strokes of
    its shape are drawn in the colour that stands over the level.
    """
    ink = _ink(colour)
    bottom = 0.0
    for band, height in zip(bands, heights):
        axes.bar(
            left,
            height,
            width=width,
            bottom=bottom,
            align="edge",
            color=colour,
            hatch=band.hatch,
            edgecolor=ink,
            hatchcolor=ink,
            linewidth=0.35,
            zorder=3,
        )
        bottom += height


# ---- The statistics of a panel ---------------------------------------------------


_OPTIONAL_PHASE_COLUMNS = ("viewCheckMs", "decommissionMs")


def _active_phases(rows: io.Table | None) -> tuple[style.Band, ...]:
    """Returns PHASES filtered to bands present in ``rows``, keeping Campaign-1 tables exact when new sub-phases are absent."""
    if rows is None:
        return style.PHASES
    kept: list[style.Band] = []
    for band in style.PHASES:
        if band.columns and all(col in _OPTIONAL_PHASE_COLUMNS for col in band.columns):
            if not any(
                rows.has(col) and bool(np.any(np.isfinite(rows.numbers(col))))
                for col in band.columns
            ):
                continue
        kept.append(band)
    return tuple(kept)


def _band_values(rows: io.Table, band: style.Band) -> np.ndarray:
    """The value of a band for each run: the sum of its columns, and nan where none of them holds a number."""
    if not band.columns:
        return np.full(len(rows), np.nan)
    values = np.zeros(len(rows))
    held = np.zeros(len(rows), dtype=bool)
    for column in band.columns:
        if not rows.has(column):
            continue
        numbers = rows.numbers(column)
        values += np.nan_to_num(numbers, nan=0.0)
        held |= ~np.isnan(numbers)
    return np.where(held, values, np.nan)


def _stack_phases(rows: io.Table, phases: Sequence[style.Band] | None = None) -> Stack | None:
    """The phases of a group of runs as one stack: the median of each band over the runs and, for what no phase names, what the medians of the phases leave of the median of the run end to end."""
    total = io.stats(rows.numbers("totalMs"))
    if total is None:
        return None
    bands = style.PHASES if phases is None else phases
    heights = [io.median(_band_values(rows, band)) or 0.0 for band in bands[:-1]]
    outside = max(0.0, total.median - sum(heights))
    return Stack((*heights, outside), total, io.cell_count(rows), len(rows))


def _first_missing(table: io.Table, columns: Iterable[str]) -> str | None:
    """The first of the columns the table holds not at all; None when it holds them all."""
    return next((column for column in columns if not table.has(column)), None)


def _numbers_or(table: io.Table, column: str) -> np.ndarray:
    """A column of the table as floats, and no number where the table holds it not at all."""
    return table.numbers(column) if table.has(column) else np.full(len(table), np.nan)


def _observed_phases(runs: io.Table | None, notes: list[str]) -> io.Table | None:
    """Keep legacy inclusive extraction/other out of exclusive phase stacks and fits."""
    if runs is None:
        return None
    known = np.ones(len(runs), dtype=bool)
    for column in ("closureMs", "prepareMs", "verificationMs"):
        known &= np.isfinite(_numbers_or(runs, column))
    omitted = int((~known).sum())
    if omitted:
        notes.append(f"Closure, Prepare or Verification unavailable in {omitted} runs; "
                     "those runs are omitted from phase panels, not counted as zero.")
    return runs.take(np.flatnonzero(known))


def _asset_runs(runs: io.Table | None, notes: list[str]) -> io.Table | None:
    """The measured runs of the asset with the most blocks, and a note that names the others: an entry of one asset is never pooled with an entry of another, as a balance differs from a record."""
    if runs is None or not len(runs):
        return runs
    by_asset = io.groups(runs, {"asset": io.assets(runs)})
    counts = {str(key[0]): io.cell_count(runs.take(rows)) for key, rows in by_asset}
    main = min(counts, key=lambda asset: (-counts[asset], asset))
    for key, rows in by_asset:
        asset = str(key[0])
        if asset != main and len(rows):
            named = style.ASSET_LABEL.get(asset, asset)
            cells = counts[asset]
            notes.append(
                f"the {'block' if cells == 1 else 'blocks'} of the {named} "
                f"({_many(cells, 'block')}, {_many(len(rows), 'run')}) "
                f"{'is' if cells == 1 else 'are'} in no panel: an entry of one "
                "asset is never pooled with an entry of another"
            )
    return io.select(runs, asset=main)


def _many(count: int, thing: str) -> str:
    """A count with its noun, in the plural where there is more than one."""
    return f"{tick_text(count)} {thing}{'' if count == 1 else 's'}"


def _asset_name(runs: io.Table | None) -> str | None:
    """The asset of the runs where they are of one; None where there is none, or the table holds no column of it."""
    if runs is None or not len(runs) or not runs.has("asset"):
        return None
    names = np.unique(runs.texts("asset"))
    return str(names[0]) if names.size == 1 else None


def _sweeps(runs: io.Table) -> list[Sweep]:
    """The groups of blocks that differ by the size of their committee alone, in the order of the ledgers and of the levels.

    The second experiment stands on one shape of the scope at one level: its
    blocks are told from the others by this grouping, without a frame knowing
    the shape of the campaign.
    """
    by = {
        "ledger": rows_ledgers(runs),
        "asset": io.assets(runs),
        "level": io.levels(runs),
        "keys": _numbers_or(runs, "keys"),
        "contracts": _numbers_or(runs, "contracts"),
        "holders": _numbers_or(runs, "holdersPerContract"),
    }
    sweeps = []
    for key, rows in io.groups(runs, by):
        table = runs.take(rows)
        # The groups of a size are read in the rows of the group, and kept
        # as the rows of the table they are.
        by_size = {
            int(size): rows[group]
            for (size,), group in io.groups(table, {"size": io.committees(table)})
            if size is not None
        }
        if by_size:
            sweeps.append(Sweep(*key, by_size))
    sweeps.sort(
        key=lambda sweep: (
            _rank(style.LEDGER_ORDER, sweep.ledger),
            _rank(style.LEVEL_ORDER, sweep.level),
            sweep.keys,
            sweep.contracts,
            sweep.holders,
            sweep.asset,
        )
    )
    return sweeps


def _experiment(sweep: Sweep) -> tuple:
    """What a sweep varies the committee over: its asset, level and shape of the scope."""
    return (sweep.asset, sweep.level, sweep.keys, sweep.contracts, sweep.holders)


def _committee_sweeps(runs: io.Table) -> list[Sweep]:
    """The sweeps a panel against the committee draws: those that differ over two sizes of the committee at least and, beside them, a sweep of one size of the same experiment on another ledger, which is drawn with its point."""
    sweeps = _sweeps(runs)
    measured = {_experiment(sweep) for sweep in sweeps if len(sweep.by_size) > 1}
    return [
        sweep
        for sweep in sweeps
        if len(sweep.by_size) > 1 or _experiment(sweep) in measured
    ]


def _one_size_only(runs: io.Table) -> str:
    """Why no panel draws the committee: the sizes every group was measured at alone."""
    sizes = sorted({size for sweep in _sweeps(runs) for size in sweep.by_size})
    named = ", ".join(tick_text(size) for size in sizes) or "none"
    return (
        "no group of blocks differs by the size of its committee alone over "
        f"two sizes: {named} members alone in every group"
    )


def rows_ledgers(runs: io.Table) -> np.ndarray:
    """The ledger of each row, and "" where the table holds no column of it."""
    if runs.has("ledger"):
        return runs.texts("ledger")
    return np.full(len(runs), "", dtype=object)


def _shape(sweep: Sweep) -> str:
    """The shape of the scope of a sweep: its contracts and the holders of each, or its records."""
    contracts = tick_text(sweep.contracts)
    if sweep.asset == io.TOKEN_ASSET:
        holders = (
            io.DEFAULT_TOKEN_HOLDERS if math.isnan(sweep.holders) else tick_text(sweep.holders)
        )
        return f"{holders} holders x {contracts} contracts"
    return f"{tick_text(sweep.keys)} records x {contracts} contracts"


def _sweep_name(sweep: Sweep) -> str:
    """A sweep as the index names it: its ledger, its level and its shape."""
    ledger = style.LEDGER_LABEL.get(sweep.ledger, sweep.ledger)
    level = style.LEVEL_LABEL.get(sweep.level, sweep.level)
    return f"{ledger}, {level}, {_shape(sweep)}"


def _level_colour(palette: style.Palette, level: str) -> str:
    """The colour of a level, and grey for one the palette does not know."""
    return palette.levels.get(level, "#7f7f7f")


def _level_marker(palette: style.Palette, level: str) -> str:
    return palette.level_markers.get(level, "o")


def _ledger_line(palette: style.Palette, ledger: str) -> str:
    """The line style of a ledger, and a solid line for one the palette does not know."""
    return palette.ledger_lines.get(ledger, "-")


def _ledger_width(palette: style.Palette, ledger: str) -> float:
    """The width of the line of a ledger, in points, and that of the lines of the frames for one the palette does not know."""
    return palette.ledger_widths.get(ledger, style.STYLE["lines.linewidth"])


def _ledgers_in(table: io.Table) -> list[str]:
    """The ledgers a table holds rows of, in the order the runner takes them."""
    return _ordered(style.LEDGER_ORDER, set(rows_ledgers(table)))


# ---- The frame of the cost -------------------------------------------------------

_LATENCY_COLUMNS = ("totalMs", "baselineLatencyMs") + tuple(
    column
    for band in style.PHASES
    for column in band.columns
    if column not in _OPTIONAL_PHASE_COLUMNS
)

# The room a group of stacks leaves after them where a value is read beside
# the group, in places of a stack: a place of its own.
BESIDE = 1.0

# The square of the baseline, under an edge of white: as wide as a marker of
# the frames and that edge, so that its grey is as wide as the colour of the
# others.
BASELINE_MARK = 3.2 + 0.9

# The room kept between the line of what is read beside a group and the edge
# of a stack, in decades: a line of the width of the baseline ends clear of it.
CLEAR = 0.015


def _latency(
    runs: io.Table | None,
    palette: style.Palette,
    letter: str,
    ledger: str,
    committee: tuple[int, int] | None,
    sizes: Sequence[float],
    levels: Sequence[str],
) -> Prepared | Skipped:
    """The panel of the latency of each phase stacked against the entries, on one ledger; on the local node, with the baseline of the single operator.

    The two panels of the latencies share the axis of the entries and the
    numbers its ticks hold, so that a number of entries stands at the same
    place on both, and a ledger without a block at a number shows the gap.
    Where the ledger holds a baseline, every group leaves a room after its
    stacks, and the baseline stands in it, beside the group and never on a
    stack. The baseline is one measurement under every level: at a number of
    entries, the runs of every level are pooled for it.
    """
    slug = f"latency-{ledger}"
    name = style.LEDGER_LABEL.get(ledger, ledger)
    shows = f"the latency of each phase, stacked, against the number of entries, on the {name}"
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing(runs, _LATENCY_COLUMNS)
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    rows = io.select(runs, ledger=ledger, committee=committee)
    if not len(rows):
        return Skipped(
            letter, slug, shows, f"no committed run without a fault on the {name}"
        )
    entries = io.entries(rows)
    rows = rows.take(np.flatnonzero(~np.isnan(entries)))
    entries = entries[~np.isnan(entries)]
    phases = _active_phases(rows)
    stacks: dict[tuple[str, float], Stack] = {}
    for (level, size), group in io.groups(
        rows, {"level": io.levels(rows), "entries": entries}
    ):
        stack = _stack_phases(rows.take(group), phases)
        if stack is not None and str(level) in levels and float(size) in sizes:
            stacks[(str(level), float(size))] = stack
    if not stacks:
        return Skipped(letter, slug, shows, "no run holds a latency end to end")
    baseline: dict[float, io.Stat] = {}
    for (size,), group in io.groups(rows, {"entries": entries}):
        stat = io.stats(rows.take(group).numbers("baselineLatencyMs"))
        if stat is not None:
            baseline[float(size)] = stat
    absent = [size for size in sizes if size not in {size for _, size in stacks}]
    partial = None if not absent else "no block at " + _join(absent) + " entries"
    header = (
        "ledger",
        "level",
        "entries",
        "blocks",
        "runs",
        "series",
        "ms",
        "low",
        "high",
        "cv",
    )
    data: list[tuple] = []
    for (level, size), stack in _by_level(stacks.items()):
        for band, height in zip(phases, stack.heights):
            data.append(
                (
                    ledger,
                    level,
                    size,
                    stack.cells,
                    stack.runs,
                    band.key,
                    height,
                    None,
                    None,
                    stack.total.cv,
                )
            )
        total = stack.total
        data.append(
            (
                ledger,
                level,
                size,
                stack.cells,
                stack.runs,
                "total",
                total.median,
                total.low,
                total.high,
                total.cv,
            )
        )
    for size, stat in sorted(baseline.items()):
        data.append(
            (
                ledger,
                "baseline",
                size,
                0,
                stat.count,
                "baseline",
                stat.median,
                stat.low,
                stat.high,
                stat.cv,
            )
        )
    slots = _slots(sizes, len(levels), BESIDE if baseline else 0.0)
    top = max(
        [stack.total.high or stack.total.median for stack in stacks.values()]
        + [stat.high or stat.median for stat in baseline.values()]
    )

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        for (level, size), stack in _by_level(stacks.items()):
            left, width = slots[(size, levels.index(level))]
            _stack(
                axes,
                left,
                width,
                phases,
                stack.heights,
                _level_colour(palette, level),
            )
            _whisker(axes, left + width / 2, stack.total)
        if baseline:
            # Beside each group, in the room after its last stack, a square
            # of the baseline edged in white; and a line from square to
            # square, drawn only over what no stack stands under: under the
            # stacks it would show in the gaps between them.
            squares = []
            for size, stat in sorted(baseline.items()):
                if (size, -1) in slots:
                    left, width = slots[(size, -1)]
                    squares.append((0.5 * math.log10(left * (left + width)), stat.median))
            taken = []
            for size in sizes:
                stood = [
                    slots[(size, levels.index(level))]
                    for (level, at) in stacks
                    if at == size
                ]
                if stood:
                    taken.append(
                        (
                            math.log10(min(left for left, _ in stood)) - CLEAR,
                            math.log10(max(left + width for left, width in stood)) + CLEAR,
                        )
                    )
            colour, marker = palette.baseline.colour, palette.baseline.marker
            for pair in zip(squares, squares[1:]):
                (start, _), (end, _) = pair
                pieces = []
                for left, right in _open(start, end, taken):
                    pieces += [
                        (10**left, _along(pair, left)),
                        (10**right, _along(pair, right)),
                        (math.nan, math.nan),
                    ]
                if pieces:
                    axes.plot(
                        [x for x, _ in pieces],
                        [y for _, y in pieces],
                        color=colour,
                        linestyle="-.",
                        linewidth=0.9,
                        zorder=2,
                    )
            axes.plot(
                [10**x for x, _ in squares],
                [median for _, median in squares],
                linestyle="none",
                marker=marker,
                markersize=BASELINE_MARK,
                color=colour,
                markeredgecolor="white",
                markeredgewidth=0.9,
                zorder=8,
            )
        _entries_axis(axes, sizes, _entries_room(sizes))
        _linear_values(axes, 0.0, top * 1.07, "Latency (ms)")
        _grid(axes)
        # The baseline is named in the legend of the frame, with what else
        # was fitted or read beside a group.
        return []

    return Prepared(
        letter,
        slug,
        shows,
        io.cell_count(rows),
        len(rows),
        header,
        data,
        CORNERS,
        partial,
        draw,
    )


def _throughput(
    runs: io.Table | None,
    palette: style.Palette,
    letter: str,
    committee: tuple[int, int] | None,
    sizes: Sequence[float],
) -> Prepared | Skipped:
    """The panel of the entries per second against the entries, on both ledgers: a line per level and per ledger.

    The axis of the entries is the one the panels beside it draw, so that a
    number of entries stands at the same place across the row; where the
    tables hold no sweep, it is the numbers this panel draws.
    """
    slug = "throughput"
    shows = "the entries per second against the number of entries, by ledger pair and level"
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing(runs, ("keysPerSecond", "ledger", "keys", "contracts"))
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    rows = io.select(runs, committee=committee)
    points: dict[tuple[str, str, float], tuple[io.Stat, int]] = {}
    for (ledger, level, size), group in io.groups(
        rows,
        {
            "ledger": rows_ledgers(rows),
            "level": io.levels(rows),
            "entries": io.entries(rows),
        },
    ):
        stat = io.stats(rows.take(group).numbers("keysPerSecond"))
        if stat is not None and size is not None:
            points[(str(ledger), str(level), float(size))] = (
                stat,
                io.cell_count(rows.take(group)),
            )
    if not points:
        return Skipped(
            letter, slug, shows, "no committed run without a fault holds an entries per second"
        )
    ledgers = _ordered(style.LEDGER_ORDER, [ledger for ledger, _, _ in points])
    levels = _ordered(style.LEVEL_ORDER, [level for _, level, _ in points])
    sizes = list(sizes) if sizes else sorted({size for _, _, size in points})
    short = sorted({size for (_, _, size), (stat, _) in points.items() if stat.count < 6})
    partial = None if not short else "fewer than six runs at " + _join(short) + " entries"
    header = ("ledger", "level", "entries", "blocks", "runs", "keysPerSecond", "cv")
    data = [
        (ledger, level, size, cells, stat.count, stat.median, stat.cv)
        for (ledger, level, size), (stat, cells) in sorted(points.items())
    ]
    top = max(stat.high or stat.median for stat, _ in points.values())

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        for ledger in ledgers:
            for level in levels:
                held = sorted(
                    (size, stat)
                    for (one, two, size), (stat, _) in points.items()
                    if one == ledger and two == level
                )
                if not held:
                    continue
                axes.plot(
                    [size for size, _ in held],
                    [stat.median for _, stat in held],
                    color=_level_colour(palette, level),
                    linestyle=_ledger_line(palette, ledger),
                    linewidth=_ledger_width(palette, ledger),
                    marker=_level_marker(palette, level),
                    markersize=3.2,
                    markeredgecolor=style.EDGE,
                    markeredgewidth=0.4,
                )
        _entries_axis(axes, sizes, _entries_room(sizes))
        _linear_values(axes, 0.0, top * 1.08, "Throughput (entries/s)")
        handles = [_level_handle(palette, level) for level in levels]
        if len(ledgers) > 1:
            handles += [_ledger_handle(palette, ledger) for ledger in ledgers]
        return handles

    return Prepared(
        letter,
        slug,
        shows,
        io.cell_count(rows),
        len(rows),
        header,
        data,
        CORNERS,
        partial,
        draw,
    )


GAS_PRICE_ETH = 0.061e-9


def _first_missing_gas(table: io.Table) -> str | None:
    if not table.has("targetGasTotal"):
        return "targetGasTotal"
    for band in style.ENTRY_POINTS:
        if band.columns and not any(table.has(col) for col in band.columns):
            return band.columns[0]
    return None


def _gas(
    runs: io.Table | None,
    palette: style.Palette,
    letter: str,
    committee: tuple[int, int] | None,
    levels: Sequence[str],
    sizes: Sequence[float],
    notes: list[str],
) -> Prepared | Skipped:
    """The panel of the gas per entry on EVM–EVM by entry point and by level, with what it costs in ETH on the axis at the right."""
    slug = "gas"
    shows = (
        "the gas per entry on EVM–EVM by entry point and by level, "
        "with its cost in ETH on the axis at the right"
    )
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing_gas(runs)
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    gas_ledger = "evm-evm"
    node = io.select(runs, ledger="evm-evm", committee=committee)
    other_evm = io.select(runs, ledger="fabric-evm", committee=committee)
    if not len(node) and len(other_evm):
        gas_ledger = "fabric-evm"
        node = other_evm
    elif len(node) and len(other_evm):
        notes.append(
            f"panel ({letter}) draws gas per entry on {style.LEDGER_LABEL['evm-evm']} alone "
            f"({_many(io.cell_count(other_evm), 'block')} on {style.LEDGER_LABEL['fabric-evm']} "
            "are not pooled with it)"
        )
    shows = (
        f"the gas per entry on {style.LEDGER_LABEL.get(gas_ledger, gas_ledger)} "
        "by entry point and by level, with its cost in ETH on the axis at the right"
    )
    if not len(node):
        return Skipped(
            letter, slug, shows, "no committed run without a fault on an EVM-target pair"
        )
    entries = io.entries(node)
    counted = np.isfinite(entries) & (entries > 0)
    node = node.take(np.flatnonzero(counted))
    entries = entries[counted]
    groups: dict[tuple[str, float], tuple[list[float], io.Stat, int]] = {}
    for (level, size), group in io.groups(
        node, {"level": io.levels(node), "entries": entries}
    ):
        table = node.take(group)
        per_entry = entries[group]
        heights = []
        for band in style.ENTRY_POINTS:
            heights.append(io.median(_band_values(table, band) / per_entry) or 0.0)
        target = io.stats(table.numbers("targetGasTotal") / per_entry)
        if target is None or not any(heights):
            continue
        groups[(str(level), float(size))] = (heights, target, io.cell_count(table))
    if not groups:
        return Skipped(letter, slug, shows, "the EVM-target pair meters no gas in these tables")
    drawn = _ordered(style.LEVEL_ORDER, [level for level, _ in groups])
    # The places of the levels and the numbers of entries are those of the
    # panels above, that a group stands at the same place across the frame;
    # a level or a number they do not hold is added after theirs.
    levels = _ordered(style.LEVEL_ORDER, set(levels) | set(drawn))
    sizes = sorted(set(sizes) | {size for _, size in groups})
    slots = _slots(sizes, len(levels))
    top = max(sum(heights) for heights, _, _ in groups.values())
    price = io.price_of_gas(node)
    usd = None
    if price is not None:
        if price[1] - price[0] > 1e-9 * price[1]:
            notes.append(
                f"runs.csv holds more than one price of a gas in USD "
                f"({price[0]:.6g} to {price[1]:.6g}): the axis in USD is drawn at their mean"
            )
        usd = (price[0] + price[1]) / 2
    header = (
        "level",
        "entries",
        "blocks",
        "runs",
        "series",
        "gasPerEntry",
        "low",
        "high",
        "cv",
    )
    data: list[tuple] = []
    for (level, size), (heights, target, cells) in _by_level(groups.items()):
        for band, height in zip(style.ENTRY_POINTS, heights):
            data.append((level, size, cells, target.count, band.key, height, None, None, None))
        data.append(
            (
                level,
                size,
                cells,
                target.count,
                "target",
                target.median,
                target.low,
                target.high,
                target.cv,
            )
        )

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        for (level, size), (heights, _, _) in _by_level(groups.items()):
            left, width = slots[(size, levels.index(level))]
            _stack(
                axes,
                left,
                width,
                style.ENTRY_POINTS,
                heights,
                _level_colour(palette, level),
            )
        _entries_axis(axes, sizes, _entries_room(sizes))
        _linear_values(axes, 0.0, top * 1.07, "Gas per entry (gas)")
        _grid(axes)
        twin = _twin(axes, "black", "Cost per entry (ETH)")
        low, high = axes.get_ylim()
        twin.set_ylim(low * GAS_PRICE_ETH, high * GAS_PRICE_ETH)
        twin.yaxis.set_major_locator(MaxNLocator(nbins=5, steps=[1, 2, 5, 10]))
        twin.yaxis.set_major_formatter(FuncFormatter(tick_text))
        return []

    return Prepared(
        letter,
        slug,
        shows,
        sum(cells for _, _, cells in groups.values()),
        sum(target.count for _, target, _ in groups.values()),
        header,
        data,
        CORNERS,
        None,
        draw,
    )


def _offset(count: int, at: int) -> float:
    """Where the ``at``-th of ``count`` groups stands around a size of the committee, in members."""
    return (at - (count - 1) / 2) * (0.78 / count)


def _sweep_stacks(
    runs: io.Table,
    sweeps: Sequence[Sweep],
    phases: Sequence[style.Band] | None = None,
) -> dict[tuple[int, int], Stack]:
    """The stack of phases of every size of every sweep, by (sweep, size)."""
    bands = _active_phases(runs) if phases is None else phases
    stacks = {}
    for at, sweep in enumerate(sweeps):
        for size, rows in sweep.by_size.items():
            stack = _stack_phases(runs.take(rows), bands)
            if stack is not None:
                stacks[(at, size)] = stack
    return stacks


def _committee(
    sweeps: Sequence[Sweep], runs: io.Table | None, palette: style.Palette, letter: str
) -> Prepared | Skipped:
    """The panel of the latency against the size of the committee: the total stacked by phase, its median and its interval on each stack, and the latency per member on the axis at the right.

    A sweep of one size alone is drawn with its point.
    """
    slug = "committee"
    shows = (
        "the latency against the size of the committee, "
        "in total (stacked by phase) and per member"
    )
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing(runs, _LATENCY_COLUMNS)
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    if not sweeps:
        return Skipped(letter, slug, shows, _one_size_only(runs))
    stacks = _sweep_stacks(runs, sweeps)
    if not stacks:
        return Skipped(
            letter, slug, shows, "no committed run without a fault holds a latency end to end"
        )
    sizes = sorted({size for _, size in stacks})
    count = len(sweeps)
    top = max(stack.total.high or stack.total.median for stack in stacks.values())
    member_top = max(
        stack.total.median / size for (_, size), stack in stacks.items() if size > 0
    )
    single = [
        sweep
        for at, sweep in enumerate(sweeps)
        if sum((at, size) in stacks for size in sweep.by_size) == 1
    ]
    partial = (
        None
        if not single
        else "one size of the committee alone on "
        + "; ".join(_sweep_name(sweep) for sweep in single)
    )
    header = (
        "ledger",
        "level",
        "contracts",
        "holdersPerContract",
        "keys",
        "committeeSize",
        "series",
        "ms",
        "low",
        "high",
        "cv",
    )
    phases = _active_phases(runs)
    data: list[tuple] = []
    for (at, size), stack in sorted(stacks.items()):
        sweep = sweeps[at]
        where = (sweep.ledger, sweep.level, sweep.contracts, sweep.holders, sweep.keys, size)
        for band, height in zip(phases, stack.heights):
            data.append((*where, band.key, height, None, None, stack.total.cv))
        total = stack.total
        data.append((*where, "total", total.median, total.low, total.high, total.cv))
        if size > 0:
            data.append((*where, "per member", total.median / size, None, None, None))

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        for (at, size), stack in sorted(stacks.items()):
            sweep = sweeps[at]
            left = size + _offset(count, at) - 0.39 / count
            _stack(
                axes,
                left,
                0.78 / count,
                phases,
                stack.heights,
                _level_colour(palette, sweep.level),
            )
            _whisker(axes, left + 0.39 / count, stack.total)
        twin = _twin(axes, style.PER_MEMBER.colour, "Latency per member (ms)")
        for at, sweep in enumerate(sweeps):
            # A line on the axis at the right says what the runs of a sweep
            # cost a member, in the line style of the ledger. The tops of
            # the stacks say the total themselves: no line repeats them.
            line = _ledger_line(palette, sweep.ledger)
            held = sorted(
                (size, stack)
                for (one, size), stack in stacks.items()
                if one == at and size > 0
            )
            if not held:
                continue
            places = [size + _offset(count, at) for size, _ in held]
            twin.plot(
                places,
                [stack.total.median / size for size, stack in held],
                color=style.PER_MEMBER.colour,
                linestyle=line,
                linewidth=_ledger_width(palette, sweep.ledger),
                marker="D",
                markersize=3.2,
                markeredgecolor=style.EDGE,
                markeredgewidth=0.4,
                zorder=8,
            )
        _committee_axis(axes, sizes, 0.75)
        _linear_values(axes, 0.0, top * 1.07, "Latency (ms)")
        _grid(axes)
        member_high = member_top * 1.15
        twin.set_ylim(0.0, member_high)
        ticks = twin.get_yticks()
        twin.set_yticks(ticks[(ticks >= 0) & (ticks <= member_high)])
        twin.yaxis.set_major_formatter(FuncFormatter(tick_text))
        # The latency per member is named in the legend of the frame, with
        # what else was fitted or read beside a group.
        return []

    return Prepared(
        letter,
        slug,
        shows,
        sum(stack.cells for stack in stacks.values()),
        sum(stack.runs for stack in stacks.values()),
        header,
        data,
        CORNERS,
        partial,
        draw,
    )


_PHASE_COLUMNS = ("totalMs",) + tuple(
    column
    for band in style.PHASES
    for column in band.columns
    if column not in _OPTIONAL_PHASE_COLUMNS
)


def _none(interval: tuple[float, float] | None) -> tuple[object, object]:
    """An interval as two fields of a data file, empty where there is none."""
    return ("", "") if interval is None else interval


def _committee_cost(
    sweeps: Sequence[Sweep],
    runs: io.Table | None,
    palette: style.Palette,
    letter: str,
    notes: list[str],
) -> Prepared | Skipped:
    """The panel of the cost of a committee: for each phase, the line fitted through the medians of the phase, one point per size, gives its fixed cost (the intercept) and its cost per member (the slope), each with its 95 percent interval.

    A sweep of fewer than two sizes gives no line. With several sweeps, each
    has a row of its own under the name of the phase, and its intervals in
    the line style of its ledger.
    """
    slug = "committee-cost"
    shows = (
        "the fixed cost and the cost per member of each phase against the "
        "committee, with their 95 percent intervals"
    )
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing(runs, _PHASE_COLUMNS)
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    active_phases = _active_phases(runs)
    fits: list[tuple[int, style.Band, io.Fit]] = []
    # The phases and what remains of the migration span have a line; what no
    # phase names has no column to fit.
    for at, sweep in enumerate(sweeps):
        if len(sweep.by_size) < 2:
            continue
        for band in active_phases[:-1]:
            points = []
            for size, rows in sorted(sweep.by_size.items()):
                value = io.median(_band_values(runs.take(rows), band))
                if value is not None:
                    points.append((float(size), value))
            fit = io.fit_line(points)
            if fit is not None:
                fits.append((at, band, fit))
    if not fits:
        return Skipped(
            letter,
            slug,
            shows,
            _one_size_only(runs) if not sweeps else (
                "no group of blocks differs by the size of its committee alone over two sizes"
            ),
        )
    used = sorted({at for at, _, _ in fits})
    count = len(used)
    pitch = 0.8 / count
    # A row for each band a line was fitted through, in the order of a stack.
    bands = [
        band
        for band in active_phases[:-1]
        if any(fitted is band for _, fitted, _ in fits)
    ]
    ends = [fit.fixed_interval or (fit.fixed, fit.fixed) for _, _, fit in fits]
    ends += [fit.per_member_interval or (fit.per_member, fit.per_member) for _, _, fit in fits]
    low = min([0.0] + [end[0] for end in ends])
    high = max([0.0] + [end[1] for end in ends])
    room = 0.06 * (high - low if high > low else 1.0)
    header = (
        "ledger",
        "level",
        "contracts",
        "holdersPerContract",
        "keys",
        "phase",
        "fixedMs",
        "fixedLowMs",
        "fixedHighMs",
        "perMemberMs",
        "perMemberLowMs",
        "perMemberHighMs",
        "sizes",
    )
    data: list[tuple] = []
    for at, band, fit in fits:
        sweep = sweeps[at]
        where = (sweep.ledger, sweep.level, sweep.contracts, sweep.holders, sweep.keys)
        data.append(
            (
                *where,
                band.key,
                fit.fixed,
                *_none(fit.fixed_interval),
                fit.per_member,
                *_none(fit.per_member_interval),
                fit.sizes,
            )
        )

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        # The line of zero: a fixed cost can be negative, as a line through
        # few sizes gives it.
        axes.axvline(0.0, color="#8c8c8c", linestyle="--", linewidth=0.6, zorder=0)
        for at, band, fit in fits:
            sweep = sweeps[at]
            line = _ledger_line(palette, sweep.ledger)
            centre = bands.index(band) + _offset(count, used.index(at))
            terms = (
                (fit.fixed, fit.fixed_interval, "o", -1),
                (fit.per_member, fit.per_member_interval, "D", 1),
            )
            for value, interval, marker, side in terms:
                # The fixed cost of a phase stands above the line of its
                # row, and its cost per member under it.
                y = centre + side * pitch * 0.22
                if interval is not None:
                    axes.errorbar(
                        [value],
                        [y],
                        xerr=[[value - interval[0]], [interval[1] - value]],
                        color=band.colour,
                        linestyle=line,
                        elinewidth=0.7,
                        capthick=0.7,
                        zorder=3,
                    )
                axes.plot(
                    [value],
                    [y],
                    marker=marker,
                    linestyle="none",
                    color=band.colour,
                    markeredgecolor=style.EDGE,
                    markeredgewidth=0.4,
                    markersize=3.2,
                    zorder=4,
                )
        axes.set_yticks(range(len(bands)), [band.label for band in bands])
        axes.set_ylim(len(bands) - 0.5, -0.5)
        axes.set_xlim(low - room, high + room)
        # Round ticks as dense as nine of them, and their labels at the
        # smallest round step at which they lie side by side without
        # touching; a tick between two labels carries none. On an axis of a
        # few thousand milliseconds: a tick every 500 and a label every
        # 1,000.
        least, most = axes.get_xlim()
        step = _labelled(axes, _round_up((most - least) / 9.0))
        axes.xaxis.set_major_locator(MultipleLocator(step))
        axes.xaxis.set_minor_locator(MultipleLocator(step / 2.0))
        axes.xaxis.set_major_formatter(FuncFormatter(tick_text))
        _upright(axes)
        # Two units on one axis, each on a line of the label: on one line,
        # the label would pass the edge of the frame.
        axes.set_xlabel("Fixed cost (ms),\nper member (ms / member)", linespacing=1.25)
        return [_mark("fixed cost", "o", style.EDGE), _mark("cost per member", "D", style.EDGE)]

    fitted = [sweep for sweep in sweeps if len(sweep.by_size) > 1]
    return Prepared(
        letter,
        slug,
        shows,
        sum(
            io.cell_count(runs.take(rows))
            for sweep in fitted
            for rows in sweep.by_size.values()
        ),
        sum(len(rows) for sweep in fitted for rows in sweep.by_size.values()),
        header,
        data,
        CORNERS,
        None,
        draw,
    )


def cost(tables: io.Tables, palette: style.Palette) -> Frame:
    """The frame of the cost, in six panels: (a) the latency of each phase stacked against the entries on EVM–Fabric; (b) the same on EVM–EVM, with the baseline; (c) the entries per second by ledger pair; (d) the gas per entry on EVM–EVM; (e) the latency against the committee; (f) the fixed cost and the cost per member of each phase."""
    notes: list[str] = []
    runs = None if tables.runs is None else io.measured(tables.runs)
    asset = _asset_runs(runs, notes)
    committee = None if asset is None else io.sweep_committee(asset)
    sweep = None if committee is None else io.select(asset, committee=committee)
    sizes: list[float] = []
    levels: list[str] = []
    ledgers: list[str] = []
    if sweep is not None:
        entries = io.entries(sweep)
        counted = np.isfinite(entries) & (entries > 0)
        sizes = sorted(float(value) for value in np.unique(entries[counted]))
        levels = _ordered(style.LEVEL_ORDER, set(io.levels(sweep)[counted]))
        ledgers = _ledgers_in(sweep)
    phase_runs = _observed_phases(asset, notes)
    sweeps = _committee_sweeps(phase_runs) if phase_runs is not None else []
    notes.append("Closure is the signed closure publication; Prepare is the prepare round; "
                 "Verification sums members’ pre-approval checks, not the offline judge. "
                 "The overlapping approval round is not stacked. Gas bands exclude deployment.")
    panels = (
        _latency(phase_runs, palette, "a", "evm-fabric", committee, sizes, levels),
        _latency(phase_runs, palette, "b", "evm-evm", committee, sizes, levels),
        _throughput(asset, palette, "c", committee, sizes),
        _gas(asset, palette, "d", committee, levels, sizes, notes),
        _committee(sweeps, phase_runs, palette, "e"),
        _committee_cost(sweeps, phase_runs, palette, "f", notes),
    )
    # The legend of the frame, a titled group for the handles that read
    # together. The baseline of the single operator and the latency per
    # member are named in one group: neither panel leaves room for a legend
    # of its own, and each has a second axis or a line of its own.
    groups: list[Group] = []
    if any(isinstance(panel, Prepared) for panel in (panels[0], panels[1], panels[4])):
        groups.append(("Phase", [_band_handle(band) for band in _active_phases(phase_runs)]))
        groups.append(
            (
                "Granularity",
                [
                    _swatch(_level_colour(palette, level), style.LEVEL_LABEL.get(level, level))
                    for level in levels
                ],
            )
        )
    if isinstance(panels[3], Prepared):
        groups.append(
            (
                "Entry point",
                [
                    _band_handle(band)
                    for band in style.ENTRY_POINTS
                    if band.key in ("prepare", "claim")
                ],
            )
        )
    if len(ledgers) > 1:
        groups.append(("Ledger", [_ledger_handle(palette, ledger) for ledger in ledgers]))
    fitted: list[Artist] = []
    if isinstance(panels[1], Prepared) and any(row[1] == "baseline" for row in panels[1].rows):
        fitted.append(
            _line(palette.baseline, line="-.", edge="white", size=BASELINE_MARK)
        )
    if isinstance(panels[4], Prepared):
        fitted.append(_line(style.PER_MEMBER))
    # The whiskers over the stacks and the bars through the costs of a
    # committee are the 95 percent intervals of the medians and of the
    # figures of the lines. The legend of the frame names them: the panel of
    # the costs has room for a legend of its two markers alone, and a marker
    # with no bar is one whose line rests on two sizes.
    if any(isinstance(panels[at], Prepared) for at in (0, 1, 4, 5)):
        fitted.append(_interval())
    if fitted:
        groups.append(("Fitted", fitted))
    return _assemble(
        "cost", panels, notes, grid=((0, 1, 2), (3, 4, 5)), legend_groups=groups
    )


# ---- The exit frame -------------------------------------------------------------


# The two functions of the verifier stand this far apart on the axis of the
# entries, in decades, that their markers do not meet.
DODGE = 0.07


def _stats_by_ledger(
    rows: io.Table, columns: Mapping[str, str]
) -> dict[tuple[str, str, float], tuple[io.Stat, int]]:
    """For each ledger, name and number of entries, the statistics of a column over the runs at it, and the blocks they come from."""
    found: dict[tuple[str, str, float], tuple[io.Stat, int]] = {}
    sizes = io.entries(rows)
    for (ledger, size), group in io.groups(
        rows, {"ledger": rows_ledgers(rows), "entries": sizes}
    ):
        if size is None:
            continue
        table = rows.take(group)
        for name, column in columns.items():
            stat = io.stats(table.numbers(column))
            if stat is not None:
                found[(str(ledger), name, float(size))] = (stat, io.cell_count(table))
    return found


def _log_points(
    found: dict[tuple[str, str, float], tuple[io.Stat, int]]
) -> tuple[dict[str, list[tuple[float, io.Stat]]], list[float]]:
    """The statistics of a panel on a logarithmic axis, by ledger: a point whose median is not positive is left out, as the axis holds no zero. Returns the points and the numbers of entries left without one."""
    held: dict[str, list[tuple[float, io.Stat]]] = {}
    missing = []
    for (ledger, name, size), (stat, _) in sorted(found.items()):
        if stat.median > 0 and math.isfinite(stat.median):
            held.setdefault((ledger, name), []).append((size, stat))
        else:
            missing.append(size)
    return held, sorted(set(missing))


def _verifier_time(
    runs: io.Table | None,
    palette: style.Palette,
    letter: str,
    committee: tuple[int, int] | None,
) -> Prepared | Skipped:
    """The panel of the time of the verifier against the entries: at verification and at blame, the median over the runs of the default level at each number of entries, by ledger, with the interval of that median."""
    slug = "verifier-time"
    level = style.DEFAULT_LEVEL
    shows = (
        "the time of the verifier, at verification and at blame, against the "
        f"number of entries, at the {style.LEVEL_LABEL[level]} level"
    )
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing(
        runs, ("keys", "contracts", "ledger", *io.VERIFIER_COLUMNS.values())
    )
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    rows = io.select(runs, level=level, committee=committee)
    if not len(rows):
        return Skipped(
            letter,
            slug,
            shows,
            f"no committed run without a fault at the {style.LEVEL_LABEL[level]} level",
        )
    found = _stats_by_ledger(rows, io.VERIFIER_COLUMNS)
    if not found:
        return Skipped(letter, slug, shows, "no run holds the time of the verifier")
    held, without = _log_points(found)
    ledgers = _ordered(style.LEDGER_ORDER, [ledger for ledger, _ in held])
    sizes = sorted({size for points in held.values() for size, _ in points})
    short = sorted({size for (_, _, size), (stat, _) in found.items() if stat.count < 6})
    partial = "; ".join(
        part
        for part in (
            None if not short else "fewer than six runs at " + _join(short) + " entries",
            None if not without else _left_out(without),
        )
        if part
    ) or None
    header = (
        "ledger",
        "level",
        "entries",
        "blocks",
        "runs",
        "series",
        "ms",
        "low",
        "high",
        "cv",
    )
    data = [
        (
            ledger,
            level,
            size,
            cells,
            stat.count,
            name,
            stat.median,
            stat.low,
            stat.high,
            stat.cv,
        )
        for (ledger, name, size), (stat, cells) in sorted(found.items())
    ]

    def draw(axes: plt.Axes, headroom: float = 1.0) -> list[Artist]:
        _letter(axes, letter)
        for ledger in ledgers:
            for band, name, step in (
                (style.VERIFICATION, "verification", -1),
                (style.BLAME, "blame", 1),
            ):
                points = held.get((ledger, name))
                if not points:
                    continue
                stats = [stat for _, stat in points]
                axes.errorbar(
                    [size * 10 ** (step * DODGE) for size, _ in points],
                    [stat.median for stat in stats],
                    yerr=_spread(stats),
                    color=band.colour,
                    linestyle=_ledger_line(palette, ledger),
                    linewidth=_ledger_width(palette, ledger),
                    marker=band.marker,
                    markeredgecolor=style.EDGE,
                    markeredgewidth=0.4,
                    capsize=1.6,
                    elinewidth=0.6,
                    capthick=0.6,
                    zorder=3,
                )
        _entries_axis(axes, sizes, (0.3, 0.3))
        _log_axis(
            axes, _ends(held.values()), "Time of the verifier (ms)", headroom=headroom
        )
        # The two functions of the verifier take the deep purple and the gold
        # of their own, not the colours the ledger lines take in the frame:
        # the legend of the panel names them, and the legend of the frame
        # does not.
        return [_line(style.VERIFICATION), _line(style.BLAME)]

    return Prepared(
        letter,
        slug,
        shows,
        io.cell_count(rows),
        len(rows),
        header,
        data,
        CORNERS,
        partial,
        draw,
        inside=True,
    )


def _spread(stats: Sequence[io.Stat]) -> np.ndarray:
    """The interval of each statistic as the two arms of an error bar, and no arm where there is no interval."""
    return np.array(
        [
            [
                np.nan if stat.low is None else stat.median - stat.low
                for stat in stats
            ],
            [
                np.nan if stat.high is None else stat.high - stat.median
                for stat in stats
            ],
        ]
    )


def _ends(points: Iterable[Sequence[tuple[float, io.Stat]]]) -> list[float]:
    """The medians and the ends of the intervals of the statistics of points, for the limits of an axis."""
    values = []
    for line in points:
        for _, stat in line:
            values.append(stat.median)
            values += [end for end in (stat.low, stat.high) if end is not None]
    return values


def _artifact_sizes(
    runs: io.Table | None,
    palette: style.Palette,
    letter: str,
    committee: tuple[int, int] | None,
) -> Prepared | Skipped:
    """The panel of the size of what a run leaves behind against the entries: the accepted views as JSON, the inclusion proof of an entry, and the evidence bundle the verifier reads, at the default level, by ledger."""
    slug = "artifact-sizes"
    level = style.DEFAULT_LEVEL
    shows = (
        "the size of the accepted views, of the proofs and of the evidence bundle "
        f"against the number of entries, at the {style.LEVEL_LABEL[level]} level"
    )
    columns = {band.key: band.columns[0] for band in style.ARTIFACTS}
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing(
        runs, ("keys", "contracts", "ledger", *columns.values())
    )
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    rows = io.select(runs, level=level, committee=committee)
    if not len(rows):
        return Skipped(
            letter,
            slug,
            shows,
            f"no committed run without a fault at the {style.LEVEL_LABEL[level]} level",
        )
    found = _stats_by_ledger(rows, columns)
    if not found:
        return Skipped(
            letter,
            slug,
            shows,
            "no run holds the size of a view, of a proof or of the evidence bundle",
        )
    held, without = _log_points(found)
    ledgers = _ordered(style.LEDGER_ORDER, [ledger for ledger, _ in held])
    sizes = sorted({size for points in held.values() for size, _ in points})
    short = sorted({size for (_, _, size), (stat, _) in found.items() if stat.count < 6})
    partial = "; ".join(
        part
        for part in (
            None if not short else "fewer than six runs at " + _join(short) + " entries",
            None if not without else _left_out(without),
        )
        if part
    ) or None
    header = (
        "ledger",
        "level",
        "entries",
        "blocks",
        "runs",
        "series",
        "bytes",
        "low",
        "high",
        "cv",
    )
    data = [
        (
            ledger,
            level,
            size,
            cells,
            stat.count,
            name,
            stat.median,
            stat.low,
            stat.high,
            stat.cv,
        )
        for (ledger, name, size), (stat, cells) in sorted(found.items())
    ]

    def draw(axes: plt.Axes, headroom: float = 1.0) -> list[Artist]:
        _letter(axes, letter)
        for ledger in ledgers:
            for band in style.ARTIFACTS:
                points = held.get((ledger, band.key))
                if not points:
                    continue
                stats = [stat for _, stat in points]
                axes.errorbar(
                    [size for size, _ in points],
                    [stat.median for stat in stats],
                    yerr=_spread(stats),
                    color=band.colour,
                    linestyle=_ledger_line(palette, ledger),
                    linewidth=_ledger_width(palette, ledger),
                    marker=band.marker,
                    markeredgecolor=style.EDGE,
                    markeredgewidth=0.4,
                    capsize=1.6,
                    elinewidth=0.6,
                    capthick=0.6,
                    zorder=3,
                )
        _entries_axis(axes, sizes, (0.25, 0.25))
        _log_axis(axes, _ends(held.values()), "Size (bytes)", headroom=headroom)
        # The artifacts take the deep purple, the gold and the mauve of their
        # own, not the ones the verifier is timed in beside this panel: the
        # legend of the panel names them, and the legend of the frame does
        # not.
        return [
            _line(band)
            for band in style.ARTIFACTS
            if any(key == band.key for _, key in held)
        ]

    return Prepared(
        letter,
        slug,
        shows,
        io.cell_count(rows),
        len(rows),
        header,
        data,
        CORNERS,
        partial,
        draw,
        inside=True,
    )


# The columns of the exit table the exit panel reads: what names a row, and
# the numbers it draws.
_EXIT_TEXT = ("ledger", "fault", "level", "prescribed")
_EXIT_NUMBERS = (
    "faultyMembers",
    "waitSeconds",
    "committeeSize",
    "runs",
    "committedRuns",
    "abortedRuns",
    "outcomeAsPrescribedRuns",
    "detectedRuns",
    "detectionMsMedian",
    "detectionMsLow",
    "detectionMsHigh",
    "exitMsMedian",
    "exitMsLow",
    "exitMsHigh",
)
_EXIT_COLUMNS = _EXIT_TEXT + _EXIT_NUMBERS

# A line of the exit table takes this many points, and the axis under the
# lines, its label and the letter of the panel take these; the line over the
# lines that names the columns takes a line.
ROW_POINTS = 11.0
AXIS_POINTS = 60.0

# The share of the width of a column of times that the band of what never
# happened takes at its left, where a block holds no time because the
# verifier was never called; and the room between two columns, as a share
# of the width of a column.
NEVER_SHARE = 0.075
COLUMN_GAP = 0.08

# The air kept at each end of the times of a column, as a share of the width
# of the column: the outcome at the greatest time and its ring stand whole
# inside the frame of the times.
TIME_SIDE = 0.04

# Two marks of a row, the open circle of the time to see the fault and the
# marker of the outcome, stand at least this much air apart between their
# edges. Where they would stand nearer along the times, the circle is lifted
# over its row by the distance along the times that would have kept them
# apart, and never moved along the times: the reader learns one sign for it.
# A red ring is wider than the marker it rings, and lifts the circle higher.
TOUCH = 1.0

# A rule stands over the first row of a violation, and over the first row of
# the table under the names of the columns, this share of a row above it: the
# circle lifted over a first row stands under the rule.
RULE_ABOVE = 0.68

# The room between the names of the violations and the frame of the times,
# in points.
NAME_PAD = 5.0


class ExitRow(NamedTuple):
    """A block that ran with a fault, as the exit panel draws it: its committee, its ledger, what the catalogue prescribes, the outcome of its runs, and the time at which they saw the fault and reached the outcome."""

    ledger: str
    fault: str
    faulty: float
    wait: float
    size: float
    level: str
    prescribed: str
    outcome: str
    runs: int
    as_prescribed: int
    detected: int
    detection: io.Stat
    exit: io.Stat


def _exit_rows(table: io.Table) -> list[ExitRow]:
    """The blocks of the exit table as rows, in the order of the catalogue of the violations, then by committee, by the members at fault, by the wait and by ledger."""
    numbers = {column: table.numbers(column) for column in _EXIT_NUMBERS}
    faults = table.texts("fault")
    ledgers = table.texts("ledger")
    levels = [text or style.DEFAULT_LEVEL for text in table.texts("level")]
    prescribed = table.texts("prescribed")
    rows = []
    for at in range(len(table)):
        runs = numbers["runs"][at]
        if not runs > 0:
            continue
        committed, aborted = numbers["committedRuns"][at], numbers["abortedRuns"][at]
        if committed == runs:
            outcome = style.COMMITTED
        elif aborted == runs:
            outcome = style.ABORTED
        else:
            outcome = "mixed"
        rows.append(
            ExitRow(
                str(ledgers[at]),
                str(faults[at]),
                numbers["faultyMembers"][at],
                numbers["waitSeconds"][at],
                numbers["committeeSize"][at],
                str(levels[at]),
                str(prescribed[at]),
                outcome,
                int(runs),
                int(numbers["outcomeAsPrescribedRuns"][at]),
                int(numbers["detectedRuns"][at]),
                _exit_stat(numbers, "detection", at, runs),
                _exit_stat(numbers, "exit", at, runs),
            )
        )
    return sorted(
        rows,
        key=lambda row: (
            _rank(style.FAULT_ORDER, row.fault),
            row.size,
            row.faulty,
            row.wait,
            _rank(style.LEVEL_ORDER, row.level),
            _rank(style.LEDGER_ORDER, row.ledger),
        ),
    )


def _exit_stat(numbers: Mapping[str, np.ndarray], name: str, at: int, runs: float) -> io.Stat:
    """The time of an event over the runs of a block, with its interval and obtained confidence where the table holds them."""
    median = numbers[f"{name}MsMedian"][at]
    low, high = numbers[f"{name}MsLow"][at], numbers[f"{name}MsHigh"][at]
    conf_col = f"{name}MsConfidence"
    cov = numbers[conf_col][at] if conf_col in numbers else math.nan
    return io.Stat(
        median,
        None if math.isnan(low) else float(low),
        None if math.isnan(high) else float(high),
        int(runs),
        None,
        None if math.isnan(cov) else float(cov),
    )


def _exit_columns(rows: Sequence[ExitRow]) -> list[tuple[float, float]]:
    """The configurations of the committee the rows hold, from the left of the table: by the size of the committee, then by the members at fault."""
    return sorted({(row.size, row.faulty) for row in rows})


def _exit_name(column: tuple[float, float]) -> str:
    """The name of a column over it: the size of its committee and the members at fault in it."""
    size, faulty = column
    members = "member" if size == 1 else "members"
    return f"{tick_text(size)} {members}, {tick_text(faulty)} at fault"


def _exit_line(row: ExitRow) -> tuple[str, str, float]:
    """The line of the table a block stands on: its violation, its level and its wait, nought where there is none."""
    return (row.fault, row.level, row.wait if row.wait > 0 else 0.0)


def _exit_lines(rows: Sequence[ExitRow]) -> list[tuple[str, str, float]]:
    """A line for each violation, level and wait the rows hold, from the top: the violations in the order of the catalogue, a line for each level where the table holds several, and under a violation its line without a wait, then one for each wait from the shortest. A line is (violation, level, wait), the wait nought where there is none. A violation every row of which waits has a line of its own for its name over its rows, of wait -1: no block stands on it."""
    held = {_exit_line(row) for row in rows}
    for fault in {line[0] for line in held}:
        of = [line for line in held if line[0] == fault]
        if all(line[2] > 0 for line in of):
            first = min(of, key=lambda line: _rank(style.LEVEL_ORDER, line[1]))
            held.add((fault, first[1], -1.0))
    return sorted(
        held,
        key=lambda line: (
            _rank(style.FAULT_ORDER, line[0]),
            _rank(style.LEVEL_ORDER, line[1]),
            line[2],
        ),
    )


def _exit_caption(line: tuple[str, str, float], several: bool) -> str:
    """What a line of the table says under the name of its violation: its wait, and its level where the table holds several."""
    _, level, wait = line
    said = []
    if wait > 0:
        said.append(f"wait {tick_text(wait)} s")
    if several:
        said.append(style.LEVEL_LABEL.get(level, level))
    return ", ".join(said)


def _exit_table(
    table: io.Table | None, palette: style.Palette, letter: str
) -> Prepared | Skipped:
    """The exit table as a plot: a row for each violation, and under it a row for each of its waits; a column for each configuration of the committee, named over it by the size of the committee and the members at fault. In the column of its configuration, on the row of its violation, a block runs from the time at which its runs saw the fault to that at which they reached the outcome, each with its interval, and the outcome is told by its colour and its marker.

    A block whose runs did not all end as the catalogue prescribes carries
    a red ring, and one whose runs did not all see the fault, a red mark at
    the time of the fault. What the catalogue prescribes for a fault is read
    as text alone: the outcome of a block is what its runs did. A block whose
    verifier was never called holds no time; its outcome stands in the band
    at the left of the column, named never, and no line leads to it. Where
    the open circle of the time to see the fault, on its row, would touch the
    marker of the outcome, it stands lifted over its row and never moved
    along the times: the reader learns one sign for it.

    The legend of the panel stands in the legend of the frame: the columns
    of times leave no corner of the panel free for it.
    """
    slug = "exit-table"
    shows = (
        "every violation by committee, one row to a violation and one column to a "
        "configuration of it (the size of the committee and the members at fault), "
        "the rows of the waits of a violation under it: the time to see the fault "
        "and the time to the outcome of the runs of each block, with their "
        "intervals, the outcome told by its colour and its marker"
    )
    if table is None:
        return Skipped(letter, slug, shows, "no table of the exit (csv/exit.csv)")
    missing = _first_missing(table, _EXIT_COLUMNS)
    if missing is not None:
        return Skipped(letter, slug, shows, f"exit.csv has no column {missing}")
    rows = _exit_rows(table)
    if not rows:
        return Skipped(letter, slug, shows, "no block ran with a fault")
    levels = _ordered(style.LEVEL_ORDER, {row.level for row in rows})
    columns = _exit_columns(rows)
    lines = _exit_lines(rows)
    # Where each block stands: its line in the table, and the column of its
    # configuration.
    at_line = {line: at for at, line in enumerate(lines)}
    stands = [
        (at_line[_exit_line(row)], columns.index((row.size, row.faulty)))
        for row in rows
    ]
    timed = [
        at
        for at, row in enumerate(rows)
        if row.exit.median > 0 and math.isfinite(row.exit.median)
    ]
    untimed = [at for at in range(len(rows)) if at not in timed]
    drawn = [rows[at] for at in timed]
    if not drawn:
        return Skipped(letter, slug, shows, "no block holds a time to the outcome")
    header = (
        "ledger",
        "fault",
        "committeeSize",
        "faultyMembers",
        "waitSeconds",
        "level",
        "prescribed",
        "outcome",
        "runs",
        "outcomeAsPrescribedRuns",
        "detectedRuns",
        "detectionMs",
        "detectionMsLow",
        "detectionMsHigh",
        "exitMs",
        "exitMsLow",
        "exitMsHigh",
    )
    data = [
        (
            row.ledger,
            row.fault,
            row.size,
            row.faulty,
            row.wait,
            row.level,
            row.prescribed,
            row.outcome,
            row.runs,
            row.as_prescribed,
            row.detected,
            row.detection.median,
            row.detection.low,
            row.detection.high,
            row.exit.median,
            row.exit.low,
            row.exit.high,
        )
        for row in rows
    ]
    height = (AXIS_POINTS + ROW_POINTS * (len(lines) + 1)) / 72.0

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        figure = axes.figure
        count = len(lines)
        # A row is as high as the frame gives it; where many rows share
        # the frame, the names shrink to the row.
        room = (
            figure.get_figheight() * 72.0 - AXIS_POINTS - 144.0 * style.EDGE_INCHES
        ) / (count + 1)
        size = min(7.0, room / 1.45)
        values = _ends([[(row.exit.median, row.exit) for row in drawn]])
        values += [
            value
            for row in drawn
            for value in (row.detection.median, row.detection.low, row.detection.high)
            if value is not None and value > 0
        ]
        bottom = math.log10(min(values))
        top = math.log10(max(values))
        # A block whose verifier was never called holds no time: its outcome
        # stands in the band of what never happened, at the left of every
        # column, under the name of the band, and a dotted rule parts the
        # band from the times.
        band = NEVER_SHARE if untimed else 0.0

        def time(value: float) -> float:
            """The place of a time in its column, as a share of the width of the column: its logarithm, from the band of what never happened to the edge of the column, with air at each end for the marks."""
            span = 1.0 - band - 2.0 * TIME_SIDE
            return band + TIME_SIDE + (math.log10(value) - bottom) / (top - bottom) * span

        def place(column: int, share: float) -> float:
            """A share of the width of a column of the table, where it stands on the abscissa."""
            return column * (1.0 + COLUMN_GAP) + share

        def arms(middle: float, stat: io.Stat) -> list[list[float]]:
            """The two arms of the interval of a statistic on the abscissa, as an error bar takes them: from the place of its median to that of each end of the interval, in the column. An end that is not positive is not on the logarithmic axis, and gives no arm."""
            return [
                [
                    middle - time(stat.low)
                    if stat.low is not None and stat.low > 0
                    else 0.0
                ],
                [
                    time(stat.high) - middle
                    if stat.high is not None and stat.high > 0
                    else 0.0
                ],
            ]

        # The abscissa is the axis of the times as many times over as there
        # are columns, all alike: the lines of the table run through them.
        axes.set_ylim(count - 0.5, -1.5)
        axes.set_yticks([])
        axes.set_xlim(0.0, place(len(columns) - 1, 1.0))
        axes.autoscale(axis="x", enable=False)
        powers = [
            10.0**power
            for power in range(math.floor(bottom), math.ceil(top) + 1)
            if bottom <= power <= top
        ]
        minors = [
            multiple * 10.0**power
            for power in range(math.floor(bottom), math.ceil(top))
            for multiple in range(2, 10)
            if bottom <= power + math.log10(multiple) <= top
        ]
        ticks: list[float] = []
        marks: list[str] = []
        for column in range(len(columns)):
            if untimed:
                ticks.append(place(column, band / 2.0))
                marks.append("never")
            ticks += [place(column, time(power)) for power in powers]
            marks += [log_text(power) for power in powers]
        axes.set_xticks(ticks, marks)
        axes.xaxis.set_minor_locator(
            FixedLocator(
                [
                    place(column, time(value))
                    for column in range(len(columns))
                    for value in minors
                ]
            )
        )
        # The names of the violations stand in a column of their own at the
        # left of the frame of the times, in bold, on the first row of each
        # violation; under a name, the wait of each of the rows under it.
        beside = blended_transform_factory(
            axes.transAxes
            + ScaledTranslation(-NAME_PAD / 72.0, 0.0, figure.dpi_scale_trans),
            axes.transData,
        )
        first: dict[str, int] = {}
        for at, line in enumerate(lines):
            first.setdefault(line[0], at)
        for at, line in enumerate(lines):
            if first[line[0]] == at:
                axes.text(
                    0.0,
                    at,
                    line[0],
                    transform=beside,
                    ha="right",
                    va="center",
                    fontsize=size,
                    fontweight="bold",
                )
                continue
            said = _exit_caption(line, len(levels) > 1)
            if said:
                axes.text(
                    0.0, at, said, transform=beside, ha="right", va="center", fontsize=size
                )
        # Over each column its name; a rule under the names of the columns,
        # and a rule between two violations.
        for column, hold in enumerate(columns):
            axes.text(
                place(column, 0.5),
                -1,
                _exit_name(hold),
                ha="center",
                va="center",
                fontsize=size,
            )
        for at in (0, *(at for at in first.values() if at > 0)):
            axes.axhline(
                at - RULE_ABOVE, color=style.LEGEND_EDGE, linewidth=0.6, zorder=0
            )
        for column in range(len(columns)):
            axes.plot(
                [place(column, band)] * 2,
                [count - 0.5, -0.5],
                color=style.LEGEND_EDGE,
                linestyle=":",
                linewidth=0.6,
                zorder=0,
            )
        # The labels of the ticks stand upright where, lying flat, two of
        # them would read as one, as they do in a narrow column.
        _apart(axes, ticks)
        # On two lines where, on one, the label would pass the edges of the axes.
        renderer = figure.canvas.get_renderer()
        label = "Time since the fault arrived (ms), log scale"
        width = renderer.get_text_width_height_descent(
            label, FontProperties(size=style.STYLE["axes.labelsize"]), ismath=False
        )[0]
        if width > axes.get_window_extent(renderer).width:
            label = "Time since the fault arrived (ms),\nlog scale"
        axes.set_xlabel(label, linespacing=1.25)
        # How wide a decade of the times stands on the frame as laid out,
        # and how high a point stands on the axis of the rows.
        least = min(values)
        start, end = (
            axes.transData.transform((place(0, time(value)), 0.0))[0]
            for value in (least, least * 10.0)
        )
        decade = (end - start) * 72.0 / figure.dpi
        # How high a point stands on the axis of the rows.
        step = figure.dpi / 72.0 / (axes.get_window_extent().height / (count + 1))

        def land(x: float, at: int, row: ExitRow, colour: str, marker: str) -> None:
            """The outcome of the runs of a block where they reached it, on the row of the block, and a red ring where they did not all end as prescribed."""
            axes.plot(
                [x],
                [at],
                marker=marker,
                color=colour,
                markeredgecolor=style.EDGE,
                markeredgewidth=0.4,
                markersize=3.8,
                linestyle="none",
                zorder=6,
            )
            if row.as_prescribed < row.runs:
                axes.plot(
                    [x],
                    [at],
                    marker=marker,
                    color=style.RED,
                    markerfacecolor="none",
                    markeredgecolor=style.RED,
                    markeredgewidth=0.6,
                    markersize=5.6,
                    linestyle="none",
                    zorder=8,
                )

        for row, (at, column) in zip(rows, stands):
            colour, marker = style.OUTCOME_STYLE.get(row.outcome, ("#7f7f7f", "o"))
            if not (row.exit.median > 0 and math.isfinite(row.exit.median)):
                # No time and no line: the outcome alone, at never.
                land(place(column, band / 2.0), at, row, colour, marker)
                continue
            end = place(column, time(row.exit.median))
            seen = row.detection.median > 0 and math.isfinite(row.detection.median)
            if seen:
                # Where the fault is seen as the run ends, the open circle
                # would stand over the marker of the outcome, or over its
                # red ring: it is lifted over the row, and never moved along
                # the times.
                lift = 0.0
                reach = 1.6 + (2.8 if row.as_prescribed < row.runs else 1.9) + TOUCH
                apart = abs(math.log10(row.exit.median / row.detection.median))
                if apart * decade < reach:
                    lift = reach * step
                edge = style.RED if row.detected < row.runs else style.EDGE
                start = place(column, time(row.detection.median))
                axes.plot(
                    [start, end],
                    [at - lift, at],
                    color=colour,
                    linestyle=_ledger_line(palette, row.ledger),
                    linewidth=0.9,
                    zorder=3,
                )
                if row.detection.low is not None and row.detection.high is not None:
                    axes.errorbar(
                        [start],
                        [at - lift],
                        xerr=arms(time(row.detection.median), row.detection),
                        color=edge,
                        linestyle="none",
                        capsize=1.6,
                        elinewidth=0.6,
                        capthick=0.6,
                        zorder=4,
                    )
                axes.plot(
                    [start],
                    [at - lift],
                    marker="o",
                    markerfacecolor="white",
                    markeredgecolor=edge,
                    markeredgewidth=0.6,
                    markersize=3.2,
                    linestyle="none",
                    zorder=7,
                )
            if row.exit.low is not None and row.exit.high is not None:
                axes.errorbar(
                    [end],
                    [at],
                    xerr=arms(time(row.exit.median), row.exit),
                    color=colour,
                    linestyle="none",
                    capsize=1.6,
                    elinewidth=0.6,
                    capthick=0.6,
                    zorder=4,
                )
            land(end, at, row, colour, marker)
        handles = [
            _mark(outcome, marker, colour)
            for outcome, (colour, marker) in style.OUTCOME_STYLE.items()
            if any(row.outcome == outcome for row in rows)
        ]
        handles.append(_mark("time to see the fault", "o", style.EDGE, face="white"))
        if any(row.as_prescribed < row.runs or row.detected < row.runs for row in rows):
            handles.append(_mark("not as prescribed", "o", style.RED, face="none"))
        return handles

    return Prepared(
        letter,
        slug,
        shows,
        len(rows),
        sum(row.runs for row in rows),
        header,
        data,
        CORNERS,
        None if not untimed else (
            f"no time to the outcome in {_many(len(untimed), 'block')}: the verifier "
            "was never called there, and the outcome stands at never"
        ),
        draw,
        height,
        False,
        True,
    )


def exit(tables: io.Tables, palette: style.Palette) -> Frame:
    """The frame of the exit, in three panels: (a) the time of the verifier, at verification and at blame, against the entries; (b) the size of the views, of the proofs and of the evidence bundle; (c) the exit of every violation by configuration of the committee, the time to see the fault and the time to the outcome. (a) stands over (b) at the left of the frame, and (c) fills its right beside them: a row to a violation and a column to a configuration."""
    notes: list[str] = []
    runs = None if tables.runs is None else io.measured(tables.runs)
    asset = _asset_runs(runs, notes)
    committee = None if asset is None else io.sweep_committee(asset)
    panels = (
        _verifier_time(asset, palette, "a", committee),
        _artifact_sizes(asset, palette, "b", committee),
        _exit_table(tables.exit, palette, "c"),
    )
    ledgers = (
        _ledgers_in(io.select(asset, level=style.DEFAULT_LEVEL))
        if asset is not None
        else []
    )
    # The legend of the frame holds the line styles of the ledgers, and the
    # marks of the exit table, whose columns leave it no corner: the other
    # panels name their own series beside themselves, since the deep purple
    # is the verification in one and the view in another.
    groups: list[Group] = []
    if len(ledgers) > 1:
        groups.append((None, [_ledger_handle(palette, ledger) for ledger in ledgers]))
    return _assemble(
        "exit",
        panels,
        notes,
        grid=((0, 2), (1, 2)),
        width_ratios=(1.0, 2.6),
        legend_groups=groups,
    )


# ---- The appendix frame ---------------------------------------------------------


# The methods of the escrow by which a run stages its entries.
STAGING_METHODS = (
    "storeBatch",
    "stage",
    "stageBatch",
    "StoreBatch",
    "Stage",
    "StageBatch",
)

# A duration that spans this many times from the least to the greatest is
# read on a logarithmic axis.
LOG_SPAN = 20.0

# The room to the right of the marker of a duration at which the diamond of
# the gas of a staging transaction stands, in ledgers of the abscissa: the
# two take the colour of their level, and each is read on its own interval.
GAS_OFFSET = 0.1


def _per_run(
    calls: io.Table, runs: io.Table, column: str
) -> dict[tuple[str, str], list[float]]:
    """For each ledger and level, the values of a column of a table of calls or of receipts: the median over the rows of a run, one per measured run."""

    where = {
        str(name): (str(ledger), str(level))
        for name, ledger, level in zip(
            runs.texts("run"), rows_ledgers(runs), io.levels(runs)
        )
    }
    held: dict[str, list[float]] = {}
    for name, value in zip(calls.texts("run"), calls.numbers(column)):
        if math.isfinite(value):
            held.setdefault(str(name), []).append(value)
    found: dict[tuple[str, str], list[float]] = {}
    for name, values in held.items():
        place = where.get(name)
        if place is not None:
            found.setdefault(place, []).append(io.median(values) or 0.0)
    return found


def _staging_call(
    tables: io.Tables, runs: io.Table | None, palette: style.Palette, letter: str
) -> Prepared | Skipped:
    """The panel of the cost of one staging call by level and by ledger: the median duration of the staging calls of a run, and over the runs of a level, the median with its interval; on the local node, the gas of a staging transaction on the axis at the right."""
    slug = "staging-call"
    shows = (
        "the duration of one staging call by level and by ledger pair, and on "
        "EVM-target pairs the gas of a staging transaction"
    )
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing(runs, ("run", "ledger", "keys", "contracts"))
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    if tables.calls is None:
        return Skipped(letter, slug, shows, "no table of the calls (csv/calls.csv)")
    calls = io.select(tables.calls, kind="escrow-call", method=STAGING_METHODS)
    if not len(calls):
        return Skipped(letter, slug, shows, "no call of stage or stageBatch in calls.csv")
    durations: dict[tuple[str, str], io.Stat] = {}
    for place, values in _per_run(calls, runs, "durationMs").items():
        stat = io.stats(values)
        if stat is not None and stat.median > 0:
            durations[place] = stat
    if not durations:
        return Skipped(letter, slug, shows, "no measured run holds a staging call")
    gas: dict[tuple[str, str], io.Stat] = {}
    if tables.receipts is not None:
        receipts = io.select(tables.receipts, entryPoint=STAGING_METHODS)
        for (ledger, level), values in _per_run(receipts, runs, "gasUsed").items():
            stat = io.stats(values)
            if ledger in style.EVM_TARGET_LEDGERS and stat is not None and stat.median > 0:
                gas[(ledger, level)] = stat
    ledgers = _ordered(
        style.LEDGER_ORDER,
        [ledger for ledger, _ in durations] + [ledger for ledger, _ in gas],
    )
    levels = _ordered(
        style.LEVEL_ORDER,
        [level for _, level in durations] + [level for _, level in gas],
    )
    header = (
        "ledger",
        "level",
        "runs",
        "callMs",
        "low",
        "high",
        "cv",
        "stageGas",
        "stageGasLow",
        "stageGasHigh",
    )
    data = [
        (
            ledger,
            level,
            stat.count,
            stat.median,
            stat.low,
            stat.high,
            stat.cv,
            *_staged_gas(gas, ledger, level),
        )
        for (ledger, level), stat in sorted(durations.items())
    ]
    data += [
        (
            ledger,
            level,
            stat.count,
            None,
            None,
            None,
            None,
            stat.median,
            stat.low,
            stat.high,
        )
        for (ledger, level), stat in sorted(
            gas.items(),
            key=lambda item: (
                _rank(style.LEDGER_ORDER, item[0][0]),
                levels.index(item[0][1]),
            ),
        )
        if (ledger, level) not in durations
    ]

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        for at, ledger in enumerate(ledgers):
            for place, level in enumerate(levels):
                stat = durations.get((ledger, level))
                if stat is None:
                    continue
                x = at + _offset(len(levels), place)
                axes.errorbar(
                    [x],
                    [stat.median],
                    yerr=_spread([stat]),
                    color=_level_colour(palette, level),
                    marker=_level_marker(palette, level),
                    markeredgecolor=style.EDGE,
                    markeredgewidth=0.4,
                    capsize=1.6,
                    elinewidth=0.6,
                    capthick=0.6,
                    linestyle="none",
                    zorder=3,
                )
        axes.set_xticks(range(len(ledgers)), [style.LEDGER_LABEL.get(l, l) for l in ledgers])
        axes.set_xlim(-0.6, len(ledgers) - 0.4)
        axes.set_xlabel("Ledger pair")
        values = _ends([[(0.0, stat) for stat in durations.values()]])
        if max(values) / max(min(values), 1e-12) >= LOG_SPAN:
            _log_axis(axes, values, "Duration of a staging call (ms)")
        else:
            _linear_values(axes, 0.0, max(values) * 1.12, "Duration of a staging call (ms)")
        handles: list[Artist] = []
        if gas:
            twin = _twin(axes, "black", "Gas of a staging transaction (gas)")
            twin.set_ylim(0.0, max(stat.high or stat.median for stat in gas.values()) * 1.3)
            ticks = twin.get_yticks()
            high = twin.get_ylim()[1]
            twin.set_yticks(ticks[(ticks >= 0) & (ticks <= high)])
            twin.yaxis.set_major_formatter(FuncFormatter(tick_text))
            for at, ledger in enumerate(ledgers):
                if ledger not in style.EVM_TARGET_LEDGERS:
                    continue
                for place, level in enumerate(levels):
                    stat = gas.get((ledger, level))
                    if stat is None:
                        continue
                    colour = _level_colour(palette, level)
                    twin.errorbar(
                        [at + _offset(len(levels), place) + GAS_OFFSET],
                        [stat.median],
                        yerr=_spread([stat]),
                        color=colour,
                        marker="D",
                        markerfacecolor="white",
                        markeredgecolor=colour,
                        markeredgewidth=0.6,
                        capsize=1.6,
                        elinewidth=0.6,
                        capthick=0.6,
                        linestyle="none",
                        zorder=4,
                    )
            handles.append(
                _mark("gas of a staging transaction (offset)", "D", style.EDGE, face="white")
            )
        return handles

    return Prepared(
        letter,
        slug,
        shows,
        io.cell_count(runs),
        sum(stat.count for stat in durations.values()),
        header,
        data,
        CORNERS,
        None if any(l in ledgers for l in style.EVM_TARGET_LEDGERS) else "no run on an EVM-target pair",
        draw,
    )


def _phases_by_committee(
    sweeps: Sequence[Sweep],
    runs: io.Table | None,
    palette: style.Palette,
    letter: str,
    notes: list[str],
) -> Prepared | Skipped:
    """The panel of the latency of each phase against the size of the committee: a line per phase, through the medians of a sweep that differs by the size alone, in the line style of its ledger.

    A sweep of one size gives no line. Where several sweeps of one ledger
    differ over two sizes, the one with the most runs is drawn and the others
    are named in the index. Every line draws in the ink and a phase is told
    by its marker; what stands outside the phases has a marker of a white
    face, drawn first and a little larger: where it lies under another band,
    the two stay seen.
    """
    slug = "phases-by-committee"
    shows = "the latency of each phase against the size of the committee"
    if runs is None:
        return Skipped(letter, slug, shows, "no table of the measured runs")
    missing = _first_missing(runs, _PHASE_COLUMNS)
    if missing is not None:
        return Skipped(letter, slug, shows, f"runs.csv has no column {missing}")
    if not sweeps:
        return Skipped(letter, slug, shows, _one_size_only(runs))
    chosen: dict[str, tuple[int, Sweep]] = {}
    for sweep in sweeps:
        if len(sweep.by_size) < 2:
            continue
        count = sum(len(rows) for rows in sweep.by_size.values())
        if sweep.ledger not in chosen or count > chosen[sweep.ledger][0]:
            chosen[sweep.ledger] = (count, sweep)
    if not chosen:
        return Skipped(
            letter,
            slug,
            shows,
            "no group of blocks differs by the size of its committee alone over two sizes",
        )
    # The sweeps that differ over two sizes and lost their ledger to another.
    others = [
        sweep
        for sweep in sweeps
        if len(sweep.by_size) > 1 and all(sweep is not held for _, held in chosen.values())
    ]
    for sweep in others:
        notes.append(
            f"the sweep {_sweep_name(sweep)} is in no panel of a committee: "
            "another sweep of its ledger has more runs"
        )
    active_phases = _active_phases(runs)
    lines: dict[str, dict[int, tuple[float, ...]]] = {}
    for ledger, (_, sweep) in chosen.items():
        lines[ledger] = {
            size: stack.heights
            for (_, size), stack in _sweep_stacks(runs, [sweep], active_phases).items()
        }
    sizes = sorted({size for heights in lines.values() for size in heights})
    drawn = [
        at
        for at, band in enumerate(active_phases)
        if any(heights[at] > 0 for heights in lines.values() for heights in heights.values())
    ]
    for at, band in enumerate(active_phases):
        if at not in drawn:
            notes.append(
                f"no sweep by the committee holds a positive latency for {band.label}: "
                "it is in no panel of the phases"
            )
    header = (
        "ledger",
        "level",
        "contracts",
        "holdersPerContract",
        "keys",
        "committeeSize",
        "series",
        "ms",
    )
    data = [
        (
            ledger,
            chosen[ledger][1].level,
            chosen[ledger][1].contracts,
            chosen[ledger][1].holders,
            chosen[ledger][1].keys,
            size,
            active_phases[at].key,
            heights[at],
        )
        for ledger, heights in sorted(lines.items())
        for size, heights in sorted(heights.items())
        for at in drawn
    ]

    hollow = [at for at in drawn if active_phases[at].key == "outside"]
    under, over = (_place(active_phases, "other"), _place(active_phases, "outside"))
    if under in drawn and over in drawn:
        for ledger, heights in sorted(lines.items()):
            both = [
                values
                for values in heights.values()
                if values[under] > 0 and values[over] > 0
            ]
            if not both:
                continue
            farthest = max(abs(values[under] - values[over]) for values in both)
            if farthest <= 0.1 * min(
                max(values[under], values[over]) for values in both
            ):
                notes.append(
                    f"on the {style.LEDGER_LABEL.get(ledger, ledger)}, the medians of "
                    f"{active_phases[under].label} and of {active_phases[over].label} lie "
                    f"within {tick_text(math.ceil(farthest))} ms of one another at every "
                    f"size of the committee: in ({letter}) their markers cover one another"
                )

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        for ledger, heights in lines.items():
            line = _ledger_line(palette, ledger)
            for at in [one for one in drawn if one in hollow] + [
                one for one in drawn if one not in hollow
            ]:
                band = active_phases[at]
                outside = at in hollow
                held = sorted(
                    (size, values[at])
                    for size, values in heights.items()
                    if values[at] > 0
                )
                if not held:
                    continue
                axes.plot(
                    [size for size, _ in held],
                    [value for _, value in held],
                    color=band.colour,
                    linestyle=line,
                    linewidth=_ledger_width(palette, ledger),
                    marker=band.marker,
                    markersize=HOLLOW_MARK if outside else MARK,
                    markerfacecolor="white" if outside else band.colour,
                    markeredgecolor=style.EDGE,
                    markeredgewidth=0.4,
                    zorder=3,
                )
        _committee_axis(axes, sizes, 0.6)
        values = [
            value
            for heights in lines.values()
            for values in heights.values()
            for value in values
            if value > 0
        ]
        _log_axis(axes, values, "Latency (ms)")
        return [
            _line(active_phases[at], face="white", size=HOLLOW_MARK)
            if at in hollow
            else _line(active_phases[at])
            for at in drawn
        ]

    used = [sweep for _, sweep in chosen.values()]
    return Prepared(
        letter,
        slug,
        shows,
        sum(
            io.cell_count(runs.take(rows))
            for sweep in used
            for rows in sweep.by_size.values()
        ),
        sum(len(rows) for sweep in used for rows in sweep.by_size.values()),
        header,
        data,
        CORNERS,
        None if not others else _sweeps_left_out(others),
        draw,
    )


_EXTRAPOLATION_COLUMNS = (
    "ledger",
    "asset",
    "level",
    "committeeSize",
    "phase",
    "entries",
    "beyond",
    "measuredMedianMs",
    "predictedMs",
    "predictionLowMs",
    "predictionHighMs",
)

# The row of the extrapolation that holds the latency of a run end to end.
TOTAL_PHASE = "totalMs"

# The band of the interval of a line of the extrapolation: its face, as a
# share of the colour of the level, and the width of its two bounds, in
# points, drawn in the colour of the level over the face.
BAND_FACE = 0.16
BAND_EDGE = 0.6


def _fill_intervals(
    axes: plt.Axes,
    size: np.ndarray,
    low: np.ndarray,
    high: np.ndarray,
    bound: str | None = None,
    **looks: object,
) -> None:
    """Fills the band between a lower and an upper bound over each run of entries where the lower is a number: a lower bound that is not positive is not on a logarithmic axis, and the band stops where it is met. Where ``bound`` is a colour, the two bounds of each run are drawn in it over the face; the side at which a band begins or ends is left open, as it is no bound."""
    valid = np.isfinite(low)
    start = None
    for at, ok in enumerate(np.append(valid, False)):
        if ok and start is None:
            start = at
        elif not ok and start is not None:
            if at - start > 1:
                axes.fill_between(
                    size[start:at], low[start:at], high[start:at], **looks
                )
                if bound is not None:
                    for limit in (high, low):
                        axes.plot(
                            size[start:at],
                            limit[start:at],
                            color=bound,
                            linewidth=BAND_EDGE,
                            zorder=2,
                        )
            start = None


def _extrapolation(
    table: io.Table | None, palette: style.Palette, letter: str, notes: list[str]
) -> Prepared | Skipped:
    """The panel of the extrapolation of the latency end to end against the entries: the line fitted through the blocks measured, the blocks measured, and what the line says beyond them with its 95 percent prediction interval, drawn from the largest size measured of each line on.

    The asset with the most rows is drawn, and the committee whose blocks
    are the most; a line is drawn per ledger and per level.
    """
    slug = "extrapolation"
    shows = (
        "the extrapolation of the latency end to end against the entries: the "
        "line fitted through the blocks measured, the blocks measured, and what "
        "lies beyond them with its 95 percent prediction interval, drawn from "
        "the largest size measured of each line on"
    )
    if table is None:
        return Skipped(letter, slug, shows, "no table of the extrapolation (extrapolation.csv)")
    missing = _first_missing(table, _EXTRAPOLATION_COLUMNS)
    if missing is not None:
        return Skipped(letter, slug, shows, f"extrapolation.csv has no column {missing}")
    total = io.select(table, phase=TOTAL_PHASE)
    if not len(total):
        return Skipped(
            letter,
            slug,
            shows,
            f"extrapolation.csv holds no row of the phase {TOTAL_PHASE}",
        )
    # The asset with the most rows, and under it the committee with the most.
    by_asset = io.groups(total, {"asset": io.assets(total)})
    counted = {str(key[0]): len(rows) for key, rows in by_asset}
    asset = min(counted, key=lambda name: (-counted[name], name))
    for key, rows in by_asset:
        other = str(key[0])
        if other != asset and len(rows):
            named = style.ASSET_LABEL.get(other, other)
            notes.append(
                f"the extrapolation of the {named} ({_many(len(rows), 'row')}) "
                f"{'is' if len(rows) == 1 else 'are'} in no panel: an entry of "
                "one asset is never pooled with an entry of another"
            )
    rows = io.select(total, asset=asset)
    by_committee = io.groups(rows, {"committeeSize": io.committees(rows)})
    committee = float(max(by_committee, key=lambda item: len(item[1]))[0][0])
    rows = io.select(rows, committee=committee)
    series: dict[tuple[str, str], io.Table] = {}
    for (ledger, level), group in io.groups(
        rows, {"ledger": rows_ledgers(rows), "level": io.levels(rows)}
    ):
        series[(str(ledger), str(level))] = rows.take(group)
    if not series:
        return Skipped(
            letter, slug, shows, "no row of the extrapolation holds a ledger and a level"
        )
    ordered = sorted(
        series.items(),
        key=lambda item: (
            _rank(style.LEVEL_ORDER, item[0][1]),
            _rank(style.LEDGER_ORDER, item[0][0]),
        ),
    )
    header = (
        "ledger",
        "level",
        "committeeSize",
        "entries",
        "beyond",
        "measuredMedianMs",
        "predictedMs",
        "predictionLowMs",
        "predictionHighMs",
    )
    data = []
    for (ledger, level), part in ordered:
        numbers = {
            column: part.numbers(column)
            for column in (
                "entries",
                "measuredMedianMs",
                "predictedMs",
                "predictionLowMs",
                "predictionHighMs",
            )
        }
        beyond = part.texts("beyond")
        for at in range(len(part)):
            data.append(
                (
                    ledger,
                    level,
                    committee,
                    numbers["entries"][at],
                    beyond[at],
                    numbers["measuredMedianMs"][at],
                    numbers["predictedMs"][at],
                    numbers["predictionLowMs"][at],
                    numbers["predictionHighMs"][at],
                )
            )
    if any(np.any(part.numbers("predictionLowMs") <= 0) for part in series.values()):
        notes.append(
            "a lower bound of a prediction interval that is not positive is "
            "not on the logarithmic axis of the extrapolation"
        )
    # The largest size measured over every line, and over each line by itself.
    # A line draws its band from the largest size measured of that line on:
    # a line fitted through fewer blocks than another draws its band under
    # the largest size measured of the frame, and the index says so.
    own: dict[tuple[str, str], float] = {}
    for key, part in ordered:
        held = np.array([text != "true" for text in part.texts("beyond")])
        if held.any():
            own[key] = float(part.numbers("entries")[held].max())
    top = max(own.values(), default=None)
    late = [] if top is None else [key for key, size in own.items() if size < top]
    if late:
        plural = len(late) > 1
        ledgers = _ordered(style.LEDGER_ORDER, {ledger for ledger, _ in late})
        levels = _ordered(style.LEVEL_ORDER, {level for _, level in late})
        starts = sorted({own[key] for key in late})
        # Where the rows of these lines end: no line is drawn past its rows.
        last = max(float(np.nanmax(series[key].numbers("entries"))) for key in late)
        said = (
            f"the fitted {'lines' if plural else 'line'} of the "
            + " and ".join(
                style.LEDGER_LABEL.get(ledger, ledger) for ledger in ledgers
            )
        )
        if set(levels) != {level for (_, level), _ in ordered}:
            said += (
                " at the "
                + ", ".join(style.LEVEL_LABEL.get(level, level) for level in levels)
                + f" {'levels' if len(levels) > 1 else 'level'}"
            )
        said += (
            f" {'were' if plural else 'was'} fitted through the blocks measured to "
            + " and ".join(tick_text(start) for start in starts)
            + f" entries alone, and {'draw' if plural else 'draws'} "
            f"{'their' if plural else 'its'} band from there on: "
            f"{'they end' if plural else 'it ends'} at {tick_text(last)} entries, "
            f"where {'their' if plural else 'its'} rows end"
        )
        if last >= top:
            said += ", the largest size measured of the frame"
        else:
            said += f", under the largest size measured of the frame ({tick_text(top)} entries)"
        notes.append(said)

    def counted(column: str) -> int:
        """The blocks or the runs a series says it was fitted through: it names them in every row."""
        return int(
            sum(
                float(np.nanmax(_numbers_or(part, column)))
                for _, part in ordered
                if np.isfinite(_numbers_or(part, column)).any()
            )
        )

    def draw(axes: plt.Axes) -> list[Artist]:
        _letter(axes, letter)
        sizes = rows.numbers("entries")
        _log_axis(axes, sizes[sizes > 0], "Number of entries", axis="x")
        fitted: list[tuple[str, str, tuple[np.ndarray, ...]]] = []
        for (ledger, level), part in ordered:
            order = np.argsort(part.numbers("entries"), kind="stable")
            beyond = np.array([text == "true" for text in part.texts("beyond")])
            drawn = tuple(
                part.numbers(column)[order]
                for column in (
                    "entries",
                    "predictedMs",
                    "predictionLowMs",
                    "predictionHighMs",
                    "measuredMedianMs",
                )
            ) + (beyond[order],)
            fitted.append((ledger, level, drawn))
        values: list[float] = []
        handles: list[Artist] = [
            Patch(
                facecolor=matplotlib.colors.to_rgba("#8c8c8c", 0.3),
                edgecolor="#8c8c8c",
                linewidth=BAND_EDGE,
                label="95% prediction interval",
            )
        ]
        # The largest size measured over every line: from it on, no line says
        # what a block measured.
        guide = -math.inf if top is None else top
        for ledger, level, (size, predicted, low, high, actual, beyond) in fitted:
            colour = _level_colour(palette, level)
            # The line goes in the style of the ledger, and a block measured
            # stands on it with the marker of the level. Its interval is a
            # band of the colour of the level, its two bounds drawn in that
            # colour, from the largest size measured of the line on, where
            # the line is a prediction: over the sizes measured the line
            # goes alone, as a band there would read as a gap in the blocks.
            # A line fitted through few blocks may pass under zero at the
            # smallest numbers of entries: it starts where it is positive,
            # and a lower bound that is not positive ends the band.
            axes.plot(
                size,
                np.where(predicted > 0, predicted, np.nan),
                color=colour,
                linestyle=_ledger_line(palette, ledger),
                linewidth=_ledger_width(palette, ledger),
                zorder=3,
            )
            held = ~beyond & np.isfinite(actual) & (actual > 0)
            axes.plot(
                size[held],
                actual[held],
                linestyle="none",
                marker=_level_marker(palette, level),
                color=colour,
                markeredgecolor=style.EDGE,
                markeredgewidth=0.4,
                zorder=4,
            )
            start = own.get((ledger, level))
            ahead = (
                np.ones_like(size, dtype=bool) if start is None else size >= start
            )
            _fill_intervals(
                axes,
                size[ahead],
                np.where(low > 0, low, np.nan)[ahead],
                high[ahead],
                bound=colour,
                facecolor=matplotlib.colors.to_rgba(colour, BAND_FACE),
                linewidth=0,
                zorder=2,
            )
            values += [
                value
                for value in (*predicted, *high, *low, *actual)
                if value > 0 and math.isfinite(value)
            ]
        if guide > -math.inf and guide < axes.get_xlim()[1]:
            # Beyond the greatest number of entries measured, the ground is
            # red and pale, and a red dashed line says where it begins. The
            # legend names the zone and the line each by itself.
            axes.axvspan(
                guide, axes.get_xlim()[1] * 2.0,
                color=style.RED, alpha=0.10, linewidth=0, zorder=1,
            )
            axes.axvline(guide, color=style.RED, linestyle="--", linewidth=0.7, zorder=2)
            handles.append(
                Patch(
                    facecolor=style.RED,
                    alpha=0.10,
                    edgecolor=style.RED,
                    linewidth=0.5,
                    label="beyond the entries measured",
                )
            )
            handles.append(
                Line2D(
                    [],
                    [],
                    color=style.RED,
                    linestyle="--",
                    linewidth=0.7,
                    label="largest size measured",
                )
            )
            # The zone is named where it holds the name; the legend of the
            # panel names it in every case.
            low, high = axes.get_xlim()
            place = axes.transData.transform
            zone = abs(place((high, 0.0))[0] - place((top, 0.0))[0])
            renderer = axes.figure.canvas.get_renderer()
            word = 2 * _pixels(renderer, 4.0) + renderer.get_text_width_height_descent(
                "extrapolated", FontProperties(size=6.0), ismath=False
            )[0]
            if word <= zone:
                axes.annotate(
                    "extrapolated",
                    (top, 1.0),
                    xycoords=axes.get_xaxis_transform(),
                    xytext=(4.0, -1.5),
                    textcoords="offset points",
                    ha="left",
                    va="top",
                    fontsize=6.0,
                    color=style.RED,
                )
        _log_axis(axes, values, "Latency (ms)")
        return handles

    return Prepared(
        letter,
        slug,
        shows,
        counted("cells"),
        counted("runs"),
        header,
        data,
        CORNERS,
        None,
        draw,
    )


def appendix(tables: io.Tables, palette: style.Palette) -> Frame:
    """The frame of the appendix, in three panels: (a) the cost of one staging call by level and by ledger; (b) the latency of each phase against the committee; (c) the extrapolation of the latency against the entries."""
    notes: list[str] = []
    runs = None if tables.runs is None else io.measured(tables.runs)
    asset = _asset_runs(runs, notes)
    phase_runs = _observed_phases(asset, notes)
    sweeps = _committee_sweeps(phase_runs) if phase_runs is not None else []
    panels = (
        _staging_call(tables, asset, palette, "a"),
        _phases_by_committee(sweeps, phase_runs, palette, "b", notes),
        _extrapolation(tables.extrapolation, palette, "c", notes),
    )
    named: set[str] = set()
    ledgers: set[str] = set()
    if asset is not None and len(asset):
        named |= set(io.levels(asset))
        ledgers |= set(rows_ledgers(asset))
    table = tables.extrapolation
    if table is not None and table.has("phase") and table.has("level"):
        total = io.select(table, phase=TOTAL_PHASE)
        named |= set(io.levels(total))
        ledgers |= set(rows_ledgers(total))
    groups: list[Group] = []
    if named:
        levels = _ordered(style.LEVEL_ORDER, named)
        groups.append((None, [_level_handle(palette, level) for level in levels]))
    if len(ledgers) > 1:
        groups.append(
            (
                None,
                [
                    _ledger_handle(palette, ledger)
                    for ledger in _ordered(style.LEDGER_ORDER, ledgers)
                ],
            )
        )
    return _assemble("appendix", panels, notes, grid=((0, 1, 2),), legend_groups=groups)


# ---- The registry ---------------------------------------------------------------

FRAMES = {"cost": cost, "exit": exit, "appendix": appendix}
