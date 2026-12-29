#!/usr/bin/env python3
"""Parse on-device `msprof op` CSVs and CPU `msprof op simulator` trace/CSV outputs
into a compact JSON diagnostic report with an ASCII steady-state pipeline Gantt chart.
Zero external dependencies (Python 3 standard library only).
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import re
import statistics
from pathlib import Path
from typing import Any


def _to_float(val: Any) -> float | None:
    if val is None:
        return None
    s = str(val).strip()
    if not s or s.upper() in {"NA", "N/A", "NAN", "NONE", "-"}:
        return None
    try:
        num = float(s)
        return num if math.isfinite(num) else None
    except ValueError:
        return None


def _norm_key(key: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", key.strip().lower()).strip("_")


def _read_csv_rows(path: Path | None) -> list[dict[str, str]]:
    if path is None or not path.is_file():
        return []
    text = path.read_text(encoding="utf-8-sig", errors="replace").strip()
    if not text:
        return []
    rows: list[dict[str, str]] = []
    reader = csv.DictReader(text.splitlines())
    for raw in reader:
        norm = {_norm_key(k): (v.strip() if isinstance(v, str) else "") for k, v in raw.items() if k}
        if any(v for v in norm.values()):
            rows.append(norm)
    return rows


def _pick_num(row: dict[str, str], candidates: list[str]) -> float | None:
    for key in candidates:
        nk = _norm_key(key)
        if nk in row:
            v = _to_float(row[nk])
            if v is not None:
                return v
    for key in candidates:
        nk = _norm_key(key)
        for rk, rv in row.items():
            if nk in rk:
                v = _to_float(rv)
                if v is not None:
                    return v
    return None


def _pick_str(row: dict[str, str], candidates: list[str]) -> str | None:
    for key in candidates:
        nk = _norm_key(key)
        if nk in row and row[nk] and row[nk].upper() not in {"NA", "N/A"}:
            return row[nk]
    return None


def _avg(values: list[float]) -> float | None:
    return round(sum(values) / len(values), 6) if values else None


def _find_file(root: Path | None, pattern: str) -> Path | None:
    if root is None or not root.exists():
        return None
    matches = sorted(root.rglob(pattern))
    return matches[0] if matches else None


def _extract_stdout_reports(stdout: str) -> tuple[str | None, list[str], dict[str, Any]]:
    roofline_summary = None
    m_roof = re.search(
        r"RoofLine Summary Report:\s*(.*?)(?:\n\[INFO\]|\n===|\Z)", stdout, re.S | re.I
    )
    if m_roof:
        lines = [ln.strip() for ln in m_roof.group(1).splitlines() if ln.strip()]
        if lines:
            roofline_summary = " ; ".join(lines[:4])

    advice: list[str] = []
    m_perf = re.search(
        r"Performance Summary Report:\s*(.*?)(?:\n\[INFO\]|\n===|\Z)", stdout, re.S | re.I
    )
    if m_perf:
        for ln in m_perf.group(1).splitlines():
            clean = re.sub(r"^\d+\)\s*", "", ln.strip())
            if clean:
                advice.append(clean)

    basic_fallback: dict[str, Any] = {}
    for label, key in [
        (r"Op Name:\s*(.+)", "opName"),
        (r"Op Type:\s*(.+)", "opType"),
        (r"Task Duration\(us\):\s*([0-9.eE+-]+)", "deviceTaskDurationUs"),
        (r"Block Dim:\s*(\d+)", "blockDim"),
        (r"Current Freq:\s*([0-9.]+)", "currentFreqMhz"),
        (r"Rated Freq:\s*([0-9.]+)", "ratedFreqMhz"),
    ]:
        m = re.search(label, stdout)
        if m:
            raw = m.group(1).strip()
            if key in {"deviceTaskDurationUs", "currentFreqMhz", "ratedFreqMhz"}:
                v = _to_float(raw)
                if v is not None:
                    basic_fallback[key] = v
            elif key == "blockDim":
                basic_fallback[key] = int(raw)
            else:
                basic_fallback[key] = raw
    return roofline_summary, advice, basic_fallback


def parse_device_diagnostics(
    dev_dir: Path | None,
    dev_log: str,
    host_median_us: float | None,
    min_bytes: float | None,
    ops: float | None,
    b_peak: float | None,
    p_peak: float | None,
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    roofline_summary, advice, fallback = _extract_stdout_reports(dev_log)
    out.update(fallback)

    basic_rows = _read_csv_rows(_find_file(dev_dir, "OpBasicInfo.csv"))
    if basic_rows:
        r0 = basic_rows[0]
        if v := _pick_str(r0, ["op_name", "name"]):
            out["opName"] = v
        if v := _pick_str(r0, ["op_type", "type"]):
            out["opType"] = v
        if (v := _pick_num(r0, ["task_duration_us", "task_duration"])) is not None:
            out["deviceTaskDurationUs"] = round(v, 4)
        if (v := _pick_num(r0, ["block_dim"])) is not None:
            out["blockDim"] = int(v)
        if (v := _pick_num(r0, ["current_freq", "cur_freq"])) is not None:
            out["currentFreqMhz"] = v
        if (v := _pick_num(r0, ["rated_freq"])) is not None:
            out["ratedFreqMhz"] = v

    dev_us = out.get("deviceTaskDurationUs")
    if host_median_us is not None:
        out["hostEventMedianUs"] = round(host_median_us, 4)
        if isinstance(dev_us, (int, float)):
            out["launchOverheadUs"] = round(max(0.0, host_median_us - dev_us), 4)

    # PipeUtilization.csv -> coreImbalance + pipeDetails
    pipe_rows = _read_csv_rows(_find_file(dev_dir, "PipeUtilization.csv"))
    core_times: list[tuple[int, float]] = []
    pipe_acc: dict[str, list[float]] = {
        "mte2ActiveBwGBs": [],
        "mte3ActiveBwGBs": [],
        "scalarMte2StallUs": [],
        "scalarMte3StallUs": [],
        "scalarUbStallUs": [],
        "scalarVectorStallUs": [],
        "scalarWaitUs": [],
        "vecRatio": [],
        "cubeRatio": [],
        "scalarRatio": [],
        "mte2Ratio": [],
        "mte3Ratio": [],
    }
    for idx, row in enumerate(pipe_rows):
        bid_val = _pick_num(row, ["block_id"])
        bid = int(bid_val) if bid_val is not None else idx
        ct = _pick_num(row, ["aiv_time_us", "aic_time_us", "aicore_time_us"])
        if ct is not None and ct > 0:
            core_times.append((bid, ct))
        for dst, cols in [
            ("mte2ActiveBwGBs", ["aiv_mte2_active_bw_gb_s", "aic_mte2_active_bw_gb_s"]),
            ("mte3ActiveBwGBs", ["aiv_mte3_active_bw_gb_s", "aic_mte3_active_bw_gb_s"]),
            ("scalarMte2StallUs", ["aiv_scalar_mte2_stall_time_us", "aic_scalar_mte2_stall_time_us"]),
            ("scalarMte3StallUs", ["aiv_scalar_mte3_stall_time_us", "aic_scalar_mte3_stall_time_us"]),
            ("scalarUbStallUs", ["aiv_scalar_stall_by_ub_time_us"]),
            ("scalarVectorStallUs", ["aiv_scalar_vector_stall_time_us"]),
            ("scalarWaitUs", ["aiv_scalar_wait_time_us", "aic_scalar_wait_time_us"]),
            ("vecRatio", ["aiv_vec_ratio"]),
            ("cubeRatio", ["aic_cube_ratio"]),
            ("scalarRatio", ["aiv_scalar_ratio", "aic_scalar_ratio"]),
            ("mte2Ratio", ["aiv_mte2_ratio", "aic_mte2_ratio"]),
            ("mte3Ratio", ["aiv_mte3_ratio", "aic_mte3_ratio"]),
        ]:
            val = _pick_num(row, cols)
            if val is not None:
                pipe_acc[dst].append(val)

    if core_times:
        vals = [t for _, t in core_times]
        min_t = min(vals)
        max_bid, max_t = max(core_times, key=lambda pair: pair[1])
        out["coreImbalance"] = {
            "activeBlocks": len(core_times),
            "minCoreTimeUs": round(min_t, 4),
            "medianCoreTimeUs": round(statistics.median(vals), 4),
            "maxCoreTimeUs": round(max_t, 4),
            "imbalanceRatio": round(max_t / min_t, 4) if min_t > 0 else 1.0,
            "slowestBlockId": max_bid,
        }
    pipe_details = {k: _avg(v) for k, v in pipe_acc.items() if v}
    if pipe_details:
        out["pipeDetails"] = pipe_details

    # ResourceConflictRatio.csv
    rc_rows = _read_csv_rows(_find_file(dev_dir, "ResourceConflictRatio.csv"))
    rc_acc: dict[str, list[float]] = {
        "vecTotalConflictRatio": [],
        "vecBankgroupConflictRatio": [],
        "vecBankConflictRatio": [],
        "vecRescConflictRatio": [],
        "vecMteConflictRatio": [],
        "vecWaitRatio": [],
        "mte2WaitRatio": [],
        "mte3WaitRatio": [],
        "cubeWaitRatio": [],
        "mte1WaitRatio": [],
    }
    for row in rc_rows:
        for dst, cols in [
            ("vecTotalConflictRatio", ["aiv_vec_total_cflt_ratio"]),
            ("vecBankgroupConflictRatio", ["aiv_vec_bankgroup_cflt_ratio"]),
            ("vecBankConflictRatio", ["aiv_vec_bank_cflt_ratio"]),
            ("vecRescConflictRatio", ["aiv_vec_resc_cflt_ratio"]),
            ("vecMteConflictRatio", ["aiv_vec_mte_cflt_ratio"]),
            ("vecWaitRatio", ["aiv_vec_wait_ratio"]),
            ("mte2WaitRatio", ["aiv_mte2_wait_ratio", "aic_mte2_wait_ratio"]),
            ("mte3WaitRatio", ["aiv_mte3_wait_ratio", "aic_mte3_wait_ratio"]),
            ("cubeWaitRatio", ["aic_cube_wait_ratio"]),
            ("mte1WaitRatio", ["aic_mte1_wait_ratio"]),
        ]:
            val = _pick_num(row, cols)
            if val is not None:
                rc_acc[dst].append(val)
    rc_summary = {k: _avg(v) for k, v in rc_acc.items() if v}
    if rc_summary:
        out["resourceConflict"] = rc_summary

    # MemoryUB.csv + L2Cache.csv + Memory.csv
    mem_details: dict[str, Any] = {}
    ub_rows = _read_csv_rows(_find_file(dev_dir, "MemoryUB.csv"))
    for dst, cols in [
        ("ubReadBwVectorGBs", ["aiv_ub_read_bw_vector_gb_s"]),
        ("ubWriteBwVectorGBs", ["aiv_ub_write_bw_vector_gb_s"]),
        ("ubReadBwScalarGBs", ["aiv_ub_read_bw_scalar_gb_s"]),
        ("ubWriteBwScalarGBs", ["aiv_ub_write_bw_scalar_gb_s"]),
    ]:
        vals = [v for r in ub_rows if (v := _pick_num(r, cols)) is not None]
        if vals:
            mem_details[dst] = _avg(vals)

    l2_rows = _read_csv_rows(_find_file(dev_dir, "L2Cache.csv"))
    for dst, cols in [
        ("l2ReadHitRatePct", ["aiv_read_hit_rate", "aic_read_hit_rate"]),
        ("l2WriteHitRatePct", ["aiv_write_hit_rate", "aic_write_hit_rate"]),
        ("l2TotalHitRatePct", ["aiv_total_hit_rate", "aic_total_hit_rate"]),
    ]:
        vals = [v for r in l2_rows if (v := _pick_num(r, cols)) is not None]
        if vals:
            mem_details[dst] = _avg(vals)

    mem_rows = _read_csv_rows(_find_file(dev_dir, "Memory.csv"))
    gm_read_total = 0.0
    gm_write_total = 0.0
    for row in mem_rows:
        for rk, rv in row.items():
            num = _to_float(rv)
            if num is None or num < 0:
                continue
            mult = 1024.0 * 1024.0 if "_mb" in rk else (1024.0 if "_kb" in rk else 1.0)
            if ("gm" in rk or "main_mem" in rk or "hbm" in rk) and "read" in rk and "byte" in rk:
                gm_read_total += num * mult
            elif ("gm" in rk or "main_mem" in rk or "hbm" in rk) and "write" in rk and "byte" in rk:
                gm_write_total += num * mult
    if gm_read_total + gm_write_total > 0:
        total_gm = gm_read_total + gm_write_total
        mem_details["actualGmReadBytes"] = round(gm_read_total, 2)
        mem_details["actualGmWriteBytes"] = round(gm_write_total, 2)
        mem_details["actualGmTotalBytes"] = round(total_gm, 2)
        if min_bytes and min_bytes > 0:
            mem_details["memoryAmplification"] = round(total_gm / min_bytes, 4)
    if mem_details:
        out["memoryDetails"] = mem_details

    # ArithmeticUtilization.csv
    arith_rows = _read_csv_rows(_find_file(dev_dir, "ArithmeticUtilization.csv"))
    arith_summary: dict[str, Any] = {}
    for dst, cols in [
        ("cubeMacRatio", ["aic_mac_ratio", "mac_ratio"]),
        ("vecFp16Ratio", ["aiv_vec_fp16_ratio", "vec_fp16_ratio"]),
        ("vecFp32Ratio", ["aiv_vec_fp32_ratio", "vec_fp32_ratio"]),
        ("vecInt32Ratio", ["aiv_vec_int32_ratio", "vec_int32_ratio"]),
    ]:
        vals = [v for r in arith_rows if (v := _pick_num(r, cols)) is not None]
        if vals:
            arith_summary[dst] = _avg(vals)
    if arith_summary:
        out["arithmeticDetails"] = arith_summary

    # Roofline computation
    if isinstance(dev_us, (int, float)) and dev_us > 0 and min_bytes and min_bytes > 0:
        t_sec = dev_us * 1e-6
        bw_bytes_s = min_bytes / t_sec
        rf: dict[str, Any] = {
            "effectiveBandwidthGBs": round(bw_bytes_s / 1e9, 2),
        }
        if b_peak and b_peak > 0:
            rf["tMemFloorUs"] = round((min_bytes / b_peak) * 1e6, 4)
            rf["mbuPct"] = round((bw_bytes_s / b_peak) * 100.0, 2)
        if ops and ops > 0:
            rf["operationalIntensity"] = round(ops / min_bytes, 4)
            if p_peak and p_peak > 0:
                rf["tComputeFloorUs"] = round((ops / p_peak) * 1e6, 4)
                rf["mfuPct"] = round(((ops / t_sec) / p_peak) * 100.0, 3)
        out["roofline"] = rf

    if roofline_summary:
        out["rooflineSummary"] = roofline_summary
    if advice:
        out["performanceAdvice"] = advice
    return out


def _merge_intervals(intervals: list[tuple[float, float]]) -> list[tuple[float, float]]:
    if not intervals:
        return []
    ordered = sorted(intervals, key=lambda p: (p[0], p[1]))
    merged: list[tuple[float, float]] = [ordered[0]]
    for s, e in ordered[1:]:
        ps, pe = merged[-1]
        if s <= pe:
            if e > pe:
                merged[-1] = (ps, e)
        else:
            merged.append((s, e))
    return merged


def _interval_length(intervals: list[tuple[float, float]]) -> float:
    return sum(max(0.0, e - s) for s, e in _merge_intervals(intervals))


def _clip_intervals(
    intervals: list[tuple[float, float]], lo: float, hi: float
) -> list[tuple[float, float]]:
    clipped: list[tuple[float, float]] = []
    for s, e in intervals:
        cs = max(s, lo)
        ce = min(e, hi)
        if ce > cs:
            clipped.append((cs, ce))
    return clipped


def _round_int(value: float) -> int:
    return int(math.floor(value + 0.5))


_SEMANTIC_DETAIL_LABELS = {
    "pipe": "PIPE",
    "triggerpipe": "TRIGGERPIPE",
    "flagid": "FLAGID",
    "src": "Src",
    "dst": "Dst",
    "dtype": "dtype",
}
_SEMANTIC_DETAIL_RE = re.compile(
    r"\b(PIPE|TRIGGERPIPE|FLAGID|Src|Dst|dtype)\s*:\s*([^\s,;|]+)", re.I
)
_NOISE_FIELD_RE = re.compile(
    r"\b(?:XD|XN|XM|XI|XJ|IMM|id)\s*:\s*(?:0x[0-9a-fA-F]+|[^\s,;|]+)", re.I
)
_NOISE_VALUE_RE = re.compile(r"\b(?:XD|XN|XM|XI|XJ|IMM|id)\s*:\s*[^\s,;|]+", re.I)
_HEX_RE = re.compile(r"\b0x[0-9a-fA-F]+\b", re.I)


def _normalize_instr_detail(raw: str) -> str:
    trimmed = raw.strip()
    if not trimmed:
        return ""
    semantic: list[str] = []
    for match in _SEMANTIC_DETAIL_RE.finditer(trimmed):
        raw_label = match.group(1)
        canonical = _SEMANTIC_DETAIL_LABELS.get(raw_label.lower(), raw_label)
        value = _NOISE_VALUE_RE.sub("", match.group(2))
        value = re.sub(r"[)\]}]+$", "", value)
        semantic.append(f"{canonical}:{value}" if value else canonical)
    if semantic:
        return " ".join(semantic)[:72]
    cleaned = _NOISE_FIELD_RE.sub(" ", trimmed)
    cleaned = _HEX_RE.sub(" ", cleaned)
    cleaned = re.sub(r"[|;,]+", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:72]


_COMPOSITE_LOCATION_RE = re.compile(r"^(.*?):(\d+)(?::\d+)?$")
_PAREN_LOCATION_RE = re.compile(r"^(.*)\((\d+)\)$")


def _parse_composite_location(value: str) -> tuple[str, int | None]:
    trimmed = value.strip()
    match = _COMPOSITE_LOCATION_RE.match(trimmed)
    if match and match.group(1).strip():
        return match.group(1).strip(), int(match.group(2))
    match = _PAREN_LOCATION_RE.match(trimmed)
    if match and match.group(1).strip():
        return match.group(1).strip(), int(match.group(2))
    return trimmed, None


def _render_ascii_gantt(
    pipe_intervals: dict[str, list[tuple[float, float]]],
    seg_lo: float,
    seg_hi: float,
    cols: int = 48,
    unit_label: str = "cycles",
) -> str:
    span = seg_hi - seg_lo
    if span <= 0 or not pipe_intervals:
        return ""
    preferred_order = ["SCALAR", "VECTOR", "CUBE", "MTE1", "MTE2", "MTE3", "FIXPIPE", "SCALARLDST"]
    active_pipes = [
        p for p in preferred_order if p in pipe_intervals and _clip_intervals(pipe_intervals[p], seg_lo, seg_hi)
    ]
    for p in sorted(pipe_intervals.keys()):
        if p not in active_pipes and _clip_intervals(pipe_intervals[p], seg_lo, seg_hi):
            active_pipes.append(p)
    active_pipes = active_pipes[:6]
    if not active_pipes:
        return ""

    bucket_w = span / cols
    lines = [
        f"Steady-State Pipe Timeline ({seg_lo:.1f}..{seg_hi:.1f} {unit_label} | █>=65% ▓>=25% ░>0% ·=idle)"
    ]
    for pipe in active_pipes:
        clipped = _merge_intervals(_clip_intervals(pipe_intervals[pipe], seg_lo, seg_hi))
        chars: list[str] = []
        for idx in range(cols):
            b_lo = seg_lo + idx * bucket_w
            b_hi = b_lo + bucket_w
            occ = _interval_length(_clip_intervals(clipped, b_lo, b_hi)) / bucket_w
            if occ >= 0.65:
                chars.append("█")
            elif occ >= 0.25:
                chars.append("▓")
            elif occ > 0.0:
                chars.append("░")
            else:
                chars.append("·")
        lines.append(f"{pipe:<10} |{''.join(chars)}|")
    return "\n".join(lines)


def parse_simulator_outputs(
    sim_dir: Path | None,
    sim_log: str,
    core_id: int,
    soc_version: str | None,
    freq_mhz: float | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "coreId": core_id,
    }
    if soc_version:
        out["socVersion"] = soc_version

    m_core = re.search(
        r"core\d+[^\n]*?duration_time\s*\(us\)\s*[:=]?\s*([0-9.eE+-]+)[^\n]*?running_time\s*\(us\)\s*[:=]?\s*([0-9.eE+-]+)",
        sim_log,
        re.I,
    )
    if m_core:
        out["durationUs"] = float(m_core.group(1))
        out["runningUs"] = float(m_core.group(2))
    else:
        m_bare = re.search(r"core\d+\.\S+\s+([0-9.]+)\s+([0-9.]+)", sim_log)
        if m_bare:
            out["durationUs"] = float(m_bare.group(1))
            out["runningUs"] = float(m_bare.group(2))
        else:
            m_dur = re.search(r"duration_time\s*\(us\)\s*[:=]?\s*([0-9.eE+-]+)", sim_log, re.I)
            m_run = re.search(r"running_time\s*\(us\)\s*[:=]?\s*([0-9.eE+-]+)", sim_log, re.I)
            if m_dur:
                out["durationUs"] = float(m_dur.group(1))
            if m_run:
                out["runningUs"] = float(m_run.group(1))
    m_tick = re.search(r"Total tick:\s*(\d+)", sim_log)
    if m_tick:
        out["totalCycles"] = int(m_tick.group(1))
    duration_us_val = out.get("durationUs")
    total_cycles_val = out.get("totalCycles")
    if (
        isinstance(duration_us_val, (int, float))
        and duration_us_val > 0
        and isinstance(total_cycles_val, (int, float))
        and total_cycles_val > 0
    ):
        cycles_per_us_fallback = total_cycles_val / duration_us_val
    elif isinstance(freq_mhz, (int, float)) and freq_mhz > 0:
        cycles_per_us_fallback = float(freq_mhz)
    else:
        cycles_per_us_fallback = 1800.0

    # 1) instr_exe.csv -> Top-10 instructions / sync hotspots
    instr_file = _find_file(sim_dir, f"*core{core_id}*_instr_exe.csv") or _find_file(
        sim_dir, "*_instr_exe.csv"
    )
    instr_rows = _read_csv_rows(instr_file)
    agg_instr: dict[tuple[str, str, str], dict[str, Any]] = {}
    total_instr_cycles = 0.0
    for row in instr_rows:
        instr = row.get("instr") or "UNKNOWN"
        pipe = (row.get("pipe") or "OTHER").upper()
        cycles = _to_float(row.get("cycles")) or 0.0
        calls = int(_to_float(row.get("call_count")) or 0)
        run_us = _to_float(row.get("running_time_us")) or 0.0
        detail_raw = row.get("detail") or ""
        detail_clean = _normalize_instr_detail(detail_raw)
        total_instr_cycles += cycles
        key = (instr, pipe, detail_clean)
        entry = agg_instr.setdefault(
            key,
            {"instr": instr, "pipe": pipe, "callCount": 0, "cycles": 0.0, "runningUs": 0.0, "detail": detail_clean},
        )
        entry["callCount"] += calls
        entry["cycles"] += cycles
        entry["runningUs"] += run_us

    if agg_instr:
        denom = total_instr_cycles if total_instr_cycles > 0 else 1.0
        top_instr = sorted(agg_instr.values(), key=lambda x: x["cycles"], reverse=True)[:10]
        out["topInstructions"] = [
            {
                "instr": e["instr"],
                "pipe": e["pipe"],
                "callCount": e["callCount"],
                "cycles": round(e["cycles"], 1),
                "cycleSharePct": round(e["cycles"] / denom * 100.0, 2),
                "runningUs": round(e["runningUs"], 4),
                **({"detail": e["detail"]} if e["detail"] else {}),
            }
            for e in top_instr
        ]

    # 2) code_exe.csv -> Top-10 source lines (requires -g)
    code_file = _find_file(sim_dir, f"*core{core_id}*_code_exe.csv") or _find_file(
        sim_dir, "*_code_exe.csv"
    )
    code_rows = _read_csv_rows(code_file)
    agg_code: dict[tuple[str, int], dict[str, Any]] = {}
    total_code_cycles = 0.0
    for row in code_rows:
        file_raw = _pick_str(row, ["file", "file_name", "source_file", "code_file"])
        line_num = _pick_num(row, ["line", "line_no", "line_num"])
        if not file_raw or line_num is None:
            composite = _pick_str(row, ["code", "source", "location"])
            if not composite and file_raw and ":" in file_raw:
                composite = file_raw
            if composite:
                parsed_file, parsed_line = _parse_composite_location(composite)
                if not file_raw:
                    file_raw = parsed_file
                if line_num is None and parsed_line is not None:
                    line_num = float(parsed_line)
        cycles = _pick_num(row, ["cycles", "cycle"])
        running_us = _pick_num(row, ["running_time_us", "running_time", "time_us"])
        call_count = _pick_num(row, ["call_count", "calls"])
        if cycles is None or cycles <= 0:
            if running_us is not None and running_us > 0:
                cycles = running_us * cycles_per_us_fallback
            elif call_count is not None and call_count > 0:
                cycles = call_count
        if not file_raw or line_num is None or cycles is None or cycles <= 0:
            continue
        short_file = Path(file_raw.replace("\\", "/")).name
        key = (short_file, int(line_num))
        total_code_cycles += cycles
        entry = agg_code.setdefault(
            key, {"file": short_file, "line": int(line_num), "cycles": 0.0}
        )
        entry["cycles"] += cycles

    out["debugSymbolsAvailable"] = len(agg_code) > 0
    if agg_code:
        denom = total_code_cycles if total_code_cycles > 0 else 1.0
        top_lines = sorted(agg_code.values(), key=lambda x: x["cycles"], reverse=True)[:10]
        out["topSourceLines"] = [
            {
                "file": e["file"],
                "line": e["line"],
                "cycles": round(e["cycles"], 1),
                "cycleSharePct": round(e["cycles"] / denom * 100.0, 2),
            }
            for e in top_lines
        ]

    # 3) trace.json -> Pipe intervals, overlap, Prologue/Steady/Epilogue & ASCII Gantt
    trace_file = _find_file(sim_dir, f"*core{core_id}*/trace.json") or _find_file(
        sim_dir, "trace.json"
    )
    if trace_file and trace_file.is_file() and trace_file.stat().st_size <= 32 * 1024 * 1024:
        try:
            trace_data = json.loads(trace_file.read_text(encoding="utf-8-sig", errors="replace"))
        except json.JSONDecodeError:
            trace_data = {}
        events = trace_data.get("traceEvents", []) if isinstance(trace_data, dict) else []
        pid_to_pipe: dict[Any, str] = {}
        for ev in events:
            if isinstance(ev, dict) and ev.get("ph") == "M" and ev.get("name") == "process_name":
                name = str((ev.get("args") or {}).get("name") or "").strip().upper()
                if name:
                    pid_to_pipe[ev.get("pid")] = name

        pipe_intervals: dict[str, list[tuple[float, float]]] = {}
        pipe_counts: dict[str, int] = {}
        all_intervals: list[tuple[float, float]] = []
        min_ts = math.inf
        max_end = -math.inf

        for ev in events:
            if not isinstance(ev, dict) or ev.get("ph") != "X":
                continue
            ts = _to_float(ev.get("ts"))
            dur = _to_float(ev.get("dur"))
            if ts is None or dur is None or dur <= 0:
                continue
            pipe = pid_to_pipe.get(ev.get("pid"), str(ev.get("cat") or "OTHER").upper())
            end = ts + dur
            pipe_intervals.setdefault(pipe, []).append((ts, end))
            pipe_counts[pipe] = pipe_counts.get(pipe, 0) + 1
            all_intervals.append((ts, end))
            if ts < min_ts:
                min_ts = ts
            if end > max_end:
                max_end = end

        if all_intervals and max_end > min_ts:
            wall = max_end - min_ts
            union_active = _interval_length(all_intervals)
            trace_in_us = (
                isinstance(duration_us_val, (int, float))
                and duration_us_val > 0
                and abs(wall - duration_us_val) / duration_us_val < 0.6
            ) or (
                wall < 10_000
                and isinstance(total_cycles_val, (int, float))
                and total_cycles_val > wall * 10
            )
            if trace_in_us:
                if (
                    isinstance(duration_us_val, (int, float))
                    and duration_us_val > 0
                    and isinstance(total_cycles_val, (int, float))
                    and total_cycles_val > 0
                ):
                    cycles_per_unit = total_cycles_val / duration_us_val
                elif isinstance(freq_mhz, (int, float)) and freq_mhz > 0:
                    cycles_per_unit = float(freq_mhz)
                else:
                    cycles_per_unit = 1800.0
            else:
                cycles_per_unit = 1.0

            def _scale(raw: float) -> Any:
                return _round_int(raw * cycles_per_unit) if trace_in_us else round(raw, 2)

            pipes_summary: list[dict[str, Any]] = []
            sum_pipe_active = 0.0
            for pipe, ivs in sorted(pipe_intervals.items()):
                act = _interval_length(ivs)
                sum_pipe_active += act
                pipes_summary.append(
                    {
                        "pipe": pipe,
                        "activeCycles": _scale(act),
                        "activeRatio": round(act / wall, 4),
                        "instrCount": pipe_counts.get(pipe, 0),
                    }
                )
            pipes_summary.sort(key=lambda x: x["activeCycles"], reverse=True)
            bubble = max(0.0, wall - union_active)
            total_wall_cycles = _scale(wall)
            union_active_cycles = _scale(union_active)
            sum_pipe_active_cycles = (
                sum(p["activeCycles"] for p in pipes_summary)
                if trace_in_us
                else round(sum_pipe_active, 2)
            )
            bubble_cycles = (
                max(0, total_wall_cycles - union_active_cycles)
                if trace_in_us
                else round(bubble, 2)
            )
            out["pipes"] = pipes_summary
            out["overlap"] = {
                "totalWallCycles": total_wall_cycles,
                "unionActiveCycles": union_active_cycles,
                "sumPipeActiveCycles": sum_pipe_active_cycles,
                "concurrencyRatio": round(sum_pipe_active / max(1.0, union_active), 3)
                if union_active > 0
                else 0.0,
                "bubbleCycles": bubble_cycles,
                "bubbleRatio": round(bubble / wall, 4),
                "theoreticalNoBubbleCycles": union_active_cycles,
                "potentialSpeedupRatio": round(wall / max(1.0, union_active), 3)
                if union_active > 0
                else 1.0,
            }

            # 20% Prologue / 60% Steady-State / 20% Epilogue split
            s_lo = min_ts + 0.2 * wall
            s_hi = min_ts + 0.8 * wall
            s_span = s_hi - s_lo
            s_union = _interval_length(_clip_intervals(all_intervals, s_lo, s_hi))
            s_sum = 0.0
            s_shares: dict[str, float] = {}
            for pipe, ivs in pipe_intervals.items():
                act = _interval_length(_clip_intervals(ivs, s_lo, s_hi))
                s_sum += act
                if act > 0 and s_span > 0:
                    s_shares[pipe] = round(act / s_span, 4)
            out["segments"] = {
                "prologueCycles": _scale(0.2 * wall),
                "steadyStateCycles": _scale(s_span),
                "epilogueCycles": _scale(0.2 * wall),
                "steadyStateOverlapRatio": round(s_sum / s_union, 3) if s_union > 0 else 0.0,
                "steadyStateBubbleRatio": round(max(0.0, s_span - s_union) / s_span, 4) if s_span > 0 else 0.0,
                "steadyStatePipeShares": s_shares,
            }
            out["asciiTimeline"] = _render_ascii_gantt(
                pipe_intervals,
                s_lo,
                s_hi,
                cols=48,
                unit_label="us" if trace_in_us else "cycles",
            )

    return out


def build_combined_insights(device: dict[str, Any], sim: dict[str, Any]) -> list[str]:
    insights: list[str] = []
    imb = device.get("coreImbalance") or {}
    if isinstance(imb.get("imbalanceRatio"), (int, float)) and imb["imbalanceRatio"] > 1.15:
        insights.append(
            f"Multi-core load imbalance detected (max/min={imb['imbalanceRatio']}x, slowest block={imb.get('slowestBlockId')}); rebalance per-core work."
        )
    mem = device.get("memoryDetails") or {}
    if isinstance(mem.get("memoryAmplification"), (int, float)) and mem["memoryAmplification"] > 1.2:
        insights.append(
            f"GM traffic amplification={mem['memoryAmplification']}x (>1.2x); check redundant passes or uncached weight reloads."
        )
    rc = device.get("resourceConflict") or {}
    bank_cflt = (rc.get("vecBankConflictRatio") or 0.0) + (rc.get("vecBankgroupConflictRatio") or 0.0)
    if bank_cflt > 0.05:
        insights.append(
            f"UB bank/bankgroup conflict ratio={bank_cflt:.3f} (>5%); stagger UB buffer offsets."
        )
    seg = sim.get("segments") or {}
    if isinstance(seg.get("steadyStateBubbleRatio"), (int, float)) and seg["steadyStateBubbleRatio"] > 0.12:
        top_instr = (sim.get("topInstructions") or [{}])[0]
        insights.append(
            f"Steady-state pipeline bubble={seg['steadyStateBubbleRatio']*100:.1f}%; inspect top hotspot {top_instr.get('instr', 'N/A')} ({top_instr.get('pipe', '')})."
        )
    if (
        isinstance(device.get("launchOverheadUs"), (int, float))
        and isinstance(device.get("deviceTaskDurationUs"), (int, float))
        and device["deviceTaskDurationUs"] > 0
        and device["launchOverheadUs"] > device["deviceTaskDurationUs"] * 2
    ):
        insights.append(
            f"Host launch overhead ({device['launchOverheadUs']}us) dominates device kernel time ({device['deviceTaskDurationUs']}us); operator is launch/latency-bound at this shape."
        )
    return insights


def main() -> int:
    ap = argparse.ArgumentParser(description="Parse dual-track Ascend profiling outputs")
    ap.add_argument("--dev-dir", type=Path, default=None)
    ap.add_argument("--sim-dir", type=Path, default=None)
    ap.add_argument("--dev-log", type=Path, default=None)
    ap.add_argument("--sim-log", type=Path, default=None)
    ap.add_argument("--core-id", type=int, default=0)
    ap.add_argument("--soc-version", type=str, default=None)
    ap.add_argument("--mode", type=str, default="both")
    ap.add_argument("--device-rc", type=int, default=0)
    ap.add_argument("--sim-rc", type=int, default=0)
    ap.add_argument("--wall-sec", type=int, default=0)
    ap.add_argument("--dev-sec", type=int, default=0)
    ap.add_argument("--sim-sec", type=int, default=0)
    ap.add_argument("--min-bytes", type=float, default=None)
    ap.add_argument("--ops", type=float, default=None)
    ap.add_argument("--b-peak", type=float, default=None)
    ap.add_argument("--p-peak", type=float, default=None)
    ap.add_argument("--host-median-us", type=float, default=None)
    ap.add_argument("--freq-mhz", type=float, default=None)
    ap.add_argument("--output-json", type=Path, default=None)
    args = ap.parse_args()

    dev_log = args.dev_log.read_text(encoding="utf-8", errors="replace") if args.dev_log and args.dev_log.is_file() else ""
    sim_log = args.sim_log.read_text(encoding="utf-8", errors="replace") if args.sim_log and args.sim_log.is_file() else ""

    device = (
        parse_device_diagnostics(
            args.dev_dir, dev_log, args.host_median_us, args.min_bytes, args.ops, args.b_peak, args.p_peak
        )
        if args.mode in {"both", "device"}
        else {}
    )
    simulator = (
        parse_simulator_outputs(
            args.sim_dir, sim_log, args.core_id, args.soc_version, freq_mhz=args.freq_mhz
        )
        if args.mode in {"both", "sim"}
        else {}
    )

    report = {
        "status": {
            "mode": args.mode,
            "deviceExitCode": args.device_rc,
            "simExitCode": args.sim_rc,
            "wallElapsedSec": args.wall_sec,
            "deviceElapsedSec": args.dev_sec,
            "simElapsedSec": args.sim_sec,
        },
        "device": device,
        "simulator": simulator,
        "insights": build_combined_insights(device, simulator),
    }
    encoded = json.dumps(report, ensure_ascii=False, indent=2)
    if args.output_json:
        args.output_json.parent.mkdir(parents=True, exist_ok=True)
        args.output_json.write_text(encoded + "\n", encoding="utf-8")
    print(encoded)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
