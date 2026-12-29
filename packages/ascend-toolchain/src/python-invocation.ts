import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FrozenSpecContract } from '@multiops/contracts';
import type { CaseManifest } from './case-manifest.js';
import { MULTIOPS_JSON_BEGIN_MARKER, MULTIOPS_JSON_END_MARKER } from './cann-parsers.js';
import { buildPythonDtypeAndTensorHelpers } from './generic-a5-harness.js';

export function isPythonCallableContract(contract: FrozenSpecContract): boolean {
  return contract.executionPlan?.invocation.adapter === 'python-callable';
}

export function resolvePythonEntryPoint(contract: FrozenSpecContract): {
  entryPoint: string;
  sourceRelPath: string;
  symbol: string;
} {
  const entryPoint = contract.executionPlan?.invocation.entryPoint ?? '';
  if (entryPoint.includes('::')) {
    const idx = entryPoint.indexOf('::');
    const sourceRelPath = entryPoint.slice(0, idx).replaceAll('\\', '/').replace(/^\/+/, '');
    const symbol = entryPoint.slice(idx + 2) || 'run';
    return { entryPoint, sourceRelPath, symbol };
  }
  const snake = contract.operatorName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  const sourceRelPath = `op_kernel/${snake || 'custom_op'}_kernel.py`;
  const symbol = entryPoint || 'run';
  return { entryPoint: `${sourceRelPath}::${symbol}`, sourceRelPath, symbol };
}

/**
 * Runner-owned hash of the candidate Python source set (`op_kernel/...*.py`), matching
 * the worker's independent digest computation.
 */
export async function computePythonSourceSha256(rootDir: string): Promise<string | undefined> {
  const entries: Array<{ rel: string; sha: string }> = [];
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    let listing: Array<import('node:fs').Dirent>;
    try {
      listing = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of listing.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === '__pycache__') {
        continue;
      }
      const abs = path.join(dir, entry.name);
      const rel = `${relPrefix}${entry.name}`;
      if (entry.isDirectory()) {
        await walk(abs, `${rel}/`);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.py')) {
        const content = await fs.readFile(abs);
        entries.push({ rel, sha: createHash('sha256').update(content).digest('hex') });
      }
    }
  };
  await walk(path.join(rootDir, 'op_kernel'), 'op_kernel/');
  if (entries.length === 0) {
    return undefined;
  }
  entries.sort((a, b) => (a.rel < b.rel ? -1 : 1));
  const digest = createHash('sha256');
  for (const entry of entries) {
    digest.update(`${entry.rel}\0${entry.sha}\n`);
  }
  return digest.digest('hex');
}

export interface PythonHarnessOptions {
  runtimeProfileId?: string;
}

function buildWorkerGlue(): string {
  return `JSON_BEGIN = ${JSON.stringify(MULTIOPS_JSON_BEGIN_MARKER)}
JSON_END = ${JSON.stringify(MULTIOPS_JSON_END_MARKER)}
_PY_DTYPE = torch.float16
_ORIG_NPU_AVAILABLE = getattr(getattr(torch, "npu", None), "is_available", None)
_ORIG_NPU_SET_DEVICE = getattr(getattr(torch, "npu", None), "set_device", None)
_ORIG_NPU_SYNC = getattr(getattr(torch, "npu", None), "synchronize", None)
_ORIG_NPU_CURRENT_STREAM = getattr(getattr(torch, "npu", None), "current_stream", None)
_ORIG_NPU_EVENT = getattr(getattr(torch, "npu", None), "Event", None)
_ORIG_TENSOR_COPY_ = torch.Tensor.copy_
_ORIG_TENSOR_FILL_ = torch.Tensor.fill_
_ORIG_TENSOR_ZERO_ = torch.Tensor.zero_


def _npu_available() -> bool:
    try:
        return bool(_ORIG_NPU_AVAILABLE is not None and _ORIG_NPU_AVAILABLE())
    except Exception:
        return False


def _sync_device() -> None:
    if _ORIG_NPU_SYNC is not None and _npu_available():
        _ORIG_NPU_SYNC()


def _stream_handle():
    if _ORIG_NPU_CURRENT_STREAM is not None and _npu_available():
        return _ORIG_NPU_CURRENT_STREAM().npu_stream
    return None


def _source_sha(root: Path) -> str:
    base = root / "op_kernel"
    if not base.is_dir():
        raise RuntimeError(f"python kernel source directory is missing: {base}")
    entries = []
    for p in sorted(base.rglob("*.py")):
        if "__pycache__" in p.parts:
            continue
        rel = p.relative_to(root).as_posix()
        entries.append((rel, hashlib.sha256(p.read_bytes()).hexdigest()))
    if not entries:
        raise RuntimeError(f"no Python kernel sources found under {base}")
    entries.sort(key=lambda item: item[0])
    digest = hashlib.sha256()
    for rel, sha in entries:
        digest.update(f"{rel}\\0{sha}\\n".encode("utf-8"))
    return digest.hexdigest()


def _load_entry(source_root: Path, entry_point: str):
    if "::" in entry_point:
        rel, symbol = entry_point.split("::", 1)
    else:
        rel, symbol = "", entry_point
    if not rel:
        raise RuntimeError(f"python-callable entry point must include a source file: {entry_point}")
    target = (source_root / rel).resolve()
    root_resolved = source_root.resolve()
    if not str(target).startswith(str(root_resolved) + os.sep):
        raise RuntimeError(f"entry point escapes source root: {rel}")
    if not target.is_file():
        raise RuntimeError(f"python kernel entry file is missing: {rel}")
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(source_root.resolve()))
    sys.path.insert(0, str((source_root / "op_kernel").resolve()))
    spec = importlib.util.spec_from_file_location("multiops_candidate_entry", str(target))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"failed to load python kernel module: {rel}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    fn = getattr(module, symbol, None)
    if fn is None or not callable(fn):
        raise RuntimeError(f"python kernel entry callable '{symbol}' is missing in {rel}")
    return fn


def _invoke_entry(fn, inputs, outputs, attrs, stream):
    sig = inspect.signature(fn)
    params = sig.parameters
    has_stream = "stream" in params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
    )
    try:
        if has_stream:
            return fn(inputs, outputs, attrs, stream=stream)
        return fn(inputs, outputs, attrs)
    except TypeError:
        # Preserve the exact signature error when stream is unsupported.
        if has_stream:
            raise


def _configure_cache(cache_dir: str) -> None:
    if not cache_dir:
        return
    Path(cache_dir).mkdir(parents=True, exist_ok=True)
    os.environ["TILELANG_CACHE_DIR"] = cache_dir
    os.environ["TILELANG_TMP_DIR"] = cache_dir
    os.environ["TORCH_EXTENSIONS_DIR"] = cache_dir
    os.environ["TRITON_CACHE_DIR"] = cache_dir
    os.environ["XDG_CACHE_HOME"] = cache_dir


def _emit(payload: dict) -> None:
    print(JSON_BEGIN)
    print(json.dumps(payload))
    print(JSON_END)


def _verify_mode(args) -> int:
    source_root = Path(args.source_root)
    out_meta_path = Path(args.output_meta)
    out_bin_path = Path(args.output_bin)
    stage = "admission"
    try:
        source_sha = _source_sha(source_root)
        if args.expect_source_sha256 and source_sha != args.expect_source_sha256:
            raise RuntimeError(
                f"candidate python source SHA-256 mismatch: opened {source_sha}, expected {args.expect_source_sha256}"
            )
        _configure_cache(args.cache_dir)
        device = "cpu"
        if _npu_available():
            if _ORIG_NPU_SET_DEVICE is not None:
                try:
                    _ORIG_NPU_SET_DEVICE(0)
                except Exception:
                    pass
            device = "npu:0"
        if args.require_npu and device == "cpu":
            raise RuntimeError("python-callable worker fell back to CPU; real-device verification requires NPU")
        case = json.loads(Path(args.case_json).read_text(encoding="utf-8"))
        stage = "load"
        fn = _load_entry(source_root, args.entry_point)
        stage = "execute"
        input_meta = json.loads(Path(args.input_meta).read_text(encoding="utf-8"))
        data = Path(args.input_bin).read_bytes()
        cpu_inputs = []
        for spec in input_meta["tensors"]:
            dtype = _dtype_from_name(spec["dtype"])
            byte_count = int(spec["numel"]) * _element_size(dtype)
            offset = int(spec["offset"])
            if offset < 0 or offset + byte_count > len(data):
                raise RuntimeError(f"input offset out of range for '{spec['name']}'")
            chunk = data[offset : offset + byte_count]
            cpu_inputs.append(_raw_bytes_to_tensor(bytes(chunk), dtype, spec["shape"]).clone())
        dev_inputs = [t.to(device).contiguous() for t in cpu_inputs]
        patterns = (
            [p.strip() for p in str(args.gm_init_patterns or "").split(",") if p.strip()]
            if str(args.gm_init_patterns or "").strip()
            else [str(args.gm_init_mode or "default")]
        )
        stream = _stream_handle()
        primary_payload = None
        primary_meta_outputs = []
        first_dirty_nan_payload = None
        first_dirty_payload = None
        run_hashes = []
        bitwise_identical = True
        first_mismatch_run = None
        for run_idx, pat in enumerate(patterns):
            run_inputs = [t.clone() for t in dev_inputs]
            outputs = [
                _init_output_tensor(
                    tuple(int(d) for d in spec["shape"]),
                    _dtype_from_name(spec["dtype"]),
                    device,
                    pat,
                )
                for spec in case["outputs"]
            ]
            _invoke_entry(fn, run_inputs, outputs, case.get("attrs") or {}, stream)
            _sync_device()
            if not isinstance(outputs, (list, tuple)):
                raise RuntimeError("run() must write results into the provided outputs list")
            if len(outputs) != len(case["outputs"]):
                raise RuntimeError(f"output arity changed: expected {len(case['outputs'])}, got {len(outputs)}")
            meta_outputs = []
            payload = bytearray()
            for spec, tensor in zip(case["outputs"], outputs):
                want_dtype = _dtype_from_name(spec["dtype"])
                want_shape = tuple(int(d) for d in spec["shape"])
                if not isinstance(tensor, torch.Tensor):
                    raise RuntimeError(f"output '{spec['name']}' is not a torch.Tensor")
                if tuple(int(d) for d in tensor.shape) != want_shape:
                    raise RuntimeError(f"output '{spec['name']}' shape mismatch: expected {list(want_shape)}, got {list(tensor.shape)}")
                if tensor.dtype != want_dtype:
                    raise RuntimeError(f"output '{spec['name']}' dtype mismatch: expected {want_dtype}, got {tensor.dtype}")
                cpu = tensor.detach().cpu().contiguous()
                raw = _tensor_to_raw_bytes(cpu)
                meta_outputs.append({
                    "name": spec["name"],
                    "shape": [int(d) for d in spec["shape"]],
                    "dtype": str(spec["dtype"]).upper(),
                    "numel": int(cpu.numel()),
                    "bytes": len(raw),
                    "offset": len(payload),
                })
                payload.extend(raw)
            run_payload = bytes(payload)
            run_hashes.append(hashlib.sha256(run_payload).hexdigest())
            if run_idx == 0:
                primary_payload = run_payload
                primary_meta_outputs = meta_outputs
            if run_payload != primary_payload:
                bitwise_identical = False
                if first_mismatch_run is None:
                    first_mismatch_run = run_idx
            if pat == "dirty_nan" and first_dirty_nan_payload is None:
                first_dirty_nan_payload = run_payload
            if pat.startswith("dirty_") and first_dirty_payload is None:
                first_dirty_payload = run_payload
        dirty_payload = (
            first_dirty_nan_payload if first_dirty_nan_payload is not None else first_dirty_payload
        )
        after_sha = _source_sha(source_root)
        if after_sha != source_sha:
            raise RuntimeError("candidate Python source changed during execution")
        Path(args.output_bin).write_bytes(primary_payload or b"")
        dirty_output_written = False
        dirty_matches_primary = False
        if args.dirty_output_bin and dirty_payload is not None:
            if dirty_payload == primary_payload:
                dirty_matches_primary = True
            else:
                Path(args.dirty_output_bin).write_bytes(dirty_payload)
                dirty_output_written = True
        output_payload = {
            "ok": True,
            "device": device,
            "sourceSha256": source_sha,
            "invocationAdapter": "python-callable",
            "backendId": args.backend_id,
            "runtimeFingerprint": args.runtime_fingerprint,
            "outputs": primary_meta_outputs,
        }
        if len(patterns) >= 2 or str(args.gm_init_mode or "default") != "default":
            output_payload["gmInitMode"] = ",".join(patterns)
            output_payload["determinism"] = {
                "patterns": patterns,
                "runHashes": run_hashes,
                "bitwiseIdentical": bitwise_identical,
                "firstMismatchRun": first_mismatch_run,
            }
            output_payload["dirtyOutputWritten"] = dirty_output_written
            output_payload["dirtyMatchesPrimary"] = dirty_matches_primary
        out_meta_path.write_text(json.dumps(output_payload), encoding="utf-8")
        return 0
    except Exception as exc:  # noqa: BLE001
        out_meta_path.write_text(json.dumps({
            "ok": False,
            "stage": stage,
            "error": str(exc),
            "sourceSha256": "",
        }), encoding="utf-8")
        return 3


def _bench_mode(args) -> int:
    try:
        source_root = Path(args.source_root)
        source_sha = _source_sha(source_root)
        if args.expect_source_sha256 and source_sha != args.expect_source_sha256:
            raise RuntimeError(
                f"candidate python source SHA-256 mismatch: opened {source_sha}, expected {args.expect_source_sha256}"
            )
        _configure_cache(args.cache_dir)
        device = "cpu"
        if _npu_available():
            if _ORIG_NPU_SET_DEVICE is not None:
                try:
                    _ORIG_NPU_SET_DEVICE(0)
                except Exception:
                    pass
            device = "npu:0"
        if args.require_npu and device == "cpu":
            raise RuntimeError("python-callable benchmark fell back to CPU; profiling requires NPU")
        fn = _load_entry(source_root, args.entry_point)
        warmup_runs = max(0, int(args.warmup))
        repeat_runs = max(1, int(args.repeat))
        use_device_events = device.startswith("npu") and _ORIG_NPU_EVENT is not None
        per_case = {}
        case_medians = []
        executed = []
        primary_samples = []
        primary_latency = None
        for case_spec in CASES:
            case_id = case_spec["caseId"]
            torch.manual_seed(int(case_spec.get("seed", MANIFEST.get("randomSeed", 2026))))
            cpu_inputs = [
                _make_input_tensor(spec["shape"], _dtype_from_name(spec["dtype"]), case_spec)
                for spec in case_spec["inputs"]
            ]
            dev_inputs = [t.to(device).contiguous() for t in cpu_inputs]
            outputs = [
                torch.empty(tuple(int(d) for d in spec["shape"]), dtype=_dtype_from_name(spec["dtype"]), device=device).contiguous()
                for spec in case_spec["outputs"]
            ]
            attrs = dict(case_spec.get("attrs") or {})
            def _reset_outputs():
                for out_t in outputs:
                    if out_t.is_floating_point():
                        _ORIG_TENSOR_FILL_(out_t, float("nan"))
                    else:
                        _ORIG_TENSOR_ZERO_(out_t)
                for dev_t, cpu_t in zip(dev_inputs, cpu_inputs):
                    _ORIG_TENSOR_COPY_(dev_t, cpu_t)
            # Compile + warmup outside timing.
            for _ in range(warmup_runs + 1):
                _reset_outputs()
                _sync_device()
                _invoke_entry(fn, dev_inputs, outputs, attrs, _stream_handle())
                _sync_device()
            samples = []
            for _ in range(repeat_runs):
                _reset_outputs()
                if use_device_events:
                    _sync_device()
                    start_event = _ORIG_NPU_EVENT(enable_timing=True)
                    end_event = _ORIG_NPU_EVENT(enable_timing=True)
                    start_event.record()
                    _invoke_entry(fn, dev_inputs, outputs, attrs, _stream_handle())
                    end_event.record()
                    _sync_device()
                    elapsed_us = start_event.elapsed_time(end_event) * 1000.0
                else:
                    _sync_device()
                    start_ns = time.perf_counter_ns()
                    _invoke_entry(fn, dev_inputs, outputs, attrs, _stream_handle())
                    _sync_device()
                    elapsed_us = (time.perf_counter_ns() - start_ns) / 1000.0
                samples.append(max(0.001, float(elapsed_us)))
            median = float(statistics.median(samples))
            per_case[case_id] = median
            case_medians.append(median)
            executed.append(case_id)
            if case_id == MANIFEST.get("primaryCaseId"):
                primary_latency = median
                primary_samples = list(samples)
        if primary_latency is None:
            primary_latency = float(statistics.median(case_medians))
            primary_samples = list(case_medians)
        geo_mean = float(math.exp(sum(math.log(m) for m in case_medians) / len(case_medians)))
        _emit({
            "warmupRuns": warmup_runs,
            "repeatRuns": repeat_runs,
            "samplesUs": primary_samples,
            "medianLatencyUs": float(primary_latency),
            "perCaseLatenciesUs": per_case,
            "primaryShapeLatencyUs": float(primary_latency),
            "geoMeanLatencyUs": geo_mean,
            "executedCaseIds": executed,
            "validMeasurements": True,
            "device": device,
            "sourceSha256": source_sha,
            "manifestSha256": args.manifest_sha256,
            "invocationAdapter": "python-callable",
            "backendId": args.backend_id,
            "runtimeFingerprint": args.runtime_fingerprint,
            "timing": {
                "protocolVersion": "python-callable-1",
                "method": "npu_event" if use_device_events else "host_sync",
                "primaryCaseId": MANIFEST.get("primaryCaseId"),
                "samplesUs": primary_samples,
                "caseMediansUs": per_case,
                "warmupRuns": warmup_runs,
                "repeatRuns": repeat_runs,
            },
        })
        return 0
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"[python-callable-bench] {exc}\\n")
        return 3


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["verify", "bench"], required=True)
    parser.add_argument("--source-root", required=True)
    parser.add_argument("--entry-point", required=True)
    parser.add_argument("--expect-source-sha256", default="")
    parser.add_argument("--cache-dir", default="")
    parser.add_argument("--require-npu", action="store_true")
    parser.add_argument("--backend-id", default="python")
    parser.add_argument("--runtime-fingerprint", default="")
    parser.add_argument("--manifest-sha256", default="")
    parser.add_argument("--case-json", default="")
    parser.add_argument("--input-meta", default="")
    parser.add_argument("--input-bin", default="")
    parser.add_argument("--output-meta", default="")
    parser.add_argument("--output-bin", default="")
    parser.add_argument("--gm-init-mode", default="default")
    parser.add_argument("--gm-init-patterns", default="")
    parser.add_argument("--dirty-output-bin", default="")
    parser.add_argument("--warmup", type=int, default=2)
    parser.add_argument("--repeat", type=int, default=5)
    args = parser.parse_args()
    if args.mode == "verify":
        sys.exit(_verify_mode(args))
    sys.exit(_bench_mode(args))


if __name__ == "__main__":
    main()
`;
}

export function buildPythonCallableWorkerScript(
  contract: FrozenSpecContract,
  manifest: CaseManifest,
  options: PythonHarnessOptions = {},
): string {
  const manifestJson = JSON.stringify(manifest);
  return `#!/usr/bin/env python3
"""Runner-owned isolated worker for python-callable kernels (${contract.operatorName})."""

import argparse
import hashlib
import importlib.util
import inspect
import json
import math
import os
import statistics
import sys
import time
from pathlib import Path

import torch
try:
    import torch_npu  # noqa: F401
except ImportError:
    torch_npu = None

MANIFEST = json.loads(${JSON.stringify(manifestJson)})
CASES = MANIFEST["cases"]
RUNTIME_PROFILE_ID = ${JSON.stringify(options.runtimeProfileId ?? 'python-callable')}

${buildPythonDtypeAndTensorHelpers()}

${buildWorkerGlue()}
`;
}

export function buildPythonCallableVerifyScript(
  contract: FrozenSpecContract,
  manifest: CaseManifest,
): string {
  const manifestJson = JSON.stringify(manifest);
  const policyJson = JSON.stringify(contract.accuracyPolicy);
  const goldenRelPath = JSON.stringify(contract.frozenFiles.goldenScriptRelPath);
  const operatorName = JSON.stringify(contract.operatorName);
  const attributesJson = JSON.stringify(contract.attributes ?? {});
  const backendId = JSON.stringify(contract.executionPlan?.language.id ?? 'python');
  const adapter = JSON.stringify(contract.executionPlan?.invocation.adapter ?? 'python-callable');

  return `#!/usr/bin/env python3
"""Auto-generated python-callable double-golden verifier for ${contract.operatorName}."""

import argparse
import hashlib
import importlib.util
import inspect
import json
import math
import os
import subprocess
import sys
from pathlib import Path

import torch
try:
    import torch_npu  # noqa: F401
except ImportError:
    torch_npu = None

OPERATOR_NAME = ${operatorName}
BACKEND_ID = ${backendId}
INVOCATION_ADAPTER = ${adapter}
GOLDEN_REL_PATH = ${goldenRelPath}
ATTRIBUTES = json.loads(${JSON.stringify(attributesJson)})
POLICY = json.loads(${JSON.stringify(policyJson)})
MANIFEST = json.loads(${JSON.stringify(manifestJson)})
CASES = MANIFEST["cases"]
JSON_BEGIN = ${JSON.stringify(MULTIOPS_JSON_BEGIN_MARKER)}
JSON_END = ${JSON.stringify(MULTIOPS_JSON_END_MARKER)}


${buildPythonDtypeAndTensorHelpers()}


def _load_golden_module(golden_path: Path):
    spec = importlib.util.spec_from_file_location("multiops_frozen_golden", str(golden_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Failed to load golden reference module: {golden_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _verify_frozen_manifest_entries(frozen_dir: Path) -> None:
    manifest_path = frozen_dir / "manifest.sha256"
    if not manifest_path.is_file():
        raise RuntimeError(f"frozen manifest is missing: {manifest_path}")
    covered = set()
    for line in manifest_path.read_text(encoding="utf-8").splitlines():
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        digest, rel = parts[0].strip(), parts[1].strip().lstrip("*")
        target = frozen_dir / rel
        if not target.is_file():
            raise RuntimeError(f"manifest lists missing frozen file: {rel}")
        actual = _sha256_file(target)
        if actual != digest:
            raise RuntimeError(f"frozen file SHA-256 mismatch for {rel}: manifest {digest}, actual {actual}")
        covered.add(rel)
    if GOLDEN_REL_PATH not in covered:
        raise RuntimeError(f"golden reference {GOLDEN_REL_PATH} is not covered by manifest.sha256")


def _call_ref(fn, tensors, attrs: dict):
    sig = inspect.signature(fn)
    params = list(sig.parameters.values())
    has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params)
    if has_var_kw:
        return fn(*tensors, **attrs)
    kwargs = {}
    for p in params[len(tensors):]:
        if p.name in attrs and p.kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY):
            kwargs[p.name] = attrs[p.name]
    if kwargs:
        return fn(*tensors, **kwargs)
    return fn(*tensors)


def _require_high_precision_golden(golden_list):
    for index, tensor in enumerate(golden_list):
        if isinstance(tensor, torch.Tensor) and tensor.is_floating_point() and tensor.dtype not in (torch.float32, torch.float64):
            raise RuntimeError(
                f"compute_golden returned low-precision output[{index}] dtype={tensor.dtype}; "
                "upcast inputs inside compute_golden to torch.float64 and return torch.float64/torch.float32"
            )


def _resolve_ref_fns(golden_mod):
    golden_fn = getattr(golden_mod, "compute_golden", None) or getattr(golden_mod, "golden_reference", None)
    if golden_fn is None:
        raise RuntimeError("Frozen golden script must define compute_golden(...) or golden_reference(...)")
    baseline_fn = (
        getattr(golden_mod, "compute_baseline", None)
        or getattr(golden_mod, "baseline_reference", None)
        or golden_fn
    )
    return golden_fn, baseline_fn


def _evaluate_case_outputs(case_spec: dict, golden_list, baseline_list, actual_list):
    specs = case_spec["outputs"]
    if len(golden_list) != len(specs):
        raise ValueError(f"Reference output arity mismatch for case '{case_spec['caseId']}'")
    if len(baseline_list) != len(golden_list) or len(actual_list) != len(golden_list):
        raise ValueError(f"Output arity mismatch for case '{case_spec['caseId']}'")
    evals = [_evaluate_tensor(spec, g, b, a) for (spec, g, b, a) in zip(specs, golden_list, baseline_list, actual_list)]
    return {
        "passed": all(e["passed"] for e in evals),
        "totalElements": sum(e["totalElements"] for e in evals),
        "hasNanOrInf": any(e["hasNanOrInf"] for e in evals),
        "elementwiseFailCount": sum(e["elementwiseFailCount"] for e in evals),
        "maxRelError": max(e["maxRelError"] for e in evals),
        "maxAbsError": max(e["maxAbsError"] for e in evals),
        "rmse": max(e["rmse"] for e in evals),
        "rmseBaseline": max(e["rmseBaseline"] for e in evals),
        "errorBalance": max(evals, key=lambda e: e["absErrorBalance"])["errorBalance"],
        "absErrorBalance": max(e["absErrorBalance"] for e in evals),
        "reason": next((e["reason"] for e in evals if e.get("reason")), None),
        "contractMismatch": any(e.get("contractMismatch") for e in evals),
    }


def _select_cases(cases: list, *, smoke_only: bool, max_cases: int, requested_ids):
    if requested_ids:
        wanted = [cid for cid in str(requested_ids).split(",") if cid]
        known = {c["caseId"]: c for c in cases}
        missing = [cid for cid in wanted if cid not in known]
        if missing:
            raise ValueError(f"Requested verification case ID(s) not found in manifest: {missing}")
        return [known[cid] for cid in wanted]
    if not smoke_only and max_cases <= 0:
        return list(cases)
    limit = max_cases if max_cases > 0 else 2
    selected = []
    for cid in (MANIFEST.get("primaryCaseId"), MANIFEST.get("tailCaseId"), MANIFEST.get("boundaryCaseId")):
        if cid is None:
            continue
        for c in cases:
            if c["caseId"] == cid and c not in selected and len(selected) < limit:
                selected.append(c)
    for c in cases:
        if len(selected) >= limit:
            break
        if c not in selected:
            selected.append(c)
    return selected[:limit]


def _element_size(dtype: torch.dtype) -> int:
    return torch.empty((), dtype=dtype).element_size()


def _write_input_pack(cpu_inputs, case_spec, io_dir: Path):
    io_dir.mkdir(parents=True, exist_ok=True)
    meta = {"tensors": []}
    payload = bytearray()
    for tensor, spec in zip(cpu_inputs, case_spec["inputs"]):
        raw = tensor.detach().cpu().contiguous().view(torch.uint8).numpy().tobytes()
        meta["tensors"].append({
            "name": spec["name"],
            "shape": [int(x) for x in spec["shape"]],
            "dtype": str(spec["dtype"]).upper(),
            "numel": int(tensor.numel()),
            "bytes": len(raw),
            "offset": len(payload),
        })
        payload.extend(raw)
    meta_path = io_dir / "inputs.json"
    bin_path = io_dir / "inputs.bin"
    meta_path.write_text(json.dumps(meta), encoding="utf-8")
    bin_path.write_bytes(bytes(payload))
    return meta_path, bin_path


def _raw_bytes_to_tensor(data: bytes, dtype: torch.dtype, shape) -> torch.Tensor:
    elem = _element_size(dtype)
    if elem <= 0 or len(data) % elem != 0:
        raise ValueError(f"raw byte length {len(data)} is not divisible by element size {elem}")
    tensor = torch.frombuffer(bytearray(data), dtype=torch.uint8).view(dtype)
    expected = 1
    for dim in shape:
        expected *= int(dim)
    if tensor.numel() != expected:
        raise ValueError(f"raw byte payload holds {tensor.numel()} elements, expected {expected}")
    return tensor.reshape(tuple(int(d) for d in shape))


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _emit(report):
    print(JSON_BEGIN)
    print(json.dumps(report))
    print(JSON_END)


def _run_worker(args, worker_script: Path, case_spec, cpu_inputs, io_dir: Path, expected_source_sha: str, cache_dir: Path, patterns=None):
    in_meta, in_bin = _write_input_pack(cpu_inputs, case_spec, io_dir)
    case_path = io_dir / "case.json"
    case_path.write_text(json.dumps(case_spec), encoding="utf-8")
    out_meta_path = io_dir / "outputs.json"
    out_bin_path = io_dir / "outputs.bin"
    isolation = []
    if args.isolation_command:
        isolation = json.loads(args.isolation_command)
    worker_cmd = isolation + [
        sys.executable, str(worker_script),
        "--mode", "verify",
        "--source-root", str(args.source_root),
        "--entry-point", str(args.entry_point),
        "--expect-source-sha256", expected_source_sha,
        "--cache-dir", str(cache_dir),
        "--backend-id", BACKEND_ID,
        "--runtime-fingerprint", str(args.runtime_fingerprint or ""),
        "--case-json", str(case_path),
        "--input-meta", str(in_meta),
        "--input-bin", str(in_bin),
        "--output-meta", str(out_meta_path),
        "--output-bin", str(out_bin_path),
    ]
    if patterns is not None:
        dirty_path = Path(args.dirty_output_bin) if str(args.dirty_output_bin or "") else (io_dir / "dirty_outputs.bin")
        worker_cmd.extend([
            "--gm-init-patterns", ",".join(patterns),
            "--dirty-output-bin", str(dirty_path),
        ])
    if args.require_npu:
        worker_cmd.append("--require-npu")
    env = None
    if isolation:
        keep = (
            "PATH", "HOME", "LD_LIBRARY_PATH", "PYTHONPATH", "ASCEND_HOME_PATH",
            "ASCEND_OPP_PATH", "ASCEND_RT_VISIBLE_DEVICES", "TILELANG_LIBRARY_PATH",
            "TILELANG_CACHE_DIR",
        )
        env = {key: os.environ[key] for key in keep if key in os.environ}
    proc = subprocess.run(worker_cmd, capture_output=True, text=True, env=env)
    if not out_meta_path.exists():
        raise RuntimeError(f"isolated python worker produced no metadata (exit {proc.returncode}): {proc.stderr[-800:]}")
    meta = json.loads(out_meta_path.read_text(encoding="utf-8"))
    if not meta.get("ok"):
        raise RuntimeError(f"isolated python worker {meta.get('stage')} failure: {meta.get('error')}")
    if proc.returncode != 0:
        raise RuntimeError(f"isolated python worker exited with code {proc.returncode}")
    if str(meta.get("sourceSha256", "")) != expected_source_sha:
        raise RuntimeError(
            f"python worker source SHA-256 {meta.get('sourceSha256')} does not match expected {expected_source_sha}"
        )
    if args.require_npu and str(meta.get("device", "")) == "cpu":
        raise RuntimeError("candidate python worker fell back to CPU; real-device verification requires NPU")
    reported = meta.get("outputs") or []
    output_specs = case_spec["outputs"]
    if len(reported) != len(output_specs):
        raise RuntimeError(f"worker output arity mismatch: manifest={len(output_specs)}, worker={len(reported)}")
    data = out_bin_path.read_bytes()
    actual = []
    for spec, out in zip(output_specs, reported):
        dtype = _dtype_from_name(spec["dtype"])
        expected_shape = [int(x) for x in spec["shape"]]
        if str(out.get("name")) != str(spec["name"]):
            raise RuntimeError(f"worker output name mismatch: {out.get('name')} vs {spec['name']}")
        if [int(x) for x in out.get("shape") or []] != expected_shape:
            raise RuntimeError(f"worker output shape mismatch for '{spec['name']}'")
        if str(out.get("dtype", "")).upper() != str(spec["dtype"]).upper():
            raise RuntimeError(f"worker output dtype mismatch for '{spec['name']}'")
        numel = 1
        for dim in expected_shape:
            numel *= int(dim)
        if int(out.get("numel", -1)) != int(numel):
            raise RuntimeError(f"worker output numel mismatch for '{spec['name']}'")
        byte_count = int(out.get("bytes", -1))
        if byte_count != int(numel) * _element_size(dtype):
            raise RuntimeError(f"worker output byte size mismatch for '{spec['name']}'")
        offset = int(out.get("offset", -1))
        if offset < 0 or offset + byte_count > len(data):
            raise RuntimeError(f"worker output offset out of range for '{spec['name']}'")
        chunk = data[offset : offset + byte_count]
        actual.append(_raw_bytes_to_tensor(bytes(chunk), dtype, expected_shape).clone())
    return actual, meta


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--work-dir", required=True)
    parser.add_argument("--frozen-dir", required=True)
    parser.add_argument("--smoke-only", action="store_true")
    parser.add_argument("--max-cases", type=int, default=0)
    parser.add_argument("--case-ids", default="")
    parser.add_argument("--worker-script", required=True)
    parser.add_argument("--source-root", required=True)
    parser.add_argument("--entry-point", required=True)
    parser.add_argument("--expect-source-sha256", default="")
    parser.add_argument("--expect-frozen-sha256", default="")
    parser.add_argument("--runtime-fingerprint", default="")
    parser.add_argument("--require-npu", action="store_true")
    parser.add_argument("--isolation-command", default="")
    parser.add_argument("--cache-dir", default="")
    parser.add_argument("--gm-init-mode", default="default")
    parser.add_argument("--gm-init-patterns", default="")
    parser.add_argument("--dirty-output-bin", default="")
    parser.add_argument("--determinism-runs", type=int, default=1)
    parser.add_argument("--determinism-patterns", default="")
    args = parser.parse_args()

    work_dir = Path(args.work_dir)
    frozen_dir = Path(args.frozen_dir)
    source_root = Path(args.source_root)
    worker = Path(args.worker_script)
    cache_dir = Path(args.cache_dir) if args.cache_dir else (work_dir / ".multiops-runner" / "python_jit_cache")
    gm_init_mode = str(args.gm_init_mode or "default")
    determinism_runs = int(args.determinism_runs)
    determinism_patterns_arg = str(args.determinism_patterns or "")
    gm_init_patterns_arg = str(args.gm_init_patterns or "")
    determinism_enabled = (
        determinism_runs >= 2
        or gm_init_mode != "default"
        or bool(determinism_patterns_arg.strip())
        or bool(gm_init_patterns_arg.strip())
    )
    if determinism_patterns_arg.strip():
        reset_patterns = [p.strip() for p in determinism_patterns_arg.split(",") if p.strip()]
    elif gm_init_patterns_arg.strip():
        reset_patterns = [p.strip() for p in gm_init_patterns_arg.split(",") if p.strip()]
    elif determinism_runs >= 2:
        _cycle = ["zero", "dirty_nan", "dirty_magic", "dirty_nan", "zero"]
        reset_patterns = [_cycle[i % len(_cycle)] for i in range(determinism_runs)]
    else:
        reset_patterns = [gm_init_mode]
    if not reset_patterns:
        reset_patterns = [gm_init_mode]
    expect_dirty = any(p.startswith("dirty_") for p in reset_patterns)
    executed_ids = []
    source_sha = ""
    frozen_manifest_sha256 = ""
    report_device = "cpu"

    if hasattr(torch, "npu") and torch.npu.is_available():
        torch.npu.set_device(0)

    try:
        manifest_path = frozen_dir / "manifest.sha256"
        if manifest_path.is_file():
            frozen_manifest_sha256 = _sha256_file(manifest_path)
        _verify_frozen_manifest_entries(frozen_dir)
        if args.expect_frozen_sha256:
            if frozen_manifest_sha256 != args.expect_frozen_sha256:
                raise RuntimeError(
                    f"frozen manifest SHA-256 mismatch: read {frozen_manifest_sha256}, expected {args.expect_frozen_sha256}"
                )
        if not worker.is_file():
            raise RuntimeError(f"runner-owned python worker is missing: {worker}")
        # Parent computes the expected source digest itself from the candidate tree.
        entries = []
        base = source_root / "op_kernel"
        for p in sorted(base.rglob("*.py")):
            if "__pycache__" in p.parts:
                continue
            entries.append((p.relative_to(source_root).as_posix(), hashlib.sha256(p.read_bytes()).hexdigest()))
        entries.sort(key=lambda item: item[0])
        digest = hashlib.sha256()
        for rel, sha in entries:
            digest.update(f"{rel}\\0{sha}\\n".encode("utf-8"))
        source_sha = digest.hexdigest() if entries else ""
        if not source_sha:
            raise RuntimeError(f"no Python kernel sources found under {base}")
        if args.expect_source_sha256 and source_sha != args.expect_source_sha256:
            raise RuntimeError(f"candidate source SHA-256 mismatch: read {source_sha}, expected {args.expect_source_sha256}")
        golden_mod = _load_golden_module(frozen_dir / GOLDEN_REL_PATH)
        golden_fn, baseline_fn = _resolve_ref_fns(golden_mod)
        device = "npu:0" if (hasattr(torch, "npu") and torch.npu.is_available()) else "cpu"
        report_device = device
        selected = _select_cases(CASES, smoke_only=bool(args.smoke_only), max_cases=int(args.max_cases), requested_ids=args.case_ids)
    except Exception as exc:
        _emit({
            "passed": False, "cases": [], "worstMaxRelError": 0.0, "worstMaxAbsError": 0.0,
            "worstRmse": 0.0, "worstAbsErrorBalance": 0.0, "failedCaseIds": [], "executedCaseIds": [],
            "device": report_device, "sourceSha256": source_sha, "soSha256": "",
            "manifestSha256": frozen_manifest_sha256, "toolFailure": True, "error": str(exc),
            "invocationAdapter": INVOCATION_ADAPTER, "backendId": BACKEND_ID,
            "runtimeFingerprint": args.runtime_fingerprint or "",
        })
        sys.exit(3)

    case_results = []
    failed_case_ids = []
    worst_rel = 0.0
    worst_abs = 0.0
    worst_rmse = 0.0
    worst_abs_eb = 0.0
    gm_cases_checked = 0
    gm_cases_passed = 0
    dirty_failed_case_ids = []
    poison_residue_detected = False
    case_run_hashes = {}
    mismatched_case_ids = []
    for case_spec in selected:
        case_id = case_spec["caseId"]
        executed_ids.append(case_id)
        seed = int(case_spec.get("seed", MANIFEST.get("randomSeed", 2026)))
        case_attrs = dict(case_spec.get("attrs") or {})
        torch.manual_seed(seed)
        try:
            cpu_inputs = [
                _make_input_tensor(spec["shape"], _dtype_from_name(spec["dtype"]), case_spec)
                for spec in case_spec["inputs"]
            ]
            golden_list = _normalize_tensor_outputs(_call_ref(golden_fn, cpu_inputs, case_attrs))
            _require_high_precision_golden(golden_list)
            try:
                baseline_list = _normalize_tensor_outputs(_call_ref(baseline_fn, [t.to(device) for t in cpu_inputs], case_attrs))
            except Exception:
                baseline_list = _normalize_tensor_outputs(_call_ref(baseline_fn, cpu_inputs, case_attrs))
            io_dir = work_dir / ".multiops-runner" / "python_io" / case_id
            actual_list, worker_meta = _run_worker(
                args,
                worker,
                case_spec,
                cpu_inputs,
                io_dir,
                source_sha,
                cache_dir,
                reset_patterns if determinism_enabled else None,
            )
            if worker_meta.get("runtimeFingerprint"):
                pass
            run_hashes = []
            bitwise_identical = True
            dirty_bin_path = None
            dirty_matches_primary = False
            if determinism_enabled:
                det_meta = worker_meta.get("determinism") if isinstance(worker_meta, dict) else None
                if not isinstance(det_meta, dict):
                    raise RuntimeError("python worker did not report determinism metadata")
                run_hashes = [str(h) for h in (det_meta.get("runHashes") or [])]
                bitwise_identical = bool(det_meta.get("bitwiseIdentical", True))
                dirty_bin_path = Path(args.dirty_output_bin) if str(args.dirty_output_bin or "") else (io_dir / "dirty_outputs.bin")
                dirty_matches_primary = (
                    bool(worker_meta.get("dirtyMatchesPrimary", False))
                    if isinstance(worker_meta, dict)
                    else False
                )
        except Exception as exc:
            _emit({
                "passed": False, "cases": case_results, "worstMaxRelError": worst_rel,
                "worstMaxAbsError": worst_abs, "worstRmse": worst_rmse,
                "worstAbsErrorBalance": worst_abs_eb, "failedCaseIds": failed_case_ids + [case_id],
                "executedCaseIds": executed_ids, "device": report_device, "sourceSha256": source_sha,
                "soSha256": "", "manifestSha256": frozen_manifest_sha256, "toolFailure": True,
                "error": f"case '{case_id}' failed to execute: {exc}",
                "invocationAdapter": INVOCATION_ADAPTER, "backendId": BACKEND_ID,
                "runtimeFingerprint": args.runtime_fingerprint or "",
            })
            sys.exit(3)
        ev = _evaluate_case_outputs(case_spec, golden_list, baseline_list, actual_list)
        case_results.append({
            "caseId": case_id, "passed": ev["passed"], "totalElements": ev["totalElements"],
            "hasNanOrInf": ev["hasNanOrInf"], "elementwiseFailCount": ev["elementwiseFailCount"],
            "maxRelError": ev["maxRelError"], "maxAbsError": ev["maxAbsError"], "rmse": ev["rmse"],
            "rmseBaseline": ev["rmseBaseline"], "errorBalance": ev["errorBalance"],
        })
        if not ev["passed"]:
            failed_case_ids.append(case_id)
        worst_rel = max(worst_rel, ev["maxRelError"])
        worst_abs = max(worst_abs, ev["maxAbsError"])
        worst_rmse = max(worst_rmse, ev["rmse"])
        worst_abs_eb = max(worst_abs_eb, ev["absErrorBalance"])
        if determinism_enabled:
            gm_cases_checked += 1
            if dirty_matches_primary:
                ev_dirty = ev
                if ev_dirty["passed"]:
                    gm_cases_passed += 1
                else:
                    dirty_failed_case_ids.append(case_id)
                if ev_dirty["hasNanOrInf"] or (ev["passed"] and not ev_dirty["passed"]):
                    poison_residue_detected = True
            else:
                dirty_payload = (
                    dirty_bin_path.read_bytes()
                    if (dirty_bin_path is not None and dirty_bin_path.is_file())
                    else None
                )
                if dirty_payload is not None or expect_dirty:
                    if dirty_payload is None:
                        dirty_failed_case_ids.append(case_id)
                        poison_residue_detected = True
                    else:
                        dirty_actual = []
                        consumed = 0
                        try:
                            for spec in case_spec["outputs"]:
                                dtype = _dtype_from_name(spec["dtype"])
                                byte_count = _element_size(dtype)
                                for dim in spec["shape"]:
                                    byte_count *= int(dim)
                                chunk = dirty_payload[consumed : consumed + byte_count]
                                if len(chunk) != byte_count:
                                    raise ValueError(
                                        f"dirty output payload truncated for '{spec['name']}'"
                                    )
                                dirty_actual.append(
                                    _raw_bytes_to_tensor(bytes(chunk), dtype, spec["shape"]).clone()
                                )
                                consumed += byte_count
                            if consumed != len(dirty_payload):
                                raise ValueError("dirty output payload has trailing bytes")
                            ev_dirty = _evaluate_case_outputs(
                                case_spec, golden_list, baseline_list, dirty_actual
                            )
                        except Exception as dirty_exc:
                            dirty_failed_case_ids.append(case_id)
                            poison_residue_detected = True
                        else:
                            if ev_dirty["passed"]:
                                gm_cases_passed += 1
                            else:
                                dirty_failed_case_ids.append(case_id)
                            if ev_dirty["hasNanOrInf"] or (ev["passed"] and not ev_dirty["passed"]):
                                poison_residue_detected = True
                else:
                    gm_cases_passed += 1
            case_run_hashes[case_id] = run_hashes
            if (
                not bitwise_identical
                or len(set(run_hashes)) > 1
                or len(run_hashes) != len(reset_patterns)
            ):
                mismatched_case_ids.append(case_id)

    print("MULTIOPS_EXECUTED_CASES=" + ",".join(executed_ids))
    _emit({
        "passed": len(failed_case_ids) == 0 and len(case_results) == len(selected),
        "cases": case_results,
        "worstMaxRelError": worst_rel, "worstMaxAbsError": worst_abs, "worstRmse": worst_rmse,
        "worstAbsErrorBalance": worst_abs_eb, "failedCaseIds": failed_case_ids,
        "executedCaseIds": executed_ids, "device": report_device, "sourceSha256": source_sha,
        "soSha256": "", "manifestSha256": frozen_manifest_sha256, "toolFailure": False,
        "invocationAdapter": INVOCATION_ADAPTER, "backendId": BACKEND_ID,
        "runtimeFingerprint": args.runtime_fingerprint or "",
        **({
            "gmDirtyInit": {
                "passed": (
                    gm_cases_checked == gm_cases_passed
                    and len(dirty_failed_case_ids) == 0
                    and not poison_residue_detected
                ),
                "patternsTested": reset_patterns,
                "casesChecked": gm_cases_checked,
                "casesPassed": gm_cases_passed,
                "failedCaseIds": dirty_failed_case_ids,
                "poisonResidueDetected": poison_residue_detected,
            },
            "determinism": {
                "passed": len(mismatched_case_ids) == 0,
                "runs": len(reset_patterns),
                "resetPatterns": reset_patterns,
                "casesChecked": len(case_results),
                "mismatchedCaseIds": mismatched_case_ids,
                "perCaseHashes": case_run_hashes,
            },
        } if determinism_enabled else {}),
    })


if __name__ == "__main__":
    main()
`;
}
