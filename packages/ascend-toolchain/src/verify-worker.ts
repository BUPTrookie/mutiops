import type { FrozenSpecContract } from '@multiops/contracts';

const DTYPE_HELPERS = `def _dtype_from_name(name: str) -> torch.dtype:
    mapping = {
        "FP16": torch.float16,
        "BF16": torch.bfloat16,
        "FP32": torch.float32,
        "FP64": torch.float64,
        "INT8": torch.int8,
        "INT32": torch.int32,
        "INT64": torch.int64,
        "BOOL": torch.bool,
    }
    key = str(name).strip().upper()
    if key not in mapping:
        raise ValueError(f"Unsupported tensor dtype '{name}'")
    return mapping[key]


def _abi_dtype_code(dtype: torch.dtype) -> int:
    mapping = {
        torch.float16: 0,
        torch.bfloat16: 1,
        torch.float32: 2,
        torch.int32: 3,
        torch.int64: 4,
        torch.int8: 5,
        torch.uint8: 6,
        torch.bool: 7,
    }
    if dtype not in mapping:
        raise ValueError(
            f"Device ABI does not support tensor dtype {dtype} (FP64 is a CPU-golden type only)"
        )
    return mapping[dtype]


def _element_bytes(dtype: torch.dtype) -> int:
    return torch.empty((), dtype=dtype).element_size()


def _tensor_to_raw_bytes(tensor: torch.Tensor) -> bytes:
    """Serialize a contiguous CPU tensor as raw bytes without NumPy dtype support issues
    (BF16 has no NumPy dtype; a uint8 view works for every dtype)."""
    return tensor.detach().cpu().contiguous().view(torch.uint8).numpy().tobytes()


def _raw_bytes_to_tensor(data: bytes, dtype: torch.dtype, shape) -> torch.Tensor:
    elem = _element_bytes(dtype)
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
`;

/**
 * Build the isolated candidate worker process. The verifier parent owns the reference,
 * input generation and all comparisons; this worker only loads the runner-built `.so`,
 * invokes the explicit ABI adapter, and hands back raw output bytes plus metadata.
 * The parent validates arity/shape/dtype/numel/offset before trusting the data.
 */
export function buildVerifyWorkerScript(contract: FrozenSpecContract): string {
  const operatorName = JSON.stringify(contract.operatorName);
  const family = JSON.stringify(contract.operatorCategory ?? '');
  return `#!/usr/bin/env python3
"""Isolated candidate worker for ${contract.operatorName} (runner-generated)."""

import argparse
import ctypes
import hashlib
import json
import sys
from pathlib import Path

import torch
try:
    import torch_npu  # noqa: F401
except ImportError:
    torch_npu = None

OPERATOR_NAME = ${operatorName}
OPERATOR_FAMILY = ${family}
MAX_RANK = 8
MAX_BUFFER_BYTES = 2 ** 63 - 1
SUPPORTED_ABI = (1, 2)


${DTYPE_HELPERS}

class MultiOpsTensorDesc(ctypes.Structure):
    _fields_ = [
        ("data", ctypes.c_void_p),
        ("ndim", ctypes.c_int64),
        ("shape", ctypes.c_int64 * 8),
        ("dtype", ctypes.c_int32),
        ("numel", ctypes.c_int64),
    ]


def _to_desc(t: torch.Tensor) -> "MultiOpsTensorDesc":
    desc = MultiOpsTensorDesc()
    desc.data = ctypes.c_void_p(int(t.data_ptr()))
    ndim = int(t.ndim)
    if ndim < 0 or ndim > MAX_RANK:
        raise ValueError(f"rank {ndim} outside 1..{MAX_RANK}")
    desc.ndim = ndim
    for i in range(8):
        desc.shape[i] = int(t.shape[i]) if i < ndim else 0
    desc.dtype = _abi_dtype_code(t.dtype)
    desc.numel = int(t.numel())
    return desc


def _validate_case(case: dict, abi_version: int):
    inputs = case.get("inputs") or []
    outputs = case.get("outputs") or []
    if not inputs or not outputs:
        raise ValueError("case manifest has empty inputs or outputs")
    for tensor in list(inputs) + list(outputs):
        if str(tensor.get("format", "ND")).upper() != "ND":
            raise ValueError(f"tensor '{tensor.get('name')}' layout {tensor.get('format')} is not ND")
        shape = [int(d) for d in tensor.get("shape") or []]
        if not shape or len(shape) > MAX_RANK:
            raise ValueError(f"tensor '{tensor.get('name')}' rank {len(shape)} is outside 1..{MAX_RANK}")
        numel = 1
        for dim in shape:
            if dim <= 0:
                raise ValueError(f"tensor '{tensor.get('name')}' has non-positive dimension")
            numel *= dim
        dtype = _dtype_from_name(tensor.get("dtype"))
        _abi_dtype_code(dtype)  # rejects FP64/unknown before any allocation
        elem_bytes = _element_bytes(dtype)
        if numel <= 0 or elem_bytes <= 0:
            raise ValueError(f"tensor '{tensor.get('name')}' has an invalid element count")
        if numel > MAX_BUFFER_BYTES // elem_bytes:
            raise ValueError(
                f"tensor '{tensor.get('name')}' byte size overflows the device buffer bound"
            )
    if abi_version == 1:
        if len(inputs) > 2 or len(outputs) != 1:
            raise ValueError("legacy ABI v1 only supports one optional weight and one output")
        if "norm" not in str(OPERATOR_NAME).lower():
            raise ValueError("legacy ABI v1 adapter is only valid for known RmsNorm projects")
        base_dtype = _dtype_from_name(inputs[0].get("dtype"))
        for tensor in inputs[1:] + outputs:
            if _dtype_from_name(tensor.get("dtype")) != base_dtype:
                raise ValueError("legacy ABI v1 requires every input/output to share one dtype")
        if _abi_dtype_code(base_dtype) > 2:
            raise ValueError("legacy ABI v1 supports only fp16/bf16/fp32")


def _read_inputs(meta: dict, bin_path: Path, device: str):
    data = bin_path.read_bytes()
    tensors = []
    for spec in meta["tensors"]:
        dtype = _dtype_from_name(spec["dtype"])
        numel = int(spec["numel"])
        offset = int(spec["offset"])
        byte_count = numel * _element_bytes(dtype)
        if offset < 0 or offset + byte_count > len(data):
            raise ValueError(f"input offset out of range for '{spec['name']}'")
        chunk = data[offset : offset + byte_count]
        cpu = _raw_bytes_to_tensor(bytes(chunk), dtype, spec["shape"]).clone()
        tensors.append(cpu.to(device).contiguous())
    return tensors


def _load_adapter(lib, abi_version: int):
    if abi_version == 2:
        if not hasattr(lib, "launch_op"):
            raise ValueError("declared ABI v2 but launch_op is missing")
        lib.launch_op.argtypes = [
            ctypes.c_int32,
            ctypes.POINTER(MultiOpsTensorDesc),
            ctypes.c_int32,
            ctypes.POINTER(MultiOpsTensorDesc),
            ctypes.c_char_p,
            ctypes.c_void_p,
        ]
        lib.launch_op.restype = ctypes.c_int

        def run(tensors, output_specs, attrs):
            contig = [t.contiguous() for t in tensors]
            device = contig[0].device
            outs = [
                torch.empty(tuple(shape), dtype=_dtype_from_name(dtype), device=device).contiguous()
                for (shape, dtype) in output_specs
            ]
            in_arr = (MultiOpsTensorDesc * len(contig))(*[_to_desc(t) for t in contig])
            out_arr = (MultiOpsTensorDesc * len(outs))(*[_to_desc(t) for t in outs])
            stream = (
                torch.npu.current_stream().npu_stream
                if (hasattr(torch, "npu") and torch.npu.is_available())
                else 0
            )
            rc = lib.launch_op(
                len(contig), in_arr, len(outs), out_arr,
                json.dumps(attrs or {}).encode("utf-8"), stream,
            )
            if rc != 0:
                raise RuntimeError(f"launch_op (ABI v2) rejected the tensor contract with status {rc}")
            return outs

        return run

    if not hasattr(lib, "launch_op"):
        raise ValueError("legacy ABI v1 launch_op is missing")
    lib.launch_op.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_int64,
        ctypes.c_int64,
        ctypes.c_float,
        ctypes.c_void_p,
    ]
    lib.launch_op.restype = ctypes.c_int

    def run_legacy(tensors, output_specs, attrs):
        x = tensors[0].contiguous()
        weight = tensors[1].contiguous() if len(tensors) > 1 else x
        shape, dtype = output_specs[0]
        y = torch.empty(tuple(shape), dtype=_dtype_from_name(dtype), device=x.device).contiguous()
        cols = int(x.shape[-1])
        rows = int(x.numel() // cols) if cols > 0 else 1
        stream = (
            torch.npu.current_stream().npu_stream
            if (hasattr(torch, "npu") and torch.npu.is_available())
            else 0
        )
        rc = lib.launch_op(
            ctypes.c_void_p(int(x.data_ptr())),
            ctypes.c_void_p(int(weight.data_ptr())),
            ctypes.c_void_p(int(y.data_ptr())),
            ctypes.c_int64(rows),
            ctypes.c_int64(cols),
            ctypes.c_float(float((attrs or {}).get("eps", 1e-6))),
            ctypes.c_void_p(stream),
        )
        if rc != 0:
            raise RuntimeError(f"launch_op (legacy ABI v1) rejected the tensor contract with status {rc}")
        return [y]

    return run_legacy


def _emit(path: Path, payload: dict):
    path.write_text(json.dumps(payload), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--so", required=True)
    parser.add_argument("--expect-so-sha256", default="")
    parser.add_argument("--abi-version", type=int, required=True)
    parser.add_argument("--case-json", required=True)
    parser.add_argument("--input-meta", required=True)
    parser.add_argument("--input-bin", required=True)
    parser.add_argument("--output-meta", required=True)
    parser.add_argument("--output-bin", required=True)
    args = parser.parse_args()

    output_meta = Path(args.output_meta)
    abi_version = int(args.abi_version)
    stage = "admission"
    try:
        if abi_version not in SUPPORTED_ABI:
            raise ValueError(f"unknown ABI version {abi_version}; only explicit v1/v2 are accepted")
        case = json.loads(Path(args.case_json).read_text(encoding="utf-8"))
        _validate_case(case, abi_version)
        if hasattr(torch, "npu") and torch.npu.is_available():
            torch.npu.set_device(0)
        device = "npu:0" if (hasattr(torch, "npu") and torch.npu.is_available()) else "cpu"

        stage = "load"
        so_path = Path(args.so)
        if not so_path.is_file():
            raise ValueError(f"runner-built library is missing: {so_path}")
        so_sha256 = _sha256_file(so_path)
        if args.expect_so_sha256 and so_sha256 != args.expect_so_sha256:
            raise ValueError(
                f"runner-built library SHA-256 mismatch: opened {so_sha256}, expected {args.expect_so_sha256}"
            )
        lib = ctypes.CDLL(str(so_path))
        if abi_version == 1:
            if hasattr(lib, "multiops_abi_version"):
                declared = int(lib.multiops_abi_version())
                if declared != 1:
                    raise ValueError(f"ABI probe says {declared} but explicit adapter is v1")
        else:
            if not hasattr(lib, "multiops_abi_version"):
                raise ValueError("ABI v2 adapter requires multiops_abi_version in the runner-built library")
            declared = int(lib.multiops_abi_version())
            if declared != 2:
                raise ValueError(f"unknown ABI version {declared}; expected 2")

        stage = "execute"
        input_meta = json.loads(Path(args.input_meta).read_text(encoding="utf-8"))
        inputs = _read_inputs(input_meta, Path(args.input_bin), device)
        output_specs = [
            (tuple(int(d) for d in spec["shape"]), spec["dtype"]) for spec in case["outputs"]
        ]
        adapter = _load_adapter(lib, abi_version)
        outs = adapter(inputs, output_specs, case.get("attrs") or {})
        if hasattr(torch, "npu") and torch.npu.is_available():
            torch.npu.synchronize()

        meta_outputs = []
        payload = bytearray()
        for spec, tensor in zip(case["outputs"], outs):
            dtype = _dtype_from_name(spec["dtype"])
            if tuple(int(d) for d in tensor.shape) != tuple(int(d) for d in spec["shape"]):
                raise ValueError(f"output '{spec['name']}' shape mismatch from adapter")
            cpu = tensor.detach().cpu().contiguous()
            raw = _tensor_to_raw_bytes(cpu)
            meta_outputs.append(
                {
                    "name": spec["name"],
                    "shape": [int(d) for d in spec["shape"]],
                    "dtype": str(spec["dtype"]).upper(),
                    "numel": int(cpu.numel()),
                    "bytes": len(raw),
                    "offset": len(payload),
                }
            )
            payload.extend(raw)
        Path(args.output_bin).write_bytes(bytes(payload))
        _emit(output_meta, {
            "ok": True,
            "abiVersion": abi_version,
            "device": device,
            "soSha256": so_sha256,
            "outputs": meta_outputs,
        })
        return 0
    except Exception as exc:  # noqa: BLE001
        _emit(output_meta, {"ok": False, "abiVersion": abi_version, "stage": stage, "error": str(exc)})
        return 3


if __name__ == "__main__":
    sys.exit(main())
`;
}
