#!/usr/bin/env python3
"""Reduce only the outer independent loop dimension (rows/batch) of an operator
test case JSON for fast single-core cycle-accurate simulation while preserving
inner tile dimensions (last axis / cols) and 1D parameter tensors verbatim.
"""

from __future__ import annotations

import argparse
import copy
import json
from pathlib import Path
from typing import Any


def _reduce_shape(shape: list[int], max_outer_rows: int) -> tuple[list[int], bool]:
    if len(shape) < 2:
        return list(shape), False
    out = list(shape)
    for axis in range(len(out) - 1):
        if out[axis] > max_outer_rows:
            out[axis] = max_outer_rows
            return out, True
    return out, False


def _reduce_case(case: dict[str, Any], max_outer_rows: int) -> tuple[dict[str, Any], bool]:
    cloned = copy.deepcopy(case)
    reduced_any = False
    for section in ("inputs", "outputs"):
        entries = cloned.get(section)
        if isinstance(entries, list):
            for tensor in entries:
                if isinstance(tensor, dict) and isinstance(tensor.get("shape"), list):
                    new_shape, changed = _reduce_shape(tensor["shape"], max_outer_rows)
                    tensor["shape"] = new_shape
                    reduced_any = reduced_any or changed
        elif isinstance(entries, dict):
            for _, tensor in entries.items():
                if isinstance(tensor, dict) and isinstance(tensor.get("shape"), list):
                    new_shape, changed = _reduce_shape(tensor["shape"], max_outer_rows)
                    tensor["shape"] = new_shape
                    reduced_any = reduced_any or changed
    if isinstance(cloned.get("shape"), list):
        new_shape, changed = _reduce_shape(cloned["shape"], max_outer_rows)
        cloned["shape"] = new_shape
        reduced_any = reduced_any or changed
    return cloned, reduced_any


def main() -> int:
    ap = argparse.ArgumentParser(description="Reduce outer loop dim for Ascend simulator cases")
    ap.add_argument("--input", type=Path, required=True, help="Input test cases JSON")
    ap.add_argument("--output", type=Path, required=True, help="Output reduced cases JSON")
    ap.add_argument("--case-id", type=str, default=None, help="Select specific caseId (default: first)")
    ap.add_argument("--max-outer-rows", type=int, default=6, help="Target outer dim size (default: 6)")
    args = ap.parse_args()

    raw = json.loads(args.input.read_text(encoding="utf-8-sig"))
    if isinstance(raw, dict) and isinstance(raw.get("cases"), list):
        cases = raw["cases"]
        wrapper = {k: v for k, v in raw.items() if k != "cases"}
    elif isinstance(raw, list):
        cases = raw
        wrapper = None
    else:
        raise SystemExit("Unsupported test cases JSON format: expected list or { cases: [...] }")

    if not cases:
        raise SystemExit("No test cases found in input JSON")

    selected = cases[0]
    if args.case_id:
        for item in cases:
            if isinstance(item, dict) and (item.get("caseId") == args.case_id or item.get("id") == args.case_id):
                selected = item
                break

    reduced_case, changed = _reduce_case(selected, max(1, args.max_outer_rows))
    payload = {**wrapper, "cases": [reduced_case]} if wrapper is not None else [reduced_case]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "ok": True,
                "outerDimReduced": changed,
                "maxOuterRows": args.max_outer_rows,
                "output": str(args.output),
                "case": reduced_case,
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
