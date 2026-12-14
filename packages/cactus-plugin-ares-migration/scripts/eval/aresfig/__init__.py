"""aresfig: the figures and the tables of the evaluation campaign, drawn from
its CSV tables.

Everything is drawn from the tables that post-process.ts and
extrapolate.py write in a directory of reports, and from nothing else: what
the post-processing wrote is what is plotted.

The figures are three condensed frames, one per question of the evaluation,
each a figure with lettered panels, at the width of the text block of the paper:

``cost``
    What a migration costs: the latency of each phase against the number of
    entries, the throughput, the gas, and the cost of the committee.
``exit``
    What a run does when a member is at fault: the time of the verifier, the
    size of what it reads, and the exit of every violation.
``appendix``
    The staging call by level, the phases against the committee, and the
    extrapolation.

``io`` reads the tables and computes the statistics of a block; ``style``
holds the palette and the rcParams; ``frames`` draws the figures, and
``tables``, ``latex`` and ``markdown`` write the tables. The entries of the
command line are ``render-figures.py`` and ``render-tables.py``, beside the
package.
"""

__version__ = "3.0.1"
