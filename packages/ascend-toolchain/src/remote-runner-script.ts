export const REMOTE_RUNNER_VERSION = '11';

/**
 * Auto-generated pure Python 3 remote runner driver. It executes one JSON request
 * (via --stdin or --request <path>) inside the remote workspace and emits exactly one
 * marker-wrapped JSON response. `torch` / `torch_npu` are imported lazily and only for
 * the optional `vendor_baseline` measurement.
 */
export function buildRemoteRunnerScript(): string {
  return `#!/usr/bin/env python3
"""Auto-generated MultiOps remote runner driver (JSON-in / JSON-out)."""

import argparse
import hashlib
import importlib.util
import inspect
import json
import os
import shutil
import statistics
import subprocess
import sys
from pathlib import Path

REMOTE_RUNNER_VERSION = "11"
JSON_BEGIN = "__MULTIOPS_JSON_BEGIN__"
JSON_END = "__MULTIOPS_JSON_END__"
DEFAULT_VENDOR_WARMUP = 3
DEFAULT_VENDOR_REPEAT = 10
DEFAULT_SIM_TRACE_MAX_BYTES = 8 * 1024 * 1024
DEFAULT_SIM_TIMEOUT_SEC = 90
MAX_SOURCE_FDATA_BYTES = 512 * 1024
MAX_SOURCE_SYMBOLIZER_BYTES = 1024 * 1024
MAX_SOURCE_OFFSETS = 160


def _int_arg(value, default):
    try:
        if value is None:
            return int(default)
        return int(value)
    except Exception:
        return int(default)


def _read_file_text(path_value):
    if path_value is None:
        return ""
    try:
        return Path(str(path_value)).read_text(encoding="utf-8", errors="replace")
    except Exception:
        return ""


def _sha256_file(path_value):
    try:
        if not path_value:
            return ""
        path = Path(str(path_value))
        if not path.is_file():
            return ""
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except Exception:
        return ""


def _run_command(argv):
    try:
        proc = subprocess.run(
            argv,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
        )
        return int(proc.returncode), proc.stdout or "", proc.stderr or ""
    except Exception as exc:
        return 127, "", str(exc)


def _parse_marked_json(stdout):
    if not stdout:
        return None
    begin = stdout.rfind(JSON_BEGIN)
    if begin < 0:
        return None
    end = stdout.find(JSON_END, begin + len(JSON_BEGIN))
    if end < 0:
        return None
    payload = stdout[begin + len(JSON_BEGIN):end].strip()
    try:
        return json.loads(payload)
    except Exception:
        return None


def _emit(result):
    print(JSON_BEGIN)
    print(json.dumps(result, separators=(",", ":")))
    print(JSON_END)


def _read_first(root, pattern):
    try:
        base = Path(str(root))
        if not base.is_dir():
            return ""
        for candidate in sorted(base.rglob(pattern)):
            if candidate.is_file():
                return _read_file_text(candidate)
    except Exception:
        return ""
    return ""


def _find_first(root, pattern):
    try:
        base = Path(str(root))
        if not base.is_dir():
            return None
        for candidate in sorted(base.rglob(pattern)):
            if candidate.is_file():
                return candidate
    except Exception:
        return None
    return None


def _torch_dtype_from_name(name, torch):
    mapping = {
        "FP16": torch.float16,
        "FLOAT16": torch.float16,
        "HALF": torch.float16,
        "BF16": torch.bfloat16,
        "BFLOAT16": torch.bfloat16,
        "FP32": torch.float32,
        "FLOAT32": torch.float32,
        "FLOAT": torch.float32,
        "FP64": torch.float64,
        "FLOAT64": torch.float64,
        "DOUBLE": torch.float64,
        "INT32": torch.int32,
        "INT64": torch.int64,
        "INT8": torch.int8,
        "UINT8": torch.uint8,
        "BOOL": torch.bool,
    }
    key = str(name).strip().upper()
    if key not in mapping:
        raise ValueError("Unsupported tensor dtype '%s' in frozen verification manifest" % name)
    return mapping[key]


def _make_input_tensor(shape, dtype, tc, torch):
    dist = str(tc.get("distribution", "normal")).lower()
    value_range = tc.get("valueRange")
    if dtype == torch.bool:
        return torch.randint(0, 2, tuple(shape), dtype=torch.int64).bool()
    if dtype in (torch.int8, torch.uint8, torch.int32, torch.int64):
        if isinstance(value_range, list) and len(value_range) == 2:
            lo = int(value_range[0])
            hi = max(lo + 1, int(value_range[1]) + 1)
        elif dtype == torch.int8:
            lo, hi = -8, 8
        elif dtype == torch.uint8:
            lo, hi = 0, 16
        elif dist == "near_zero":
            lo, hi = -8, 8
        else:
            lo, hi = -100, 100
        if dtype == torch.int8:
            lo = max(-128, lo)
            hi = min(128, max(lo + 1, hi))
        elif dtype == torch.uint8:
            lo = max(0, lo)
            hi = min(256, max(lo + 1, hi))
        return torch.randint(lo, hi, tuple(shape), dtype=dtype)
    if isinstance(value_range, list) and len(value_range) == 2:
        lo, hi = float(value_range[0]), float(value_range[1])
        return (torch.rand(*shape, dtype=torch.float32) * (hi - lo) + lo).to(dtype)
    if dist == "uniform":
        return (torch.rand(*shape, dtype=torch.float32) * 2.0 - 1.0).to(dtype)
    tensor = torch.randn(*shape, dtype=torch.float32)
    if dist == "near_zero":
        tensor = tensor * 1e-3
    elif dist == "mixed_scale":
        tensor = tensor * 10.0
    return tensor.to(dtype)


def _call_ref(fn, tensors, attrs):
    sig = inspect.signature(fn)
    params = list(sig.parameters.values())
    has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params)
    if has_var_kw:
        return fn(*tensors, **attrs)
    kwargs = {}
    for p in params[len(tensors):]:
        if p.name in attrs and p.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            kwargs[p.name] = attrs[p.name]
    if kwargs:
        return fn(*tensors, **kwargs)
    return fn(*tensors)


def _load_golden_module(golden_path):
    spec = importlib.util.spec_from_file_location("multiops_frozen_golden", str(golden_path))
    if spec is None or spec.loader is None:
        raise RuntimeError("Failed to load golden reference module: %s" % golden_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _sanity_check_vendor_outputs(raw, torch):
    items = raw if isinstance(raw, (tuple, list)) else [raw]
    if not items:
        raise RuntimeError("vendor baseline returned no outputs")
    tensors = []
    for item in items:
        if isinstance(item, torch.Tensor):
            tensors.append(item)
        elif isinstance(item, (tuple, list)):
            for nested in item:
                if isinstance(nested, torch.Tensor):
                    tensors.append(nested)
    if not tensors:
        raise RuntimeError("vendor baseline did not return a tensor")
    for tensor in tensors:
        if tensor.is_floating_point():
            if not bool(torch.isfinite(tensor).all().item()):
                raise RuntimeError("vendor baseline returned non-finite values")


def _run_vendor_baseline(
    *,
    frozen_dir,
    golden_rel_path,
    manifest_primary_case,
    expect_frozen_sha256="",
    warmup=DEFAULT_VENDOR_WARMUP,
    repeat=DEFAULT_VENDOR_REPEAT,
):
    manifest_case = manifest_primary_case or {}
    case_id = str(manifest_case.get("caseId") or "")
    label = "compute_vendor_baseline"
    try:
        frozen_path = Path(str(frozen_dir or "./frozen"))
        manifest_path = frozen_path / "manifest.sha256"
        if expect_frozen_sha256:
            actual_manifest_sha = _sha256_file(manifest_path)
            if not actual_manifest_sha:
                return {
                    "available": False,
                    "label": label,
                    "caseId": case_id,
                    "reason": "frozen manifest is missing: %s" % manifest_path,
                }
            if actual_manifest_sha != str(expect_frozen_sha256).lower():
                return {
                    "available": False,
                    "label": label,
                    "caseId": case_id,
                    "reason": "frozen manifest SHA-256 mismatch: read %s, expected %s"
                    % (actual_manifest_sha, expect_frozen_sha256),
                }
        rel = str(golden_rel_path or "golden_reference.py")
        golden_path = frozen_path / rel
        if not golden_path.is_file():
            return {
                "available": False,
                "label": label,
                "caseId": case_id,
                "reason": "golden reference script is missing: %s" % golden_path,
            }
        module = _load_golden_module(golden_path)
        label = str(getattr(module, "VENDOR_BASELINE_LABEL", "") or "compute_vendor_baseline")
        vendor_fn = getattr(module, "compute_vendor_baseline", None) or getattr(
            module, "vendor_baseline", None
        )
        if vendor_fn is None:
            return {
                "available": False,
                "label": label,
                "caseId": case_id,
                "reason": "compute_vendor_baseline is not defined in golden_reference.py",
            }
        import torch

        try:
            import torch_npu  # noqa: F401
        except ImportError:
            pass
        if not (hasattr(torch, "npu") and torch.npu.is_available()):
            raise RuntimeError("torch_npu NPU device is not available")
        torch.npu.set_device(0)
        seed = _int_arg(manifest_case.get("seed", 2026), 2026)
        torch.manual_seed(seed)
        cpu_inputs = [
            _make_input_tensor(
                spec["shape"],
                _torch_dtype_from_name(spec["dtype"], torch),
                manifest_case,
                torch,
            )
            for spec in manifest_case.get("inputs") or []
        ]
        npu_inputs = [tensor.to("npu:0").contiguous() for tensor in cpu_inputs]
        attrs = dict(manifest_case.get("attrs") or {})

        def _invoke():
            return _call_ref(vendor_fn, npu_inputs, attrs)

        probe = _invoke()
        _sanity_check_vendor_outputs(probe, torch)
        torch.npu.synchronize()
        warmup_runs = max(0, _int_arg(warmup, DEFAULT_VENDOR_WARMUP))
        repeat_runs = max(1, _int_arg(repeat, DEFAULT_VENDOR_REPEAT))
        for _ in range(warmup_runs):
            _invoke()
        torch.npu.synchronize()
        samples_us = []
        for _ in range(repeat_runs):
            start_event = torch.npu.Event(enable_timing=True)
            end_event = torch.npu.Event(enable_timing=True)
            start_event.record()
            _invoke()
            end_event.record()
            torch.npu.synchronize()
            elapsed_us = float(start_event.elapsed_time(end_event)) * 1000.0
            samples_us.append(max(0.001, elapsed_us))
        return {
            "available": True,
            "label": label,
            "caseId": case_id,
            "vendorLatencyUs": float(statistics.median(samples_us)),
            "samplesUs": samples_us,
            "device": "npu:0",
            "measurementMethod": "npu_event",
        }
    except Exception as exc:
        return {
            "available": False,
            "label": label,
            "caseId": case_id,
            "reason": str(exc),
        }


def _op_fast_profile(req):
    so_path = str(req.get("soPath") or "")
    expected_so = str(req.get("expectSoSha256") or "")
    actual_so = _sha256_file(so_path)
    if expected_so and actual_so != expected_so.lower():
        return {
            "ok": False,
            "op": "fast_profile",
            "shaMismatch": True,
            "soSha256": actual_so,
            "error": "candidate library SHA-256 mismatch: opened %s, expected %s"
            % (actual_so, expected_so),
        }
    python_bin = str(req.get("pythonBin") or "python3")
    warmup = max(0, _int_arg(req.get("warmup"), 1))
    repeat = max(1, _int_arg(req.get("repeat"), 3))
    argv = [
        python_bin,
        str(req.get("benchScriptRel") or ""),
        "--work-dir",
        str(req.get("workDir") or "."),
        "--frozen-dir",
        str(req.get("frozenDir") or "./frozen"),
        "--so",
        so_path,
        "--abi-version",
        str(_int_arg(req.get("abiVersion"), 0)),
        "--case-ids",
        str(req.get("primaryCaseId") or ""),
        "--warmup",
        str(warmup),
        "--repeat",
        str(repeat),
    ]
    if expected_so:
        argv.extend(["--expect-so-sha256", expected_so])
    if req.get("expectFrozenSha256"):
        argv.extend(["--expect-frozen-sha256", str(req.get("expectFrozenSha256"))])
    if req.get("requireNpu", True):
        argv.append("--require-npu")
    exit_code, stdout, stderr = _run_command(argv)
    bench_json = _parse_marked_json(stdout)
    bench_ok = bool(exit_code == 0 and bench_json is not None)
    fast_msprof = None
    bench_rel = str(req.get("benchRel") or "")
    primary_case = str(req.get("primaryCaseId") or "")
    if bench_ok and bench_rel and primary_case:
        fast_dir = "./prof_fast"
        try:
            shutil.rmtree(fast_dir, ignore_errors=True)
            os.makedirs(fast_dir, exist_ok=True)
            fast_argv = [
                "msprof",
                "--output=" + fast_dir,
                "--ai-core=on",
                "--aic-metrics=PipeUtilization",
                "--task-time=on",
                "--export=on",
                "--summary-format=csv",
                bench_rel,
                "--warmup",
                str(warmup),
                "--repeat",
                str(repeat),
                "--case-ids",
                primary_case,
                "--artifact-path",
                so_path,
            ]
            fast_exit, fast_stdout, fast_stderr = _run_command(fast_argv)
            fast_msprof = {
                "caseId": primary_case,
                "exitCode": fast_exit,
                "stdout": fast_stdout,
                "stderr": fast_stderr,
                "summaryCsv": _read_first(fast_dir, "op_summary*.csv"),
            }
        except Exception as exc:
            fast_msprof = {
                "caseId": primary_case,
                "exitCode": -1,
                "stdout": "",
                "stderr": str(exc),
                "summaryCsv": "",
            }
    result = {
        "ok": bench_ok,
        "op": "fast_profile",
        "soSha256": actual_so,
        "benchExitCode": exit_code,
        "benchStdout": stdout,
        "benchStderr": stderr,
        "benchJson": bench_json,
    }
    if fast_msprof is not None:
        result["fastMsprof"] = fast_msprof
    return result


def _op_full_profile(req):
    so_path = str(req.get("soPath") or "")
    expected_so = str(req.get("expectSoSha256") or "")
    pre_so_sha = _sha256_file(so_path)
    if expected_so and pre_so_sha != expected_so.lower():
        return {
            "ok": False,
            "op": "full_profile",
            "shaMismatch": True,
            "preSoSha256": pre_so_sha,
            "postSoSha256": pre_so_sha,
            "error": "candidate library SHA-256 mismatch: opened %s, expected %s"
            % (pre_so_sha, expected_so),
        }
    python_bin = str(req.get("pythonBin") or "python3")
    warmup = max(0, _int_arg(req.get("warmup"), 1))
    repeat = max(1, _int_arg(req.get("repeat"), 3))
    bench_argv = [
        python_bin,
        str(req.get("benchScriptRel") or ""),
        "--work-dir",
        str(req.get("workDir") or "."),
        "--frozen-dir",
        str(req.get("frozenDir") or "./frozen"),
        "--so",
        so_path,
        "--abi-version",
        str(_int_arg(req.get("abiVersion"), 0)),
        "--warmup",
        str(warmup),
        "--repeat",
        str(repeat),
    ]
    if expected_so:
        bench_argv.extend(["--expect-so-sha256", expected_so])
    if req.get("expectFrozenSha256"):
        bench_argv.extend(["--expect-frozen-sha256", str(req.get("expectFrozenSha256"))])
    if req.get("requireNpu", True):
        bench_argv.append("--require-npu")
    bench_exit, bench_stdout, bench_stderr = _run_command(bench_argv)
    bench_json = _parse_marked_json(bench_stdout)
    bench = {
        "exitCode": bench_exit,
        "stdout": bench_stdout,
        "stderr": bench_stderr,
        "json": bench_json,
    }
    if bench_exit != 0 or bench_json is None:
        return {
            "ok": False,
            "op": "full_profile",
            "preSoSha256": pre_so_sha,
            "postSoSha256": _sha256_file(so_path),
            "bench": bench,
            "msprofCases": [],
        }

    bench_rel = str(req.get("benchRel") or ".multiops-runner/driver/build/multiops_bench")
    expected_ids = [str(cid) for cid in (req.get("expectedCaseIds") or [])]
    msprof_cases = []
    for idx, case_id in enumerate(expected_ids):
        out_dir = "./prof_out_%d" % idx
        try:
            shutil.rmtree(out_dir, ignore_errors=True)
            os.makedirs(out_dir, exist_ok=True)
        except Exception:
            pass
        msprof_argv = [
            "msprof",
            "--output=" + out_dir,
            "--ai-core=on",
            "--aic-metrics=PipeUtilization",
            "--task-time=on",
            "--export=on",
            "--summary-format=csv",
            bench_rel,
            "--warmup",
            str(warmup),
            "--repeat",
            str(repeat),
            "--case-ids",
            case_id,
            "--artifact-path",
            so_path,
        ]
        case_exit, case_stdout, case_stderr = _run_command(msprof_argv)
        msprof_cases.append(
            {
                "caseId": case_id,
                "exitCode": case_exit,
                "stdout": case_stdout,
                "stderr": case_stderr,
                "summaryCsv": _read_first(out_dir, "op_summary*.csv"),
            }
        )

    hardware_detail = None
    primary_case = str(
        req.get("primaryCaseId") or (expected_ids[0] if expected_ids else "")
    )
    cold_cache = req.get("coldCache") is True
    if req.get("collectDetailedHardware") is True:
        hw_dir = "./opprof_detail"
        try:
            shutil.rmtree(hw_dir, ignore_errors=True)
            os.makedirs(hw_dir, exist_ok=True)
            hw_argv = [
                "msprof",
                "op",
                "--output=" + hw_dir,
                "--aic-metrics=PipeUtilization,MemoryUB,Memory,MemoryL0,ResourceConflictRatio,L2Cache,ArithmeticUtilization,Roofline,Occupancy,MemoryDetail",
                "--launch-count=1",
            ]
            if cold_cache:
                hw_argv.extend(["--replay-mode=application", "--warm-up=0"])
            else:
                hw_argv.append("--warm-up=2")
            hw_argv.extend([
                bench_rel,
                "--warmup",
                "0" if cold_cache else "1",
                "--repeat",
                "1",
                "--case-ids",
                primary_case,
                "--artifact-path",
                so_path,
            ])
            hw_exit, hw_stdout, hw_stderr = _run_command(hw_argv)
            hardware_detail = {
                "exitCode": hw_exit,
                "stdout": hw_stdout,
                "stderr": hw_stderr,
                "opBasicInfoCsv": _read_first(hw_dir, "OpBasicInfo*.csv"),
                "pipeUtilizationCsv": _read_first(hw_dir, "PipeUtilization*.csv"),
                "resourceConflictCsv": _read_first(hw_dir, "ResourceConflictRatio*.csv"),
                "memoryUbCsv": _read_first(hw_dir, "MemoryUB*.csv"),
                "l2CacheCsv": _read_first(hw_dir, "L2Cache*.csv"),
                "memoryCsv": _read_first(hw_dir, "Memory.csv"),
                "memoryL0Csv": _read_first(hw_dir, "MemoryL0*.csv"),
                "arithmeticCsv": _read_first(hw_dir, "ArithmeticUtilization*.csv"),
            }
        except Exception as exc:
            hardware_detail = {
                "exitCode": -1,
                "stdout": "",
                "stderr": str(exc),
                "opBasicInfoCsv": "",
                "pipeUtilizationCsv": "",
                "resourceConflictCsv": "",
                "memoryUbCsv": "",
                "l2CacheCsv": "",
                "memoryCsv": "",
                "memoryL0Csv": "",
                "arithmeticCsv": "",
            }

    source_detail = None
    if req.get("collectSource") is True:
        source_detail = {
            "sourceFdata": "",
            "sourceSymbolizer": "",
            "sourceOpName": "",
            "sourceExitCode": 1,
            "sourceError": "",
            "sourceTruncated": False,
        }
        try:
            source_dir = "./opprof_source"
            shutil.rmtree(source_dir, ignore_errors=True)
            os.makedirs(source_dir, exist_ok=True)
            source_bench = str(req.get("sourceBenchRel") or bench_rel)
            source_so = str(req.get("sourceSoRel") or so_path)
            if req.get("sourceDebugReady") is True:
                src_argv = [
                    "msprof",
                    "op",
                    "--output=" + source_dir,
                    "--aic-metrics=Source",
                    "--launch-count=1",
                    "--warm-up=2",
                    source_bench,
                    "--warmup",
                    "1",
                    "--repeat",
                    "1",
                    "--case-ids",
                    primary_case,
                    "--artifact-path",
                    source_so,
                ]
                src_exit, src_stdout, src_stderr = _run_command(src_argv)
                source_detail["sourceExitCode"] = src_exit
                if src_exit != 0:
                    source_detail["sourceError"] = (src_stderr or src_stdout)[:500]
                basic_info = _read_first(source_dir, "op_basic_info.txt")
                op_name = ""
                for raw_line in basic_info.splitlines():
                    line = raw_line.strip()
                    if line.startswith("Op Name="):
                        op_name = line.split("=", 1)[1].strip()
                    elif line.startswith("Op Name:"):
                        op_name = line.split(":", 1)[1].strip()
                    if op_name:
                        break
                source_detail["sourceOpName"] = op_name
                fdata_path = _find_first(source_dir, "fdata")
                fdata_text = ""
                if fdata_path is not None and fdata_path.is_file():
                    try:
                        if fdata_path.stat().st_size > MAX_SOURCE_FDATA_BYTES:
                            source_detail["sourceTruncated"] = True
                            raw_bytes = fdata_path.read_bytes()[:MAX_SOURCE_FDATA_BYTES]
                            fdata_text = raw_bytes.decode("utf-8", errors="replace")
                        else:
                            fdata_text = _read_file_text(fdata_path)
                    except Exception:
                        fdata_text = ""
                filtered_lines = []
                offset_counts = {}
                total_lines = 0
                for raw_line in fdata_text.splitlines():
                    line = raw_line.strip()
                    if not line or line.startswith("no_lbr"):
                        continue
                    tokens = line.split()
                    if len(tokens) < 4:
                        continue
                    func = " ".join(tokens[1:-2])
                    offset_token = tokens[-2]
                    count_token = tokens[-1]
                    if not count_token.isdigit():
                        continue
                    try:
                        count_value = int(count_token)
                        offset_value = int(offset_token, 16)
                    except Exception:
                        continue
                    if count_value <= 0:
                        continue
                    if op_name and func != op_name:
                        continue
                    total_lines += 1
                    if total_lines > 4000:
                        source_detail["sourceTruncated"] = True
                        break
                    filtered_lines.append(line)
                    offset_counts[offset_value] = offset_counts.get(offset_value, 0) + count_value
                source_detail["sourceFdata"] = chr(10).join(filtered_lines)[:MAX_SOURCE_FDATA_BYTES]
                binary_path = _find_first(source_dir, "aicore_binary.o")
                if binary_path is not None and binary_path.is_file() and offset_counts:
                    ordered_offsets = [
                        key
                        for key, _ in sorted(
                            offset_counts.items(),
                            key=lambda item: (-item[1], item[0]),
                        )
                    ][:MAX_SOURCE_OFFSETS]
                    parts = []
                    used_bytes = 0
                    for offset_value in ordered_offsets:
                        offset_hex = "0x%x" % offset_value
                        sym_exit, sym_out, _sym_err = _run_command(
                            [
                                "llvm-symbolizer",
                                "--obj=" + str(binary_path),
                                offset_hex,
                            ]
                        )
                        if sym_exit != 0 or not sym_out.strip():
                            continue
                        chunk = "@@OFFSET " + offset_hex + chr(10) + sym_out.strip() + chr(10)
                        chunk_bytes = len(chunk.encode("utf-8"))
                        if used_bytes + chunk_bytes > MAX_SOURCE_SYMBOLIZER_BYTES:
                            source_detail["sourceTruncated"] = True
                            break
                        parts.append(chunk)
                        used_bytes += chunk_bytes
                    source_detail["sourceSymbolizer"] = "".join(parts)
                elif binary_path is None:
                    source_detail["sourceError"] = "Source dump missing aicore_binary.o debug symbols"
        except Exception as exc:
            source_detail["sourceError"] = str(exc)[:500]

    vendor_baseline = None
    if req.get("compareVendorBaseline") is True:
        try:
            manifest_case = req.get("manifestPrimaryCase")
            golden_rel = str(req.get("goldenRelPath") or "")
            if manifest_case and golden_rel:
                vendor_baseline = _run_vendor_baseline(
                    frozen_dir=str(req.get("frozenDir") or "./frozen"),
                    golden_rel_path=golden_rel,
                    manifest_primary_case=manifest_case,
                    expect_frozen_sha256=str(req.get("expectFrozenSha256") or ""),
                    warmup=_int_arg(req.get("vendorWarmup"), DEFAULT_VENDOR_WARMUP),
                    repeat=_int_arg(req.get("vendorRepeat"), DEFAULT_VENDOR_REPEAT),
                )
            else:
                vendor_baseline = {
                    "available": False,
                    "reason": "manifest primary case or golden reference path is unavailable",
                }
        except Exception as exc:
            vendor_baseline = {"available": False, "reason": str(exc)}

    result = {
        "ok": True,
        "op": "full_profile",
        "preSoSha256": pre_so_sha,
        "postSoSha256": _sha256_file(so_path),
        "bench": bench,
        "msprofCases": msprof_cases,
    }
    if hardware_detail is not None:
        result["hardwareDetail"] = hardware_detail
    if source_detail is not None:
        result["sourceDetail"] = source_detail
    if vendor_baseline is not None:
        result["vendorBaseline"] = vendor_baseline
    return result


def _op_vendor_baseline(req):
    result = _run_vendor_baseline(
        frozen_dir=str(req.get("frozenDir") or "./frozen"),
        golden_rel_path=str(req.get("goldenRelPath") or "golden_reference.py"),
        manifest_primary_case=req.get("manifestPrimaryCase") or {},
        expect_frozen_sha256=str(req.get("expectFrozenSha256") or ""),
        warmup=_int_arg(req.get("vendorWarmup"), DEFAULT_VENDOR_WARMUP),
        repeat=_int_arg(req.get("vendorRepeat"), DEFAULT_VENDOR_REPEAT),
    )
    payload = {"ok": True, "op": "vendor_baseline", "vendorBaseline": result}
    payload.update(result)
    return payload


def _op_sanitizer_suite(req):
    san_bench_rel = str(req.get("sanBenchRel") or "")
    remote_san_so = str(req.get("remoteSanSo") or "")
    expected_ids = [str(cid) for cid in (req.get("expectedCaseIds") or [])]
    cases_csv = ",".join(expected_ids)
    requested = req.get("tools")
    if not isinstance(requested, list) or not requested:
        requested = ["memcheck", "initcheck", "racecheck", "synccheck"]
    tool_flags = {
        "memcheck": ["memcheck", "--padding", "64"],
        "initcheck": ["initcheck"],
        "racecheck": ["racecheck", "--check-dcci", "yes"],
        "synccheck": ["synccheck"],
    }
    tools_result = {}
    for tool in requested:
        tool_name = str(tool)
        if tool_name not in tool_flags:
            continue
        argv = [
            "mssanitizer",
            "-t",
            *tool_flags[tool_name],
            "--",
            san_bench_rel,
            "--warmup",
            "0",
            "--repeat",
            "1",
            "--case-ids",
            cases_csv,
            "--artifact-path",
            remote_san_so,
        ]
        exit_code, stdout, stderr = _run_command(argv)
        parts = []
        if stdout:
            parts.append(stdout)
        if stderr:
            parts.append(stderr)
        tools_result[tool_name] = {
            "exitCode": exit_code,
            "output": chr(10).join(parts),
        }
    return {
        "ok": True,
        "op": "sanitizer_suite",
        "postSoSha256": _sha256_file(remote_san_so),
        "tools": tools_result,
    }


def _op_sim_profile(req):
    soc_version = str(req.get("socVersion") or "")
    core_id = str(req.get("coreId", 0))
    bench_path = str(req.get("benchPath") or "")
    so_path = str(req.get("soPath") or "")
    case_id = str(req.get("caseId") or "")
    sim_cases = req.get("simCasesJson")
    if isinstance(sim_cases, str):
        cases_text = sim_cases
    else:
        cases_text = json.dumps(
            sim_cases if sim_cases is not None else {},
            separators=(",", ":"),
        )
    max_trace_bytes = _int_arg(req.get("maxTraceBytes"), DEFAULT_SIM_TRACE_MAX_BYTES)
    sim_timeout_sec = _int_arg(
        req.get("simTimeoutSec"),
        DEFAULT_SIM_TIMEOUT_SEC,
    )
    sim_timeout_sec = max(15, min(300, sim_timeout_sec))
    sim_timeout_minutes = max(1, min(2880, (sim_timeout_sec + 59) // 60))
    if req.get("collectOverhead") is True:
        sim_metrics_arg = "--aic-metrics=PipeUtilization,ResourceConflictRatio,PMSampling,Overhead"
    else:
        sim_metrics_arg = "--aic-metrics=PipeUtilization,ResourceConflictRatio"
    try:
        with open("sim_cases.json", "w", encoding="utf-8") as handle:
            handle.write(cases_text)
        shutil.rmtree("./sim_out", ignore_errors=True)
        os.makedirs("./sim_out", exist_ok=True)
        argv = [
            "msprof",
            "op",
            "simulator",
            "--output=./sim_out",
            "--soc-version=" + soc_version,
            sim_metrics_arg,
            "--core-id=" + core_id,
            "--timeout=" + str(sim_timeout_minutes),
            "--launch-count=1",
            bench_path,
            "--warmup",
            "1",
            "--repeat",
            "1",
            "--cases-file",
            "sim_cases.json",
            "--case-ids",
            case_id,
            "--artifact-path",
            so_path,
        ]
        exit_code, stdout, stderr = _run_command(argv)
        root = Path("./sim_out")
        instr_file = _find_first(root, "*core" + core_id + "*_instr_exe.csv") or _find_first(
            root, "*_instr_exe.csv"
        )
        code_file = _find_first(root, "*core" + core_id + "*_code_exe.csv") or _find_first(
            root, "*_code_exe.csv"
        )
        trace_file = _find_first(root, "*core" + core_id + "*/trace.json") or _find_first(
            root, "trace.json"
        )
        trace_truncated = False
        trace_text = ""
        if trace_file is not None and trace_file.is_file():
            if trace_file.stat().st_size > max_trace_bytes:
                trace_truncated = True
            else:
                trace_text = _read_file_text(trace_file)
        return {
            "ok": True,
            "op": "sim_profile",
            "socVersion": soc_version,
            "simTimeoutSec": sim_timeout_sec,
            "timeoutMinutes": sim_timeout_minutes,
            "exitCode": exit_code,
            "stdout": stdout,
            "stderr": stderr,
            "instrExeCsv": _read_file_text(instr_file),
            "codeExeCsv": _read_file_text(code_file),
            "traceJson": trace_text,
            "traceTruncated": trace_truncated,
        }
    except Exception as exc:
        return {
            "ok": False,
            "op": "sim_profile",
            "socVersion": soc_version,
            "simTimeoutSec": sim_timeout_sec,
            "timeoutMinutes": sim_timeout_minutes,
            "exitCode": 127,
            "stdout": "",
            "stderr": str(exc),
            "instrExeCsv": "",
            "codeExeCsv": "",
            "traceJson": "",
            "traceTruncated": False,
        }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--stdin", action="store_true")
    parser.add_argument("--request", default="")
    args = parser.parse_args()
    op = ""
    try:
        if args.request:
            raw = Path(args.request).read_text(encoding="utf-8")
        else:
            raw = sys.stdin.read()
        request = json.loads(raw)
        op = str(request.get("op") or "")
        if op == "fast_profile":
            result = _op_fast_profile(request)
        elif op == "full_profile":
            result = _op_full_profile(request)
        elif op == "vendor_baseline":
            result = _op_vendor_baseline(request)
        elif op == "sanitizer_suite":
            result = _op_sanitizer_suite(request)
        elif op == "sim_profile":
            result = _op_sim_profile(request)
        else:
            result = {
                "ok": False,
                "op": op,
                "error": "Unsupported remote runner op: %s" % op,
            }
    except Exception as exc:
        result = {"ok": False, "op": op, "error": str(exc)}
    _emit(result)


if __name__ == "__main__":
    main()
`;
}
