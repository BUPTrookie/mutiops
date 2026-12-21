import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FrozenSpecContract } from '@multiops/contracts';
import type { CaseManifest } from './case-manifest.js';
import {
  MULTIOPS_JSON_BEGIN_MARKER,
  MULTIOPS_JSON_END_MARKER,
} from './cann-parsers.js';
import { computePythonSourceSha256, resolvePythonEntryPoint } from './python-invocation.js';
import { buildPythonDtypeAndTensorHelpers } from './generic-a5-harness.js';

export interface PythonSealedBundleFile {
  path: string;
  sha256: string;
  contentBase64: string;
}

export interface PythonSealedBundle {
  schemaVersion: '1.0';
  sealKind: 'source-bundle';
  backendId: string;
  entryPoint: string;
  sourceSha256: string;
  frozenManifestSha256: string;
  files: PythonSealedBundleFile[];
}

function isSafeBundleRelPath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.startsWith('/') || relPath.includes('\\')) {
    return false;
  }
  const parts = relPath.split('/');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    return false;
  }
  return relPath.startsWith('op_kernel/') && relPath.toLowerCase().endsWith('.py');
}

async function collectPythonFiles(
  sourceDir: string,
): Promise<Array<{ relPath: string; bytes: Buffer }>> {
  const files: Array<{ relPath: string; bytes: Buffer }> = [];
  const opKernel = path.join(sourceDir, 'op_kernel');
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    let entries: Array<import('node:fs').Dirent>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === '__pycache__' || entry.isSymbolicLink()) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      const rel = `${relPrefix}${entry.name}`;
      if (entry.isDirectory()) {
        await walk(abs, `${rel}/`);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.py')) {
        files.push({ relPath: rel, bytes: await fs.readFile(abs) });
      }
    }
  };
  await walk(opKernel, 'op_kernel/');
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return files;
}

export async function buildPythonSealedBundleFromDir(params: {
  sourceDir: string;
  contract: FrozenSpecContract;
  manifestSha256?: string;
}): Promise<
  | { ok: true; bundle: PythonSealedBundle; bytes: Buffer; sha256: string }
  | { ok: false; reason: string }
> {
  const sourceSha256 = await computePythonSourceSha256(params.sourceDir);
  if (sourceSha256 === undefined) {
    return { ok: false, reason: 'No Python kernel sources found under op_kernel/ for sealed bundle' };
  }
  const files = await collectPythonFiles(params.sourceDir);
  if (files.length === 0) {
    return { ok: false, reason: 'No Python kernel files collected for sealed bundle' };
  }
  const bundle: PythonSealedBundle = {
    schemaVersion: '1.0',
    sealKind: 'source-bundle',
    backendId: params.contract.executionPlan?.language.id ?? 'python',
    entryPoint: resolvePythonEntryPoint(params.contract).entryPoint,
    sourceSha256,
    frozenManifestSha256:
      params.manifestSha256 ?? params.contract.frozenFiles.manifestSha256,
    files: files.map((file) => ({
      path: file.relPath,
      sha256: createHash('sha256').update(file.bytes).digest('hex'),
      contentBase64: file.bytes.toString('base64'),
    })),
  };
  const bytes = Buffer.from(JSON.stringify(bundle), 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { ok: true, bundle, bytes, sha256 };
}

export function readPythonSealedBundle(
  bytes: Buffer,
  expectedSha256?: string,
): { ok: true; bundle: PythonSealedBundle } | { ok: false; reason: string } {
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha256 !== undefined && actualSha !== expectedSha256) {
    return {
      ok: false,
      reason: `Sealed source bundle SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    return {
      ok: false,
      reason: `Sealed source bundle is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, reason: 'Sealed source bundle must be a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== '1.0' || obj.sealKind !== 'source-bundle') {
    return { ok: false, reason: 'Sealed source bundle has an unsupported schema/kind' };
  }
  if (
    typeof obj.backendId !== 'string' ||
    typeof obj.entryPoint !== 'string' ||
    typeof obj.sourceSha256 !== 'string' ||
    typeof obj.frozenManifestSha256 !== 'string' ||
    !Array.isArray(obj.files) ||
    obj.files.length === 0
  ) {
    return { ok: false, reason: 'Sealed source bundle is missing required fields' };
  }
  const files: PythonSealedBundleFile[] = [];
  const seen = new Set<string>();
  const digest = createHash('sha256');
  const ordered = [...(obj.files as Array<Record<string, unknown>>)].sort((a, b) =>
    String(a.path ?? '') < String(b.path ?? '') ? -1 : 1,
  );
  for (const raw of ordered) {
    const rel = String(raw.path ?? '');
    if (!isSafeBundleRelPath(rel)) {
      return { ok: false, reason: `Sealed source bundle contains unsafe path: ${rel}` };
    }
    if (seen.has(rel)) {
      return { ok: false, reason: `Sealed source bundle contains duplicate path: ${rel}` };
    }
    seen.add(rel);
    if (typeof raw.contentBase64 !== 'string' || typeof raw.sha256 !== 'string') {
      return { ok: false, reason: `Sealed source bundle file entry is malformed: ${rel}` };
    }
    const content = Buffer.from(raw.contentBase64, 'base64');
    const fileSha = createHash('sha256').update(content).digest('hex');
    if (fileSha !== raw.sha256) {
      return { ok: false, reason: `Sealed source bundle file SHA-256 mismatch: ${rel}` };
    }
    digest.update(`${rel}\0${fileSha}\n`);
    files.push({ path: rel, sha256: fileSha, contentBase64: raw.contentBase64 });
  }
  const computedSourceSha = digest.digest('hex');
  if (computedSourceSha !== obj.sourceSha256) {
    return {
      ok: false,
      reason: `Sealed source bundle source SHA-256 mismatch: declared ${obj.sourceSha256}, computed ${computedSourceSha}`,
    };
  }
  return {
    ok: true,
    bundle: {
      schemaVersion: '1.0',
      sealKind: 'source-bundle',
      backendId: obj.backendId,
      entryPoint: obj.entryPoint,
      sourceSha256: obj.sourceSha256,
      frozenManifestSha256: obj.frozenManifestSha256,
      files,
    },
  };
}

export async function extractPythonSealedBundleToDir(
  bundle: PythonSealedBundle,
  targetDir: string,
): Promise<{ ok: true; sourceRoot: string } | { ok: false; reason: string }> {
  const root = path.resolve(targetDir);
  await fs.rm(root, { recursive: true, force: true });
  for (const file of bundle.files) {
    if (!isSafeBundleRelPath(file.path)) {
      return { ok: false, reason: `Unsafe bundle path: ${file.path}` };
    }
    const dest = path.resolve(root, file.path);
    if (!dest.startsWith(`${root}${path.sep}`)) {
      return { ok: false, reason: `Bundle path escapes target directory: ${file.path}` };
    }
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, Buffer.from(file.contentBase64, 'base64'));
  }
  return { ok: true, sourceRoot: root };
}

/**
 * Shared Python glue for loading a python-callable entry point and for invoking
 * an `abi-so` competitor through the MultiOps ABI v2 descriptors.
 */
function buildHarnessCallingGlue(): string {
  return `
import ctypes

def _source_sha(source_root: Path) -> str:
    base = source_root / "op_kernel"
    entries = []
    if base.is_dir():
        for p in sorted(base.rglob("*.py")):
            if "__pycache__" in p.parts:
                continue
            entries.append((p.relative_to(source_root).as_posix(), hashlib.sha256(p.read_bytes()).hexdigest()))
    entries.sort(key=lambda item: item[0])
    digest = hashlib.sha256()
    for rel, sha in entries:
        digest.update(f"{rel}\\0{sha}\\n".encode("utf-8"))
    return digest.hexdigest() if entries else ""


_MODULE_SEQ = [0]


def _load_python_entry(source_root: Path, entry_point: str, label: str):
    if "::" in entry_point:
        rel_file, symbol = entry_point.split("::", 1)
    else:
        rel_file, symbol = entry_point, "run"
    rel_file = rel_file.lstrip("/")
    target = source_root / rel_file
    if not target.is_file():
        raise RuntimeError(f"{label} entry file not found: {target}")
    for p in (str(source_root / "op_kernel"), str(source_root)):
        if p not in sys.path:
            sys.path.insert(0, p)
    _MODULE_SEQ[0] += 1
    mod_name = f"_multiops_{label}_{_MODULE_SEQ[0]}"
    spec = importlib.util.spec_from_file_location(mod_name, str(target))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"{label} cannot import entry file: {target}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    fn = getattr(module, symbol or "run", None)
    if not callable(fn):
        raise RuntimeError(f"{label} entry {symbol or 'run'} is not callable in {target}")
    return fn


def _load_baseline_entry(spec: dict, runtime_root: Path):
    kind = str(spec.get("kind", ""))
    if kind == "python-callable":
        root = runtime_root / str(spec.get("runtimeRelPath") or ".")
        entry = str(spec.get("entryPoint") or "")
        if entry and "::" in entry:
            return _load_python_entry(root, entry, "baseline")
        module_name = str(spec.get("module") or "").strip()
        callable_name = str(spec.get("callable") or "run").strip() or "run"
        if not module_name:
            raise RuntimeError("python-callable baseline requires module or entryPoint")
        for p in (str(root / "op_kernel"), str(root)):
            if p not in sys.path:
                sys.path.insert(0, p)
        module = importlib.import_module(module_name)
        fn = getattr(module, callable_name, None)
        if not callable(fn):
            raise RuntimeError(f"baseline callable {module_name}:{callable_name} is not callable")
        return fn
    if kind == "abi-so":
        so_path = runtime_root / str(spec.get("artifactRelPath") or "")
        if not so_path.is_file():
            raise RuntimeError(f"abi-so baseline artifact not found: {so_path}")
        lib = ctypes.CDLL(str(so_path))

        class MultiOpsTensorDesc(ctypes.Structure):
            _fields_ = [
                ("data", ctypes.c_void_p),
                ("ndim", ctypes.c_int64),
                ("shape", ctypes.c_int64 * 8),
                ("dtype", ctypes.c_int32),
                ("numel", ctypes.c_int64),
            ]

        ver_fn = getattr(lib, "multiops_abi_version", None)
        if ver_fn is not None:
            ver_fn.restype = ctypes.c_int
            abi_v = int(ver_fn())
            if abi_v != 2:
                raise RuntimeError(f"unsupported abi-so baseline ABI version {abi_v} (expected 2)")
        launch = getattr(lib, "launch_op", None)
        if launch is None:
            raise RuntimeError("abi-so baseline does not export launch_op")
        launch.argtypes = [
            ctypes.c_int32,
            ctypes.POINTER(MultiOpsTensorDesc),
            ctypes.c_int32,
            ctypes.POINTER(MultiOpsTensorDesc),
            ctypes.c_char_p,
            ctypes.c_void_p,
        ]
        launch.restype = ctypes.c_int

        def _desc(tensor):
            desc = MultiOpsTensorDesc()
            desc.data = ctypes.c_void_p(int(tensor.data_ptr()))
            shape = tuple(int(d) for d in tensor.shape)
            desc.ndim = len(shape)
            for i, dim in enumerate(shape[:8]):
                desc.shape[i] = dim
            desc.dtype = int(_abi_dtype_code(tensor.dtype))
            desc.numel = int(tensor.numel())
            return desc

        def abi_launch(inputs, outputs, attrs, stream):
            in_descs = (MultiOpsTensorDesc * max(1, len(inputs)))(*[_desc(t) for t in inputs])
            out_descs = (MultiOpsTensorDesc * max(1, len(outputs)))(*[_desc(t) for t in outputs])
            attrs_json = json.dumps(attrs or {}, separators=(",", ":")).encode("utf-8")
            rc = launch(
                len(inputs),
                in_descs,
                len(outputs),
                out_descs,
                attrs_json,
                ctypes.c_void_p(int(stream) if stream is not None else 0),
            )
            if rc != 0:
                raise RuntimeError(f"launch_op rejected case with ABI status {rc}")

        return abi_launch
    raise RuntimeError(f"unsupported baseline kind: {kind}")


def _capture_timing_apis():
    orig_event = None
    npu_mod = getattr(torch, "npu", None)
    if npu_mod is not None and hasattr(npu_mod, "Event"):
        orig_event = npu_mod.Event
    orig_sync = getattr(npu_mod, "synchronize", None) if npu_mod is not None else None
    orig_fill = torch.Tensor.fill_
    orig_zero = torch.Tensor.zero_
    orig_copy = torch.Tensor.copy_
    orig_stream = getattr(npu_mod, "current_stream", None) if npu_mod is not None else None
    return {
        "event": orig_event,
        "sync": orig_sync,
        "fill_": orig_fill,
        "zero_": orig_zero,
        "copy_": orig_copy,
        "current_stream": orig_stream,
    }


def _stream_handle(apis):
    fn = apis.get("current_stream")
    if fn is None:
        return None
    try:
        stream = fn()
    except Exception:
        return None
    if stream is None:
        return None
    return getattr(stream, "npu_stream", stream)
`;
}

function renderPythonPrelude(contract: FrozenSpecContract, manifest: CaseManifest): string {
  return `#!/usr/bin/env python3
"""Runner-owned python-callable harness helper."""

import argparse
import hashlib
import importlib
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

JSON_BEGIN = ${JSON.stringify(MULTIOPS_JSON_BEGIN_MARKER)}
JSON_END = ${JSON.stringify(MULTIOPS_JSON_END_MARKER)}
POLICY = json.loads(${JSON.stringify(JSON.stringify(contract.accuracyPolicy))})
MANIFEST = json.loads(${JSON.stringify(JSON.stringify(manifest))})
CASES = MANIFEST["cases"]

${buildPythonDtypeAndTensorHelpers()}
${buildHarnessCallingGlue()}
`;
}

export function buildPythonPairedBenchScript(
  contract: FrozenSpecContract,
  manifest: CaseManifest,
  options: { order?: readonly ('candidate' | 'baseline')[]; warmupRuns?: number; repeatRuns?: number } = {},
): string {
  const literalOrder = options.order ?? ['candidate', 'baseline', 'baseline', 'candidate'];
  const defaultWarmup = options.warmupRuns ?? 2;
  const defaultRepeat = options.repeatRuns ?? 5;
  return `${renderPythonPrelude(contract, manifest)}
def _emit(report):
    print(JSON_BEGIN)
    print(json.dumps(report))
    print(JSON_END)


def _call_entry(fn, inputs, outputs, attrs, stream):
    sig = inspect.signature(fn)
    params = sig.parameters
    if "stream" in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        fn(inputs, outputs, attrs, stream=stream)
        return
    fn(inputs, outputs, attrs)


def _find_case(case_id):
    for c in CASES:
        if c["caseId"] == case_id:
            return c
    return CASES[0]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidate-root", required=True)
    parser.add_argument("--candidate-entry", required=True)
    parser.add_argument("--candidate-sha", required=True)
    parser.add_argument("--ref-root", required=True)
    parser.add_argument("--ref-entry", required=True)
    parser.add_argument("--ref-sha", required=True)
    parser.add_argument("--cache-dir", default="")
    parser.add_argument("--warmup", type=int, default=${defaultWarmup})
    parser.add_argument("--repeat", type=int, default=${defaultRepeat})
    parser.add_argument("--require-npu", action="store_true")
    args = parser.parse_args()

    candidate_root = Path(args.candidate_root).resolve()
    ref_root = Path(args.ref_root).resolve()
    if args.cache_dir:
        os.makedirs(args.cache_dir, exist_ok=True)
        os.environ["TILELANG_CACHE_DIR"] = args.cache_dir
        os.environ["TILELANG_TMP_DIR"] = os.path.join(args.cache_dir, "tmp")
        os.environ["TORCH_EXTENSIONS_DIR"] = os.path.join(args.cache_dir, "torch_ext")
        os.environ["TRITON_CACHE_DIR"] = os.path.join(args.cache_dir, "triton")
        os.environ["XDG_CACHE_HOME"] = args.cache_dir
    apis = _capture_timing_apis()
    try:
        if hasattr(torch, "npu") and torch.npu.is_available():
            torch.npu.set_device(0)
            device = "npu:0"
        else:
            device = "cpu"
        if args.require_npu and device == "cpu":
            raise RuntimeError("paired benchmark fell back to CPU; NPU is required")

        candidate_sha = _source_sha(candidate_root)
        if candidate_sha != args.candidate_sha:
            raise RuntimeError(f"candidate source SHA mismatch: {candidate_sha} != {args.candidate_sha}")
        ref_sha = _source_sha(ref_root)
        if ref_sha != args.ref_sha:
            raise RuntimeError(f"reference source SHA mismatch: {ref_sha} != {args.ref_sha}")

        candidate_fn = _load_python_entry(candidate_root, args.candidate_entry, "candidate")
        ref_fn = _load_python_entry(ref_root, args.ref_entry, "reference")

        case_spec = _find_case(MANIFEST.get("primaryCaseId"))
        seed = int(case_spec.get("seed", MANIFEST.get("randomSeed", 2026)))
        torch.manual_seed(seed)
        cpu_inputs = [
            _make_input_tensor(spec["shape"], _dtype_from_name(spec["dtype"]), case_spec)
            for spec in case_spec["inputs"]
        ]
        attrs = dict(case_spec.get("attrs") or {})
        sides = {}
        for name, fn in (("candidate", candidate_fn), ("baseline", ref_fn)):
            dev_inputs = [t.to(device).contiguous() for t in cpu_inputs]
            outputs = [
                torch.empty(tuple(int(d) for d in spec["shape"]), dtype=_dtype_from_name(spec["dtype"]), device=device).contiguous()
                for spec in case_spec["outputs"]
            ]
            sides[name] = {"fn": fn, "inputs": dev_inputs, "outputs": outputs, "samples": []}

        def _reset(side):
            for out_t in side["outputs"]:
                if out_t.is_floating_point():
                    apis["fill_"](out_t, float("nan"))
                else:
                    apis["zero_"](out_t)
            for dev_t, cpu_t in zip(side["inputs"], cpu_inputs):
                apis["copy_"](dev_t, cpu_t)

        def _measure(side):
            _reset(side)
            _sync = apis.get("sync")
            if _sync is not None:
                _sync()
            stream = _stream_handle(apis)
            if device.startswith("npu") and apis.get("event") is not None:
                start = apis["event"](enable_timing=True)
                end = apis["event"](enable_timing=True)
                start.record()
                _call_entry(side["fn"], side["inputs"], side["outputs"], attrs, stream)
                end.record()
                if _sync is not None:
                    _sync()
                elapsed_us = float(start.elapsed_time(end)) * 1000.0
            else:
                t0 = time.perf_counter_ns()
                _call_entry(side["fn"], side["inputs"], side["outputs"], attrs, stream)
                if _sync is not None:
                    _sync()
                elapsed_us = (time.perf_counter_ns() - t0) / 1000.0
            side["samples"].append(max(0.001, elapsed_us))

        warmup = max(0, int(args.warmup))
        repeat = max(1, int(args.repeat))
        # Warmup (including JIT compile) must finish outside paired timing.
        for name in ("candidate", "baseline"):
            for _ in range(warmup + 1):
                _reset(sides[name])
                _sync = apis.get("sync")
                if _sync is not None:
                    _sync()
                _call_entry(sides[name]["fn"], sides[name]["inputs"], sides[name]["outputs"], attrs, _stream_handle(apis))
                if _sync is not None:
                    _sync()

        order_cycle = list(${JSON.stringify(literalOrder)})
        recorded_order = []
        for _ in range(repeat):
            for side_name in order_cycle:
                _measure(sides[side_name])
                recorded_order.append(side_name)

        candidate_samples = sides["candidate"]["samples"]
        baseline_samples = sides["baseline"]["samples"]
        candidate_latency = float(statistics.median(candidate_samples))
        baseline_latency = float(statistics.median(baseline_samples))
        ref_samples = baseline_samples if "baseline" not in order_cycle else list(baseline_samples)
        candidate_side = candidate_samples
        combined = candidate_samples + baseline_samples
        spread = (max(combined) - min(combined)) / max(1e-9, statistics.median(combined)) * 100.0
        if _source_sha(candidate_root) != args.candidate_sha:
            raise RuntimeError("candidate source changed during paired measurement")
        if _source_sha(ref_root) != args.ref_sha:
            raise RuntimeError("reference source changed during paired measurement")
        _emit({
            "paired": {
                "refLatencyUs": baseline_latency,
                "candidateLatencyUs": candidate_latency,
                "ratio": baseline_latency / candidate_latency,
                "spreadPct": max(0.0, float(spread)),
                "order": [("ref" if item == "baseline" else "candidate") for item in recorded_order],
                "refSamplesUs": ref_samples,
                "candidateSamplesUs": candidate_side,
                "confirmed": True,
            },
            "sourceSha256": args.candidate_sha,
            "refSourceSha256": args.ref_sha,
            "device": device,
        })
        return 0
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"[python-paired-bench] {exc}\\n")
        return 3


if __name__ == "__main__":
    sys.exit(main())
`;
}

export function buildPythonBaselineBenchScript(
  contract: FrozenSpecContract,
  manifest: CaseManifest,
): string {
  return `${renderPythonPrelude(contract, manifest)}
def _emit(report):
    print(JSON_BEGIN)
    print(json.dumps(report))
    print(JSON_END)


def _call_entry(fn, inputs, outputs, attrs, stream):
    sig = inspect.signature(fn)
    params = sig.parameters
    if "stream" in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        fn(inputs, outputs, attrs, stream=stream)
        return
    fn(inputs, outputs, attrs)


def _call_ref(fn, tensors, attrs):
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


def _call_baseline(fn, inputs, outputs, attrs, stream):
    if getattr(fn, "_multiops_is_abi", False):
        fn(inputs, outputs, attrs, stream)
        return
    _call_entry(fn, inputs, outputs, attrs, stream)


def _validate_accuracy(fn, golden_path: Path, device: str, is_abi: bool, apis):
    spec = importlib.util.spec_from_file_location("multiops_baseline_golden", str(golden_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load golden reference: {golden_path}")
    golden_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(golden_mod)
    golden_fn = getattr(golden_mod, "compute_golden", None) or getattr(golden_mod, "golden_reference", None)
    if golden_fn is None:
        raise RuntimeError("golden reference does not define compute_golden/golden_reference")
    failed_cases = []
    worst_rel = 0.0
    for case_spec in CASES:
        case_id = case_spec["caseId"]
        seed = int(case_spec.get("seed", MANIFEST.get("randomSeed", 2026)))
        case_attrs = dict(case_spec.get("attrs") or {})
        torch.manual_seed(seed)
        cpu_inputs = [
            _make_input_tensor(spec["shape"], _dtype_from_name(spec["dtype"]), case_spec)
            for spec in case_spec["inputs"]
        ]
        golden_list = _normalize_tensor_outputs(_call_ref(golden_fn, cpu_inputs, case_attrs))
        baseline_list = golden_list
        dev_inputs = [t.to(device).contiguous() for t in cpu_inputs]
        outputs = [
            torch.empty(tuple(int(d) for d in spec["shape"]), dtype=_dtype_from_name(spec["dtype"]), device=device).contiguous()
            for spec in case_spec["outputs"]
        ]
        for out_t in outputs:
            if out_t.is_floating_point():
                apis["fill_"](out_t, float("nan"))
            else:
                apis["zero_"](out_t)
        _call_baseline(fn, dev_inputs, outputs, case_attrs, _stream_handle(apis))
        sync = apis.get("sync")
        if sync is not None:
            sync()
        actual = [t.detach().cpu().clone() for t in outputs]
        ev = _evaluate_case_outputs(case_spec, golden_list, baseline_list, actual)
        worst_rel = max(worst_rel, float(ev["maxRelError"]))
        if not ev["passed"]:
            failed_cases.append(case_id)
    if failed_cases:
        return "failed", f"golden mismatch on cases: {','.join(failed_cases)} (worstMaxRelError={worst_rel:.3e})"
    return "verified", f"matched frozen golden on all {len(CASES)} cases (worstMaxRelError={worst_rel:.3e})"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidate-root", required=True)
    parser.add_argument("--candidate-kind", choices=["python", "abi-so"], default="python")
    parser.add_argument("--candidate-sha", required=True)
    parser.add_argument("--entry-point", required=True)
    parser.add_argument("--baselines-json", required=True)
    parser.add_argument("--frozen-manifest-sha256", default="")
    parser.add_argument("--golden-path", default="")
    parser.add_argument("--validate-revision-ids", default="")
    parser.add_argument("--candidate-latency-us", type=float, default=0.0)
    parser.add_argument("--cache-dir", default="")
    parser.add_argument("--backend-id", default="python")
    parser.add_argument("--runtime-fingerprint", default="")
    parser.add_argument("--warmup", type=int, default=2)
    parser.add_argument("--repeat", type=int, default=5)
    parser.add_argument("--require-npu", action="store_true")
    args = parser.parse_args()

    candidate_root = Path(args.candidate_root).resolve()
    if args.cache_dir:
        os.makedirs(args.cache_dir, exist_ok=True)
        os.environ["TILELANG_CACHE_DIR"] = args.cache_dir
        os.environ["TILELANG_TMP_DIR"] = os.path.join(args.cache_dir, "tmp")
        os.environ["TORCH_EXTENSIONS_DIR"] = os.path.join(args.cache_dir, "torch_ext")
        os.environ["TRITON_CACHE_DIR"] = os.path.join(args.cache_dir, "triton")
        os.environ["XDG_CACHE_HOME"] = args.cache_dir
    apis = _capture_timing_apis()
    results = []
    try:
        specs = json.loads(Path(args.baselines_json).read_text(encoding="utf-8"))
        if hasattr(torch, "npu") and torch.npu.is_available():
            torch.npu.set_device(0)
            device = "npu:0"
        else:
            device = "cpu"
        if args.require_npu and device == "cpu":
            raise RuntimeError("baseline benchmark fell back to CPU; NPU is required")
        candidate_is_abi = args.candidate_kind == "abi-so"
        if candidate_is_abi:
            cand_artifact = candidate_root / args.entry_point
            if not cand_artifact.is_file():
                raise RuntimeError(f"candidate abi-so artifact not found: {cand_artifact}")
            actual_cand_sha = hashlib.sha256(cand_artifact.read_bytes()).hexdigest()
            if actual_cand_sha != args.candidate_sha:
                raise RuntimeError(f"candidate artifact SHA mismatch: {actual_cand_sha} != {args.candidate_sha}")
            candidate_fn = _load_baseline_entry(
                {"kind": "abi-so", "runtimeRoot": str(candidate_root), "artifactRelPath": args.entry_point},
                candidate_root,
            )
            candidate_fn._multiops_is_abi = True
        else:
            candidate_sha = _source_sha(candidate_root)
            if candidate_sha != args.candidate_sha:
                raise RuntimeError(f"candidate source SHA mismatch: {candidate_sha} != {args.candidate_sha}")
            candidate_fn = _load_python_entry(candidate_root, args.entry_point, "candidate")

        case_spec = None
        for c in CASES:
            if c["caseId"] == MANIFEST.get("primaryCaseId"):
                case_spec = c
                break
        if case_spec is None:
            case_spec = CASES[0]
        seed = int(case_spec.get("seed", MANIFEST.get("randomSeed", 2026)))
        torch.manual_seed(seed)
        cpu_inputs = [
            _make_input_tensor(spec["shape"], _dtype_from_name(spec["dtype"]), case_spec)
            for spec in case_spec["inputs"]
        ]
        attrs = dict(case_spec.get("attrs") or {})

        def make_side(fn, is_abi=False):
            dev_inputs = [t.to(device).contiguous() for t in cpu_inputs]
            outputs = [
                torch.empty(tuple(int(d) for d in spec["shape"]), dtype=_dtype_from_name(spec["dtype"]), device=device).contiguous()
                for spec in case_spec["outputs"]
            ]
            return {"fn": fn, "inputs": dev_inputs, "outputs": outputs, "samples": [], "is_abi": is_abi}

        def reset(side):
            for out_t in side["outputs"]:
                if out_t.is_floating_point():
                    apis["fill_"](out_t, float("nan"))
                else:
                    apis["zero_"](out_t)
            for dev_t, cpu_t in zip(side["inputs"], cpu_inputs):
                apis["copy_"](dev_t, cpu_t)

        def run_once(side, timed):
            reset(side)
            sync = apis.get("sync")
            if sync is not None:
                sync()
            stream = _stream_handle(apis)
            if timed and device.startswith("npu") and apis.get("event") is not None:
                start = apis["event"](enable_timing=True)
                end = apis["event"](enable_timing=True)
                start.record()
                _call_baseline(side["fn"], side["inputs"], side["outputs"], attrs, stream)
                end.record()
                if sync is not None:
                    sync()
                return float(start.elapsed_time(end)) * 1000.0
            t0 = time.perf_counter_ns()
            _call_baseline(side["fn"], side["inputs"], side["outputs"], attrs, stream)
            if sync is not None:
                sync()
            return (time.perf_counter_ns() - t0) / 1000.0

        candidate_side = make_side(candidate_fn)
        warmup = max(0, int(args.warmup))
        repeat = max(1, int(args.repeat))
        candidate_warmed = False
        validate_ids = [x for x in str(args.validate_revision_ids).split(",") if x]

        for spec in specs:
            base_result = {
                "baselineId": str(spec.get("baselineId")),
                "revisionId": str(spec.get("revisionId")),
                "label": str(spec.get("label") or spec.get("baselineId")),
                "kind": str(spec.get("kind")),
                "samplesUs": [],
                "accuracyStatus": "unverified",
                "evidenceKind": "paired",
                "confirmed": False,
            }
            try:
                if str(spec.get("kind")) == "recorded":
                    latency = float(spec.get("recordedLatencyUs") or 0.0)
                    if latency <= 0:
                        raise RuntimeError("recorded baseline has no positive recordedLatencyUs")
                    res = {**base_result, "status": "recorded", "latencyUs": latency,
                           "evidenceKind": "recorded", "confirmed": False}
                    cand_lat = float(args.candidate_latency_us)
                    if not candidate_side["samples"]:
                        candidate_warmed = True
                        for _ in range(warmup + 1):
                            run_once(candidate_side, timed=False)
                        for _ in range(repeat):
                            candidate_side["samples"].append(max(0.001, run_once(candidate_side, timed=True)))
                    cand_lat = float(statistics.median(candidate_side["samples"]))
                    res["candidateSamplesUs"] = list(candidate_side["samples"])
                    if cand_lat > 0:
                        res["candidateLatencyUs"] = cand_lat
                        res["speedupVsBaseline"] = latency / cand_lat
                    results.append(res)
                    continue
                if str(spec.get("kind")) == "python-callable":
                    runtime_root = Path(str(spec.get("runtimeRoot"))).resolve() if spec.get("runtimeRoot") else candidate_root
                    baseline_fn = _load_baseline_entry(spec, runtime_root)
                    is_abi = False
                    baseline_runtime_fp = args.runtime_fingerprint
                    if spec.get("runtimeRelPath"):
                        base_root = Path(str(spec.get("runtimeRoot") or runtime_root))
                        baseline_runtime_fp = f"{args.runtime_fingerprint}:{spec.get('runtimeSha256') or ''}"
                elif str(spec.get("kind")) == "abi-so":
                    runtime_root = Path(str(spec.get("runtimeRoot"))).resolve()
                    baseline_fn = _load_baseline_entry(spec, runtime_root)
                    baseline_fn._multiops_is_abi = True
                    is_abi = True
                    baseline_runtime_fp = ""
                else:
                    raise RuntimeError(f"unsupported baseline kind: {spec.get('kind')}")

                baseline_side = make_side(baseline_fn, is_abi)
                if not candidate_warmed:
                    for _ in range(warmup + 1):
                        run_once(candidate_side, timed=False)
                    candidate_warmed = True
                for _ in range(warmup + 1):
                    run_once(baseline_side, timed=False)

                order_cycle = ["candidate", "baseline", "baseline", "candidate"]
                recorded_order = []
                for _ in range(repeat):
                    for side_name in order_cycle:
                        side = candidate_side if side_name == "candidate" else baseline_side
                        side["samples"].append(max(0.001, run_once(side, timed=True)))
                        recorded_order.append(side_name)
                candidate_latency = float(statistics.median(candidate_side["samples"]))
                baseline_latency = float(statistics.median(baseline_side["samples"]))
                res = {
                    **base_result,
                    "status": "measured",
                    "latencyUs": baseline_latency,
                    "samplesUs": list(baseline_side["samples"]),
                    "candidateLatencyUs": candidate_latency,
                    "candidateSamplesUs": list(candidate_side["samples"]),
                    "speedupVsBaseline": baseline_latency / candidate_latency,
                    "confirmed": len(baseline_side["samples"]) >= 2 and len(candidate_side["samples"]) >= 2,
                    "order": recorded_order,
                    "measurementMethod": "npu_event" if device.startswith("npu") else "host_sync",
                    "runtimeFingerprint": args.runtime_fingerprint,
                    "baselineRuntimeFingerprint": baseline_runtime_fp,
                }
                if spec.get("revisionId") in validate_ids and args.golden_path:
                    acc_status, acc_note = _validate_accuracy(baseline_fn, Path(args.golden_path), device, is_abi, apis)
                    res["accuracyStatus"] = acc_status
                    res["accuracyNote"] = acc_note
                results.append(res)
            except Exception as exc:  # noqa: BLE001
                results.append({
                    **base_result,
                    "status": "error",
                    "evidenceKind": "paired" if str(spec.get("kind")) != "recorded" else "recorded",
                    "error": str(exc),
                })
        if not candidate_is_abi and _source_sha(candidate_root) != args.candidate_sha:
            raise RuntimeError("candidate source changed during baseline benchmark")
        if candidate_is_abi:
            actual_cand_sha = hashlib.sha256((candidate_root / args.entry_point).read_bytes()).hexdigest()
            if actual_cand_sha != args.candidate_sha:
                raise RuntimeError("candidate artifact changed during baseline benchmark")
        _emit({
            "results": results,
            "frozenManifestSha256": args.frozen_manifest_sha256,
            "candidateSha256": args.candidate_sha,
            "device": device,
            "backendId": args.backend_id,
            "runtimeFingerprint": args.runtime_fingerprint,
        })
        return 0
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"[python-baseline-bench] {exc}\\n")
        _emit({
            "results": results,
            "error": str(exc),
            "frozenManifestSha256": args.frozen_manifest_sha256,
            "candidateSha256": "",
            "device": "",
        })
        return 3


if __name__ == "__main__":
    sys.exit(main())
`;
}
