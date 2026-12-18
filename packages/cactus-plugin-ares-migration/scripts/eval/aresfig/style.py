"""The style of the frames: what matplotlib is told once, and the palette.

``use()`` applies the rcParams below and returns the palette: the colour of
every series a frame draws, its marker and its line style. The look is that
of the figures of Harmonia. A white ground; the four spines of the axes,
thin; the ticks outside and short; no grid, but a texture of one where a
stack is read against a scale; a serif of the width of Times, at the size
of the text of the paper; every color from the palette of Harmonia; a
second axis on the right where two units are read on one panel; and a
legend in a box with rounded corners and a light edge.

One rule holds in every frame.

* A level of migration granularity is told by its colour, and the palette
  of Harmonia gives the four. The default level, packed, takes the deepest;
  cream, which reads badly as a line on white, goes to the full level, which
  no grid of the campaign runs. Every other series is a tint of the same
  four, lighter than the colors of the levels, or a grey. Where a stack is
  drawn by phases, the bands
  are the phases and the level of a stack is told by a strip of its colour
  under the stack.
* A ledger pair is told by its line style: EVM–Fabric draws a solid line,
  EVM–EVM a dashed line, Fabric–EVM a dash-dot line, and Fabric–Fabric a
  dotted line. A figure never pools two ledger pairs.
* A phase has one colour in every frame, and an entry point of the escrow
  takes the colour of the phase that times its calls: staging, approvals and
  commit read alike in a latency and in a gas. Red marks a limit and what is
  not as prescribed, and no series takes it.
* Where a panel has one series it is the deep purple; a second one is the
  gold.

The width of a frame is the text block of the paper. The height of a row of
panels is fixed, and a frame grows by the height of its legend, its row of
titles included, and by the room it keeps free above and under its panels:
a legend never takes room from a panel, and a panel is never drawn at
another size than the one the frames were made for.
"""

from __future__ import annotations

from typing import NamedTuple

import matplotlib as mpl

# ---- The size of a frame -------------------------------------------------------

# The text block of the paper (505.89 pt, in IEEEtran conference compsoc), in
# inches: the width of every frame, so that the paper scales none of it.
FRAME_WIDTH_INCHES = 7.0

# The height of a row of panels, in inches: the axes, the labels of its
# axes, its tick labels and the letter of each panel.
PANEL_HEIGHT_INCHES = 2.35

# The resolution of the PNG files, in dots to the inch.
PNG_DPI = 300

# The room a frame keeps free around what it draws on its four sides, in
# inches: nothing stands nearer to the edge of the image than 40 px at the
# resolution of the PNG. The room is a little more than that, as the spine
# of an axes is drawn half its width over its own place.
EDGE_INCHES = 0.145

# ---- The palette ---------------------------------------------------------------

# The palette of Harmonia, the four colors of the logo of the project:
# the colours of the levels, and of nothing else.
DEEP_PURPLE = "#2F104E"
GOLD = "#F4B455"
MAUVE = "#694178"
CREAM = "#DBDCAD"

# A limit, and what is not as prescribed: red, which no series takes.
RED = "#d62728"


# A reference, in grey: the baseline of the single operator.
GREY = "#555555"

# The edge of a legend, light; and the ink: the edge of every band and bar,
# a grey as the spines of the axes, since a colour of the palette belongs to
# a level. A phase draws in the ink: the shape of its band over the colour
# of the level of its stack, and its line where it is drawn on its own.
LEGEND_EDGE = "#cccccc"
EDGE = "#333333"

# ---- The shapes of the phases ---------------------------------------------------

# A level is told by its colour and a phase or an entry point by its shape:
# the hatch of its band, over the colour of the level of the stack. The
# strokes of a shape run one way, cross in another, turn in a third. Four
# characters where they run one way, and two where they cross or turn or
# are rings, that a band a few points wide shows more than one stroke of its
# shape. A plus is fine: its strokes stand a half tile from one another, and
# a coarse one leaves a band with its strokes of one direction alone. The
# rings are small, that a whole one stands in a swatch of a legend. The band
# at the foot of a stack is plain.
SLASH = "/" * 4
BACKSLASH = "\\" * 4
UPRIGHT = "|" * 4
CROSS = "x" * 2
BAR = "-" * 4
PLUS = "+" * 4
RINGS = "o" * 2
LARGE_RINGS = "O" * 2
DOTS = "." * 4


class Band(NamedTuple):
    """A series of a frame: the columns of runs.csv it is read from (none for a band that is what remains), its name in a legend, its colour, and its marker and its shape where it has one.

    A phase and an entry point have no colour of their own. In a stack they
    are bands of the colour of the level, told by their shape; as a line, a
    phase draws in the ink and is told by its marker.
    """

    key: str
    label: str
    columns: tuple[str, ...]
    colour: str
    marker: str = "o"
    hatch: str | None = None


# The phases of a run, from the bottom of a stack to its top, in the order
# the run goes through them. The endorsement of the view (c*) and that of the
# plan (d*) are two rounds of one phase. "Other" is the migration
# remainder. approvalRoundMs overlaps checks and votes and is never stacked.
PHASES: tuple[Band, ...] = (
    Band("agree", "Agreement", ("agreeMs",), EDGE, "o"),
    Band("extract", "Extraction", ("extractMs",), EDGE, "s", SLASH),
    Band("closure", "Closure", ("closureMs",), EDGE, "h", UPRIGHT),
    Band("view-check", "view check", ("viewCheckMs",), EDGE, "p", "//.."),
    Band("consolidate", "Consolidation", ("consolidateMs",), EDGE, "^", BACKSLASH),
    Band(
        "endorse",
        "Endorsements",
        ("endorseCStarMs", "endorseDStarMs"),
        EDGE,
        "v",
        CROSS,
    ),
    Band("prepare", "Prepare", ("prepareMs",), EDGE, ">", "//oo"),
    Band("stage", "Staging", ("stageMs",), EDGE, "D", BAR),
    Band("verification", "Verification", ("verificationMs",), EDGE, "d", "xx.."),
    Band("approve", "Approvals", ("approveMs",), EDGE, "P", PLUS),
    Band("commit", "Commit", ("commitMs",), EDGE, "X", LARGE_RINGS),
    Band("decommission", "decommissioning", ("decommissionMs",), EDGE, "H", ".."),
    Band("other", "the rest of the phase", ("migrationOtherMs",), EDGE, "*", RINGS),
    Band("outside", "post-migration", (), EDGE, "<", DOTS),
)

# The entry points of the escrow whose gas a run leaves on the target, from
# the bottom of a stack to its top. Every granularity stores batches via
# storeBatch (and legacy Campaign-1 reports used gasStage / gasStageBatch).
ENTRY_POINTS: tuple[Band, ...] = (
    Band("prepare", "Prepare", ("gasPrepare",), EDGE),
    Band(
        "stage",
        "Staging",
        ("gasStoreBatch", "gasStage", "gasStageBatch"),
        EDGE,
        "s",
        SLASH,
    ),
    Band("approve", "Approvals", ("gasApprove",), EDGE, "^", PLUS),
    Band("commit", "Commit", ("gasCommit",), EDGE, "D", LARGE_RINGS),
    Band("claim", "Claims", ("claimGasTotal",), EDGE, "v", UPRIGHT),
)

# The artifacts a run leaves behind, as the panel of the exit frame sizes
# them: the accepted views as JSON, the inclusion proof of an entry (its
# average per entry), and the evidence bundle the verifier reads.
ARTIFACTS: tuple[Band, ...] = (
    Band("views", "Views", ("viewJsonBytes",), DEEP_PURPLE, "o"),
    Band("proofs", "Proofs", ("perKeyProofBytesAvg",), GOLD, "s"),
    Band("evidence", "Evidence bundle", ("evidenceJsonBytes",), MAUVE, "^"),
)

# The functions of the verifier, timed once each in a run.
VERIFICATION = Band("verification", "Verification", (), DEEP_PURPLE, "o")
BLAME = Band("blame", "Blame", (), GOLD, "s")

# The latency per member of a committee, a curve of its own on the axis at
# the right of a panel: in the ink, as a phase, since the colours of the
# palette belong to the levels. It is told by its marker and by the line
# style of its ledger.
PER_MEMBER = Band("per member", "per member", (), EDGE, "D")

# The outcomes of a run that ran with a fault, told by a colour and a marker.
OUTCOME_STYLE = {
    "committed": (DEEP_PURPLE, "o"),
    "aborted": (GOLD, "s"),
    "mixed": (MAUVE, "D"),
}

# ---- The names of the campaign -------------------------------------------------

# The levels of migration granularity, from the one that stores the most to
# the one that stores the least. The campaign runs the last three.
LEVEL_ORDER = ("full", "packed", "digest", "packed-digest")
LEVEL_LABEL = {
    "full": "full",
    "packed": "packed",
    "digest": "digest",
    "packed-digest": "packed digest",
}

# The assets the source of a block can hold, as an index names them. What an
# entry is differs from one to the other, a balance from a record.
ASSET_LABEL = {"token": "migration tokens", "oracle": "SATP oracle"}

# The four real ledger pairs in canonical order, and their fixed display labels.
# EVM = Foundry anvil 1.5.1 in Docker; Fabric = FabricTestLedgerV1 v2.1.0 (Fabric 2.5.6, LevelDB).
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

# The violations of the exit experiment by their id in the catalogue, in the
# order of the catalogue (experiments.ts). The rows of the exit panel follow
# it; a fault the list does not know comes after them, by name.
FAULT_ORDER = (
    "fabricated-value",
    "foreign-proof",
    "stale-record",
    "out-of-scope-key",
    "unsigned-view",
    "second-view",
    "foreign-digest",
    "forged-view",
    "off-plan-staging",
    "withheld-signature",
    "withheld-prepare",
    "withheld-approval",
    "omitted-transaction",
    "delayed-transaction",
    "silent-view",
    "silent-prepare",
    "silent-approve",
    "duplicate-key-view",
    "unequal-view",
    "incomplete-consolidated-view",
    "primary-writer-takeover",
    "partial-block-prestage",
    "silent-leader",
    "silent-leader/at-agreement",
    "silent-leader/at-closure",
    "expired-global-timeout",
)

# What the catalogue prescribes for a fault, and what a run ended in.
COMMITTED = "committed"
ABORTED = "aborted"

# The level of a block whose column names none.
DEFAULT_LEVEL = "packed"


class Palette(NamedTuple):
    """What `use()` returns: the colour of each level and of the baseline, the guides, and the signs of the series."""

    levels: dict[str, str]
    # The marker of a level where it is drawn as a line: a second sign for
    # a reader with no colour.
    level_markers: dict[str, str]
    # A ledger is told by the style and the width of its line, never by a
    # colour: the colours of the palette belong to the levels.
    ledger_lines: dict[str, str]
    # The width of the line of a ledger pair, in points: dashed/dotted styles
    # are slightly wider than the solid line so every pair reads distinctly.
    ledger_widths: dict[str, float]
    # The single-operator baseline: grey, a line of its own, square markers.
    baseline: Band
    guides: dict[str, str]


PALETTE = Palette(
    levels={
        "full": CREAM,
        "packed": DEEP_PURPLE,
        "digest": GOLD,
        "packed-digest": MAUVE,
    },
    level_markers={"full": "d", "packed": "o", "digest": "s", "packed-digest": "^"},
    ledger_lines={
        "evm-evm": "--",
        "evm-fabric": "-",
        "fabric-evm": "-.",
        "fabric-fabric": ":",
    },
    ledger_widths={
        "evm-evm": 1.7,
        "evm-fabric": 1.3,
        "fabric-evm": 1.5,
        "fabric-fabric": 1.6,
    },
    baseline=Band(
        "baseline",
        "single operator on EVM–EVM (baseline)",
        ("baselineLatencyMs",),
        GREY,
        "s",
    ),
    guides={"red": RED, "gold": GOLD, "green": MAUVE},
)

# ---- The type ------------------------------------------------------------------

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
    # A power of ten on an axis is set in the face of the text.
    "mathtext.fontset": "stix",
    "font.size": 8,
    "axes.labelsize": 8,
    "axes.titlesize": 8,
    "xtick.labelsize": 7,
    "ytick.labelsize": 7,
    "legend.fontsize": 6.5,
    # White on every ground: the figure, the axes and the files.
    "figure.facecolor": "white",
    "axes.facecolor": "white",
    "savefig.facecolor": "white",
    # The four spines, thin; the ticks outside and short.
    "axes.linewidth": 0.7,
    "axes.edgecolor": "black",
    "axes.spines.top": True,
    "axes.spines.right": True,
    "xtick.direction": "out",
    "ytick.direction": "out",
    "xtick.major.size": 2.5,
    "ytick.major.size": 2.5,
    "xtick.major.width": 0.6,
    "ytick.major.width": 0.6,
    "xtick.minor.size": 1.4,
    "ytick.minor.size": 1.4,
    "xtick.minor.width": 0.5,
    "ytick.minor.width": 0.5,
    "xtick.color": "black",
    "ytick.color": "black",
    "axes.labelcolor": "black",
    "text.color": "black",
    # The labels of the ticks and of the axes sit close to them: in a frame
    # of three panels across, every tenth of an inch goes to the panels.
    "xtick.major.pad": 2.5,
    "ytick.major.pad": 2.5,
    "axes.labelpad": 3.0,
    # No grid: a panel asks for one where a stack is read against a scale.
    "axes.grid": False,
    "axes.axisbelow": True,
    # A line with a marker at every point, and an edge on the marker.
    "lines.linewidth": 1.3,
    "lines.markersize": 3.2,
    "lines.markeredgecolor": EDGE,
    "lines.markeredgewidth": 0.5,
    # The legend in a box with rounded corners and a light edge.
    "legend.frameon": True,
    "legend.fancybox": True,
    "legend.framealpha": 1.0,
    "legend.edgecolor": LEGEND_EDGE,
    "legend.borderpad": 0.4,
    "legend.labelspacing": 0.3,
    "legend.handlelength": 1.6,
    "legend.handletextpad": 0.5,
    "legend.columnspacing": 1.2,
    "legend.borderaxespad": 0.4,
    # A fine hatch, and no offset (3e5) nor scientific notation on an axis.
    "hatch.linewidth": 0.5,
    "axes.formatter.useoffset": False,
    "axes.formatter.use_mathtext": False,
    # The fonts of a PDF are embedded as TrueType (type 42).
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
}


def use() -> Palette:
    """Applies the style to matplotlib and returns the palette.

    The rcParams stay as the style sets them. A caller that is to leave
    matplotlib as it found it calls this inside ``matplotlib.rc_context``.
    """
    mpl.rcParams.update(STYLE)
    return PALETTE
