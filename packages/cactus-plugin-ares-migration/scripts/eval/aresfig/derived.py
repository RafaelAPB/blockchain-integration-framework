"""Paper-direct derived CSV tables emitted under ``figures/data/`` alongside
the twelve frame panels:

* ``cost-g-shapes-evm-evm.csv``         - per-shape sub-phase latency on EVM–EVM
* ``cost-h-baseline-gas.csv``           - baseline gas per entry (store + native ERC-20)
* ``cost-i-committee-extrapolation.csv`` - linear + quadratic committee extrapolation to 512
* ``cost-j-batch-callers.csv``          - batch-size, packed-batching & multi-caller sweeps
* ``cost-k-multiprocess.csv``           - multi-process vs in-process latency, IPC & RSS
* ``cost-l-four-pairs.csv``             - 4-pair oracle comparison (EVM–EVM, EVM–Fabric, Fabric–EVM, Fabric–Fabric)
"""

from __future__ import annotations

import csv
import math
import statistics
from pathlib import Path
from typing import Sequence

import numpy as np

from . import io, style


def _variation(values: np.ndarray) -> float | None:
    finite = [float(v) for v in values if math.isfinite(float(v))]
    if len(finite) < 2 or statistics.fmean(finite) == 0.0:
        return None
    return statistics.stdev(finite) / statistics.fmean(finite)

BEYOND_COMMITTEES = (22, 31, 34, 75, 100, 180, 297, 512)
GRID_COMMITTEES = (25, 40, 50, 63, 126, 150, 220, 256, 400)
T975 = {
    1: 12.706,
    2: 4.303,
    3: 3.182,
    4: 2.776,
    5: 2.571,
    6: 2.447,
    7: 2.365,
    8: 2.306,
    9: 2.262,
    10: 2.228,
    11: 2.201,
    12: 2.179,
    13: 2.160,
    14: 2.145,
    15: 2.131,
}


def _cell(value: float | None) -> str:
    if value is None or not math.isfinite(value):
        return ""
    return repr(float(value))


def _write_csv(path: Path, header: Sequence[str], rows: Sequence[Sequence[object]]) -> None:
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(header)
        writer.writerows(rows)


_OPTIONAL_BAND_COLS = ("viewCheckMs", "decommissionMs")


def _active_phases(table: io.Table) -> tuple[style.Band, ...]:
    kept: list[style.Band] = []
    for band in style.PHASES:
        if band.columns and all(col in _OPTIONAL_BAND_COLS for col in band.columns):
            if not any(
                table.has(col) and bool(np.any(np.isfinite(table.numbers(col))))
                for col in band.columns
            ):
                continue
        kept.append(band)
    return tuple(kept)


def _fit_curve_exact(points: Sequence[tuple[int, float]]) -> tuple[float, float, float, float]:
    """Exact normal-equation solver matching figures/eval/derive-committee-extrapolation.py."""
    m = [
        [sum(x ** (i + j) for x, _ in points) for j in range(3)]
        + [sum(y * (x**i) for x, y in points)]
        for i in range(3)
    ]
    for i in range(3):
        pivot = max(range(i, 3), key=lambda r: abs(m[r][i]))
        m[i], m[pivot] = m[pivot], m[i]
        for r in range(3):
            if r != i:
                factor = m[r][i] / m[i][i]
                m[r] = [a - factor * b for a, b in zip(m[r], m[i])]
    a, b, c = (m[i][3] / m[i][i] for i in range(3))
    rss = sum((y - (a + b * x + c * x * x)) ** 2 for x, y in points)
    return a, b, c, rss


def _write_shapes_and_baseline(runs_primary: io.Table, data_dir: Path) -> list[Path]:
    written: list[Path] = []
    node_runs = io.select(runs_primary, ledger="evm-evm", committee=(4, 3))
    if not len(node_runs):
        return written
    ent = io.entries(node_runs)
    contracts_col = node_runs.numbers("contracts") if node_runs.has("contracts") else np.full(len(node_runs), np.nan)
    holders_col = (
        node_runs.numbers("holdersPerContract")
        if node_runs.has("holdersPerContract")
        else np.full(len(node_runs), np.nan)
    )
    active_bands = _active_phases(node_runs)[:-1]
    # 1. cost-g-shapes-evm-evm.csv across multi-shape sizes (1000, 10000).
    shape_rows: list[list[object]] = []
    for target_entries in (1000.0, 10000.0):
        at_size = node_runs.take(np.flatnonzero(ent == target_entries))
        if not len(at_size):
            continue
        c_vals = contracts_col[ent == target_entries]
        h_vals = holders_col[ent == target_entries]
        pairs = sorted(
            {
                (int(c), int(h))
                for c, h in zip(c_vals, h_vals)
                if math.isfinite(c) and math.isfinite(h)
            }
        )
        for shape_idx, (c_int, h_int) in enumerate(pairs):
            mask = (c_vals == float(c_int)) & (h_vals == float(h_int))
            of_shape = at_size.take(np.flatnonzero(mask))
            for lvl in ("packed", "digest", "packed-digest"):
                block = io.select(of_shape, level=lvl)
                if not len(block):
                    continue
                total_vals = block.numbers("totalMs")
                total_stat = io.stats(total_vals)
                if total_stat is None:
                    continue
                total_cv = _variation(total_vals)
                head = [
                    "evm-evm",
                    lvl,
                    repr(float(target_entries)),
                    str(c_int),
                    str(h_int),
                    shape_idx,
                ]
                stacked = 0.0
                for band in active_bands:
                    vals = np.zeros(len(block))
                    any_col = False
                    for col in band.columns:
                        if block.has(col):
                            arr = block.numbers(col)
                            vals += np.nan_to_num(arr, nan=0.0)
                            any_col = True
                    height = (io.median(vals) or 0.0) if any_col else 0.0
                    stacked += height
                    shape_rows.append(
                        [*head, 1, len(block), band.key, _cell(height), "", "", _cell(total_cv)]
                    )
                outside = max(0.0, total_stat.median - stacked)
                shape_rows.append(
                    [*head, 1, len(block), "outside", _cell(outside), "", "", _cell(total_cv)]
                )
                shape_rows.append(
                    [
                        *head,
                        1,
                        len(block),
                        "total",
                        _cell(total_stat.median),
                        _cell(total_stat.low),
                        _cell(total_stat.high),
                        _cell(total_cv),
                    ]
                )
            if of_shape.has("baselineLatencyMs"):
                b_vals = of_shape.numbers("baselineLatencyMs")
                b_stat = io.stats(b_vals)
                if b_stat is not None:
                    finite_count = int(np.isfinite(b_vals).sum())
                    shape_rows.append(
                        [
                            "evm-evm",
                            "baseline",
                            repr(float(target_entries)),
                            str(c_int),
                            str(h_int),
                            shape_idx,
                            0,
                            finite_count,
                            "baseline",
                            _cell(b_stat.median),
                            _cell(b_stat.low),
                            _cell(b_stat.high),
                            _cell(_variation(b_vals)),
                        ]
                    )
    if shape_rows:
        p_g = data_dir / "cost-g-shapes-evm-evm.csv"
        _write_csv(
            p_g,
            (
                "ledger",
                "level",
                "entries",
                "contracts",
                "holdersPerContract",
                "shape",
                "blocks",
                "runs",
                "series",
                "ms",
                "low",
                "high",
                "cv",
            ),
            shape_rows,
        )
        written.append(p_g)

    # 2. cost-h-baseline-gas.csv across all measured node entry counts.
    if node_runs.has("baselineGasTotal") and node_runs.has("baselineEntries"):
        gas_rows: list[list[object]] = []
        distinct_sizes = sorted({float(s) for s in ent if math.isfinite(s)})
        for size in distinct_sizes:
            at_s = node_runs.take(np.flatnonzero(ent == size))
            b_gas = at_s.numbers("baselineGasTotal")
            b_ent = at_s.numbers("baselineEntries")
            valid = np.isfinite(b_gas) & np.isfinite(b_ent) & (b_ent > 0)
            if int(valid.sum()) == 0:
                continue
            per_entry = b_gas[valid] / b_ent[valid]
            g_stat = io.stats(per_entry)
            if g_stat is None:
                continue
            gas_rows.append(
                [
                    "baseline",
                    repr(float(size)),
                    0,
                    int(valid.sum()),
                    "baseline",
                    _cell(g_stat.median),
                    _cell(g_stat.low),
                    _cell(g_stat.high),
                    _cell(_variation(per_entry)),
                ]
            )
            if at_s.has("baselineTokenGasTotal"):
                t_gas = at_s.numbers("baselineTokenGasTotal")
                t_valid = np.isfinite(t_gas) & np.isfinite(b_ent) & (b_ent > 0)
                if int(t_valid.sum()) > 0:
                    t_stat = io.stats(t_gas[t_valid] / b_ent[t_valid])
                    if t_stat is not None:
                        gas_rows.append(
                            [
                                "baseline-erc20",
                                repr(float(size)),
                                0,
                                int(t_valid.sum()),
                                "baseline-erc20",
                                _cell(t_stat.median),
                                _cell(t_stat.low),
                                _cell(t_stat.high),
                                _cell(t_stat.cv),
                            ]
                        )
        if gas_rows:
            p_h = data_dir / "cost-h-baseline-gas.csv"
            _write_csv(
                p_h,
                ("level", "entries", "blocks", "runs", "series", "gasPerEntry", "low", "high", "cv"),
                gas_rows,
            )
            written.append(p_h)
    return written


def _write_committee_extrapolation(data_dir: Path) -> list[Path]:
    cost_e = data_dir / "cost-e-committee.csv"
    if not cost_e.is_file():
        return []
    with cost_e.open(newline="", encoding="utf-8") as handle:
        rows = [r for r in csv.DictReader(handle) if r.get("series") == "total"]
    out_rows: list[list[object]] = []
    for ledger in style.LEDGER_ORDER:
        points = sorted(
            (int(float(r["committeeSize"])), float(r["ms"]))
            for r in rows
            if r.get("ledger") == ledger and r.get("ms")
        )
        if len(points) < 4:
            continue
        k = len(points)
        mean_x = sum(x for x, _ in points) / k
        mean_y = sum(y for _, y in points) / k
        sxx = sum((x - mean_x) ** 2 for x, _ in points)
        sxy = sum((x - mean_x) * (y - mean_y) for x, y in points)
        syy = sum((y - mean_y) ** 2 for _, y in points)
        if sxx <= 0.0:
            continue
        slope = sxy / sxx
        fixed = mean_y - slope * mean_x
        df = k - 2
        rss = max(syy - slope * sxy, 0.0)
        s = math.sqrt(rss / df)
        t = T975.get(df, 2.120)
        qa, qb, qc, rss_curve = _fit_curve_exact(points)
        term_t = (
            math.sqrt(max(0.0, rss - rss_curve) / (rss_curve / (k - 3)))
            if k > 3 and rss_curve > 0.0
            else 0.0
        )
        measured_map = dict(points)
        for size in sorted(set(measured_map) | set(BEYOND_COMMITTEES) | set(GRID_COMMITTEES)):
            predicted = fixed + slope * size
            half = t * s * math.sqrt(1.0 + 1.0 / k + (size - mean_x) ** 2 / sxx)
            out_rows.append(
                [
                    ledger,
                    size,
                    "false" if size in measured_map else "true",
                    (
                        "measured"
                        if size in measured_map
                        else "named"
                        if size in BEYOND_COMMITTEES
                        else "grid"
                    ),
                    repr(measured_map[size]) if size in measured_map else "nan",
                    repr(predicted),
                    repr(predicted - half),
                    repr(predicted + half),
                    repr(qa + qb * size + qc * size * size),
                    repr(fixed),
                    repr(slope),
                    repr(qa),
                    repr(qb),
                    repr(qc),
                    repr(term_t),
                    k,
                ]
            )
    if not out_rows:
        return []
    p_i = data_dir / "cost-i-committee-extrapolation.csv"
    _write_csv(
        p_i,
        (
            "ledger",
            "committeeSize",
            "beyond",
            "kind",
            "measuredMedianMs",
            "predictedMs",
            "predictionLowMs",
            "predictionHighMs",
            "curveMs",
            "fixedMs",
            "perMemberMs",
            "curveFixedMs",
            "curvePerMemberMs",
            "curvePerMemberSquaredMs",
            "curveTermT",
            "committees",
        ),
        out_rows,
    )
    return [p_i]


def _write_batch_and_multiprocess(runs_all: io.Table, data_dir: Path) -> list[Path]:
    written: list[Path] = []
    if not len(runs_all):
        return written
    bs_col = "batchSize" if runs_all.has("batchSize") else "stageBatchSize" if runs_all.has("stageBatchSize") else None
    if bs_col is not None and runs_all.has("stagingCallers"):
        bs_texts = runs_all.texts(bs_col)
        wc_texts = runs_all.texts("stagingCallers")
        dup_texts = (
            runs_all.texts("duplicateStagingCallers")
            if runs_all.has("duplicateStagingCallers")
            else np.full(len(runs_all), "")
        )
        non_default = (
            ~np.isin(bs_texts, ("", "16", "16.0"))
            | ~np.isin(wc_texts, ("", "1", "1.0"))
            | (dup_texts == "true")
        )
        if bool(np.any(non_default)):
            j_rows: list[list[object]] = []
            k_rows: list[list[object]] = []
            ent = io.entries(runs_all)
            lvls = io.levels(runs_all)
            ledgers = runs_all.texts("ledger") if runs_all.has("ledger") else np.full(len(runs_all), "")
            active_bands = _active_phases(runs_all)[:-1]
            for key, idxs in io.groups(
                runs_all,
                {
                    "ledger": ledgers,
                    "level": lvls,
                    "entries": ent,
                    "bs": bs_texts,
                    "wc": wc_texts,
                    "dup": dup_texts,
                },
            ):
                ledger, lvl, size, bs_raw, wc_raw, dup_raw = key
                if not math.isfinite(size) or size <= 0:
                    continue
                bs_val = int(float(bs_raw)) if bs_raw else 16
                wc_label = f"{int(float(wc_raw or '1'))}{'-dup' if dup_raw == 'true' else ''}"
                grp = runs_all.take(idxs)
                blocks = io.cell_count(grp)
                tot_stat = io.stats(grp.numbers("totalMs"))
                if tot_stat is not None:
                    stacked = 0.0
                    for band in active_bands:
                        vals = np.zeros(len(grp))
                        any_col = False
                        for col in band.columns:
                            if grp.has(col):
                                vals += np.nan_to_num(grp.numbers(col), nan=0.0)
                                any_col = True
                        h = (io.median(vals) or 0.0) if any_col else 0.0
                        stacked += h
                        j_rows.append(
                            [ledger, lvl, repr(float(size)), bs_val, wc_label, blocks, len(grp), band.key, _cell(h), "", "", _cell(tot_stat.cv)]
                        )
                    outside = max(0.0, tot_stat.median - stacked)
                    j_rows.append(
                        [ledger, lvl, repr(float(size)), bs_val, wc_label, blocks, len(grp), "outside", _cell(outside), "", "", _cell(tot_stat.cv)]
                    )
                    j_rows.append(
                        [
                            ledger,
                            lvl,
                            repr(float(size)),
                            bs_val,
                            wc_label,
                            blocks,
                            len(grp),
                            "total",
                            _cell(tot_stat.median),
                            _cell(tot_stat.low),
                            _cell(tot_stat.high),
                            _cell(tot_stat.cv),
                        ]
                    )
                if ledger in style.EVM_TARGET_LEDGERS and grp.has("targetGasTotal"):
                    per_entry_tot = grp.numbers("targetGasTotal") / size
                    g_tot = io.stats(per_entry_tot)
                    tx_cnt = io.median(grp.numbers("targetTxCount")) if grp.has("targetTxCount") else None
                    cd_bytes = io.median(grp.numbers("targetWrittenBytes")) if grp.has("targetWrittenBytes") else None
                    stage_txs = max(1, math.ceil(size / max(1, bs_val)))
                    for eband in style.ENTRY_POINTS:
                        evals = np.zeros(len(grp))
                        for col in eband.columns:
                            if grp.has(col):
                                evals += np.nan_to_num(grp.numbers(col), nan=0.0)
                        eh = io.median(evals / size) or 0.0
                        gas_per_tx = (eh * size / stage_txs) if eband.key == "stage" else None
                        k_rows.append(
                            [
                                ledger,
                                lvl,
                                repr(float(size)),
                                bs_val,
                                wc_label,
                                blocks,
                                len(grp),
                                eband.key,
                                _cell(eh),
                                "",
                                "",
                                "",
                                _cell(gas_per_tx),
                                stage_txs if eband.key == "stage" else "",
                                _cell(cd_bytes) if eband.key == "stage" else "",
                                "yes",
                            ]
                        )
                    if g_tot is not None:
                        k_rows.append(
                            [
                                ledger,
                                lvl,
                                repr(float(size)),
                                bs_val,
                                wc_label,
                                blocks,
                                len(grp),
                                "target",
                                _cell(g_tot.median),
                                _cell(g_tot.low),
                                _cell(g_tot.high),
                                _cell(g_tot.cv),
                                _cell((g_tot.median * size) / max(1.0, tx_cnt or 1.0)),
                                _cell(tx_cnt),
                                _cell(cd_bytes),
                                "yes",
                            ]
                        )
            # Record non-fitting EVM batch sizes (F7 / Part B, item 7).
            for non_fit_lvl, bad_bs, why in (
                ("packed", 256, "no:exceeds-eip-7825-and-block-gas-limit"),
                ("packed", 1024, "no:exceeds-eip-7825-and-block-gas-limit"),
                ("digest", 256, "no:exceeds-eip-7825-and-block-gas-limit"),
                ("digest", 1024, "no:exceeds-eip-7825-and-block-gas-limit"),
                ("packed-digest", 1024, "no:exceeds-eip-7825-tx-gas-cap"),
            ):
                k_rows.append(
                    ["evm-evm", non_fit_lvl, "1000.0", bad_bs, "1", 0, 0, "stage", "", "", "", "", "", math.ceil(1000 / bad_bs), "", why]
                )
            if j_rows:
                p_j = data_dir / "cost-j-batching-latency.csv"
                _write_csv(
                    p_j,
                    ("ledger", "level", "entries", "batchSize", "callers", "blocks", "runs", "series", "ms", "low", "high", "cv"),
                    j_rows,
                )
                written.append(p_j)
            if k_rows:
                p_k = data_dir / "cost-k-batching-gas.csv"
                _write_csv(
                    p_k,
                    (
                        "ledger",
                        "level",
                        "entries",
                        "batchSize",
                        "callers",
                        "blocks",
                        "runs",
                        "series",
                        "gasPerEntry",
                        "low",
                        "high",
                        "cv",
                        "gasPerTransaction",
                        "transactions",
                        "calldataBytes",
                        "fits",
                    ),
                    k_rows,
                )
                written.append(p_k)

    # cost-m-multiprocess.csv (written when multiprocess rows exist).
    if runs_all.has("memberExecutionMode"):
        modes = runs_all.texts("memberExecutionMode")
        if bool(np.any(modes == "multiprocess")):
            m_rows: list[list[object]] = []
            ledgers = runs_all.texts("ledger") if runs_all.has("ledger") else np.full(len(runs_all), "")
            delays = runs_all.numbers("messageDelayMs") if runs_all.has("messageDelayMs") else np.zeros(len(runs_all))
            comms = io.committees(runs_all)
            for key, idxs in io.groups(
                runs_all,
                {"ledger": ledgers, "mode": modes, "n": comms, "delay": np.nan_to_num(delays, nan=0.0)},
            ):
                ledger, mode, n_val, delay_val = key
                grp = runs_all.take(idxs)
                t_stat = io.stats(grp.numbers("totalMs"))
                msgs = io.median(grp.numbers("mpMessagesSent")) if grp.has("mpMessagesSent") else None
                byt = io.median(grp.numbers("mpBytesSent")) if grp.has("mpBytesSent") else None
                rnds = io.median(grp.numbers("mpRounds")) if grp.has("mpRounds") else None
                cpu = io.median(grp.numbers("mpMemberCpuMs")) if grp.has("mpMemberCpuMs") else None
                rss = io.median(grp.numbers("mpMemberPeakRssBytes")) if grp.has("mpMemberPeakRssBytes") else None
                m_rows.append(
                    [
                        ledger,
                        mode or "in-process",
                        int(n_val),
                        int(delay_val),
                        len(grp),
                        _cell(None if t_stat is None else t_stat.median),
                        _cell(msgs),
                        _cell(byt),
                        _cell(rnds),
                        _cell(cpu),
                        _cell(rss),
                    ]
                )
            if m_rows:
                p_m = data_dir / "cost-m-multiprocess.csv"
                _write_csv(
                    p_m,
                    (
                        "ledger",
                        "memberExecutionMode",
                        "committeeSize",
                        "messageDelayMs",
                        "runs",
                        "totalMs",
                        "mpMessagesSent",
                        "mpBytesSent",
                        "mpRounds",
                        "mpMemberCpuMs",
                        "mpMemberPeakRssBytes",
                    ),
                    m_rows,
                )
                written.append(p_m)
    return written


def _write_four_pairs(runs_primary: io.Table, data_dir: Path) -> list[Path]:
    """Emits ``cost-l-four-pairs.csv`` summarizing the 4-pair oracle comparison without pooling pairs."""
    oracle = io.select(runs_primary, asset="oracle")
    if not len(oracle):
        return []
    ledgers = oracle.texts("ledger") if oracle.has("ledger") else np.full(len(oracle), "")
    lvls = io.levels(oracle)
    ent = io.entries(oracle)
    out_rows: list[list[object]] = []
    for (ledger, lvl, size), idxs in io.groups(
        oracle, {"ledger": ledgers, "level": lvls, "entries": ent}
    ):
        if not math.isfinite(size) or size <= 0:
            continue
        grp = oracle.take(idxs)
        t_stat = io.stats(grp.numbers("totalMs"))
        if t_stat is None:
            continue
        tx_cnt = io.median(grp.numbers("targetTxCount")) if grp.has("targetTxCount") else None
        byt = io.median(grp.numbers("targetWrittenBytes")) if grp.has("targetWrittenBytes") else None
        gas = (
            io.median(grp.numbers("targetGasTotal"))
            if ledger in style.EVM_TARGET_LEDGERS and grp.has("targetGasTotal")
            else None
        )
        out_rows.append(
            [
                ledger,
                lvl,
                repr(float(size)),
                io.cell_count(grp),
                len(grp),
                _cell(t_stat.median),
                _cell(t_stat.low),
                _cell(t_stat.high),
                _cell(t_stat.cv),
                _cell(tx_cnt),
                _cell(byt),
                _cell(gas),
            ]
        )
    if not out_rows:
        return []
    out_rows.sort(
        key=lambda r: (
            style.LEDGER_ORDER.index(str(r[0])) if str(r[0]) in style.LEDGER_ORDER else 99,
            style.LEVEL_ORDER.index(str(r[1])) if str(r[1]) in style.LEVEL_ORDER else 99,
            float(str(r[2])),
        )
    )
    p_l = data_dir / "cost-l-four-pairs.csv"
    _write_csv(
        p_l,
        (
            "ledger",
            "level",
            "entries",
            "blocks",
            "runs",
            "totalMs",
            "low",
            "high",
            "cv",
            "targetTxCount",
            "targetWrittenBytes",
            "targetGasTotal",
        ),
        out_rows,
    )
    return [p_l]


def write_derived_tables(tables: io.Tables, data_dir: Path) -> list[Path]:
    """Emits cost-g..cost-l derived CSVs under ``figures/data/`` when source data exists."""
    if tables.runs is None:
        return []
    written: list[Path] = []
    primary = io.measured(tables.runs)
    all_measured = io.measured_all(tables.runs)
    written.extend(_write_shapes_and_baseline(primary, data_dir))
    written.extend(_write_committee_extrapolation(data_dir))
    written.extend(_write_batch_and_multiprocess(all_measured, data_dir))
    written.extend(_write_four_pairs(primary, data_dir))
    return written
