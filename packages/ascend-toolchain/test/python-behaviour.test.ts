import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ACCURACY_POLICY_BY_DTYPE, type FrozenSpecContract } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { buildA5DoubleGoldenScript, buildVerifyWorkerScript } from '../src/index.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function contract(): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'py-behaviour',
    operatorName: 'WhereSelect',
    mathSpec: 'copies the selected values',
    inputs: [
      { name: 'cond', dtype: 'BOOL', format: 'ND', targetShapes: [[4]] },
      { name: 'x', dtype: 'INT64', format: 'ND', targetShapes: [[4]] },
    ],
    outputs: [{ name: 'out', dtype: 'INT64', format: 'ND', targetShapes: [[4]] }],
    attributes: {},
    theoreticalCost: { ops: 4, minBytes: 32, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.INT64,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'g.py',
      testCasesRelPath: 't.json',
      manifestSha256: 'x',
    },
  };
}

describe('generated Python comparison behaviour (recheck #7)', () => {
  it('compares large INT64 / BOOL exactly on CPU and reports arity/shape mismatches', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-py-behaviour-'));
    tempDirs.push(dir);
    const verifyPath = path.join(dir, 'verify_double_golden.py');
    const source = buildA5DoubleGoldenScript(contract());
    await fs.writeFile(verifyPath, source, 'utf8');
    await fs.writeFile(
      path.join(dir, 'worker.py'),
      buildVerifyWorkerScript(contract()),
      'utf8',
    );

    // The float branch must move to CPU before promoting to float64.
    expect(source).toContain('golden_t.detach().cpu().to(torch.float64)');
    expect(source).not.toContain('golden_t.detach().to(torch.float64).cpu()');

    const script = path.join(dir, 'run.py');
    await fs.writeFile(
      script,
      `import importlib.util, sys
import torch
spec = importlib.util.spec_from_file_location("verifier", r"${verifyPath.replaceAll('\\', '/')}")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

big = 2**53 + 1
spec_i = {"name": "out", "shape": [2], "dtype": "INT64"}
g = torch.tensor([big, 0], dtype=torch.int64)
b = torch.tensor([big, 0], dtype=torch.int64)
ok = mod._evaluate_tensor(spec_i, g, b, torch.tensor([big, 0], dtype=torch.int64))
assert ok["passed"] is True, ok
assert ok["contractMismatch"] is False, ok
bad = mod._evaluate_tensor(spec_i, g, b, torch.tensor([big + 1, 0], dtype=torch.int64))
assert bad["passed"] is False, bad

spec_b = {"name": "out", "shape": [2], "dtype": "BOOL"}
gb = torch.tensor([True, False])
bb = torch.tensor([True, False])
ok_b = mod._evaluate_tensor(spec_b, gb, bb, torch.tensor([True, False]))
assert ok_b["passed"] is True, ok_b
bad_b = mod._evaluate_tensor(spec_b, gb, bb, torch.tensor([True, True]))
assert bad_b["passed"] is False, bad_b

shape_mismatch = mod._evaluate_tensor(spec_i, g, b, torch.tensor([big], dtype=torch.int64))
assert shape_mismatch["passed"] is False and shape_mismatch["contractMismatch"] is True, shape_mismatch

case = {"caseId": "c", "inputs": [], "outputs": [spec_i]}
try:
    mod._evaluate_case_outputs(case, [g], [b], [])
    raise AssertionError("arity mismatch was not detected")
except ValueError as exc:
    assert "arity mismatch" in str(exc).lower(), exc

# BF16 raw-bit transport round-trip (NumPy has no bfloat16 dtype).
from pathlib import Path
bf = torch.tensor([1.5, -2.25, 0.0], dtype=torch.bfloat16)
raw = mod._tensor_to_raw_bytes(bf)
back = mod._raw_bytes_to_tensor(raw, torch.bfloat16, [3])
assert torch.equal(back, bf), (back, bf)
io_dir = Path(r"${path.join(dir, 'io').replaceAll('\\', '/')}")
case_bf = {"inputs": [{"name": "x", "shape": [3], "dtype": "BF16"}], "outputs": [{"name": "y", "shape": [3], "dtype": "BF16"}], "attrs": {}}
meta_path, bin_path = mod._write_input_pack([bf], case_bf, io_dir)
packed = bin_path.read_bytes()
assert len(packed) == 6, len(packed)
unpacked = mod._raw_bytes_to_tensor(packed, torch.bfloat16, [3])
assert torch.equal(unpacked, bf), (unpacked, bf)

worker_path = Path(r"${path.join(dir, 'worker.py').replaceAll('\\', '/')}")
wspec = importlib.util.spec_from_file_location("worker", str(worker_path))
wmod = importlib.util.module_from_spec(wspec)
wspec.loader.exec_module(wmod)
wraw = wmod._tensor_to_raw_bytes(bf)
wback = wmod._raw_bytes_to_tensor(wraw, torch.bfloat16, [3])
assert torch.equal(wback, bf), (wback, bf)
print("PY_BEHAVIOUR_OK")
`,
      'utf8',
    );
    const out = execFileSync('python', [script], { stdio: 'pipe' }).toString('utf8');
    expect(out).toContain('PY_BEHAVIOUR_OK');
  }, 60_000);
});

describe('frozen manifest entry verification (recheck #2)', () => {
  it('rejects when the golden actually opened does not match manifest.sha256', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-py-manifest-'));
    tempDirs.push(dir);
    const frozen = path.join(dir, 'frozen');
    await fs.mkdir(frozen, { recursive: true });
    const files: Record<string, string> = {
      'golden_reference.py': 'def compute_golden(x):\n    return x\n',
      'spec_contract.json': '{"contract":true}\n',
      'test_cases.json': '{"cases":[]}\n',
    };
    const { createHash } = await import('node:crypto');
    const lines: string[] = [];
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(frozen, name), content, 'utf8');
      lines.push(`${createHash('sha256').update(content).digest('hex')}  ${name}`);
    }
    await fs.writeFile(path.join(frozen, 'manifest.sha256'), `${lines.join('\n')}\n`, 'utf8');
    const verifyPath = path.join(dir, 'verify.py');
    await fs.writeFile(verifyPath, buildA5DoubleGoldenScript({ ...contract(), frozenFiles: { ...contract().frozenFiles, goldenScriptRelPath: 'golden_reference.py' } }), 'utf8');

    const script = path.join(dir, 'run_manifest.py');
    await fs.writeFile(
      script,
      `import importlib.util, pathlib
spec = importlib.util.spec_from_file_location("verifier", r"${verifyPath.replaceAll(String.fromCharCode(92), '/')}")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
frozen = pathlib.Path(r"${frozen.replaceAll(String.fromCharCode(92), '/')}")
mod._verify_frozen_manifest_entries(frozen)
(frozen / "golden_reference.py").write_text("def compute_golden(x): return x + 1", encoding="utf-8")
try:
    mod._verify_frozen_manifest_entries(frozen)
    raise AssertionError("tampered golden was accepted")
except RuntimeError as exc:
    assert "golden_reference.py" in str(exc), exc
print("MANIFEST_ENTRIES_OK")
`,
      'utf8',
    );
    const out = execFileSync('python', [script], { stdio: 'pipe' }).toString('utf8');
    expect(out).toContain('MANIFEST_ENTRIES_OK');
  }, 60_000);
});

describe('golden dtype contract and high-precision guard', () => {
  function softmaxContract(): FrozenSpecContract {
    return {
      schemaVersion: '1.0',
      taskId: 'softmax-contract',
      operatorName: 'Softmax',
      operatorCategory: 'reduction',
      mathSpec: 'softmax over the last axis',
      inputs: [{ name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[4, 8]] }],
      outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[4, 8]] }],
      attributes: { axis: -1 },
      theoreticalCost: { ops: 64, minBytes: 128, dominantUnit: 'vector' },
      accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
      deliveryMode: { kind: 'budget_optimal' },
      frozenFiles: {
        goldenScriptRelPath: 'golden_reference.py',
        testCasesRelPath: 'test_cases.json',
        manifestSha256: 'x',
      },
    };
  }

  const BASELINE = `def compute_baseline(x, axis=-1):
    xf = x.float()
    shifted = xf - xf.max(dim=axis, keepdim=True).values
    exp = torch.exp(shifted)
    return (exp / exp.sum(dim=axis, keepdim=True)).to(x.dtype)
`;
  const STRICT_GOLDEN = `def compute_golden(x, axis=-1):
    if x.dtype != torch.float16:
        raise TypeError(f"expected FP16 contract input, got {x.dtype}")
    xf = x.to(torch.float64)
    shifted = xf - xf.max(dim=axis, keepdim=True).values
    exp = torch.exp(shifted)
    return exp / exp.sum(dim=axis, keepdim=True)
`;
  const THROWING_GOLDEN = `def compute_golden(x, axis=-1):
    raise RuntimeError("deliberate golden explosion")
`;
  const LOW_PRECISION_GOLDEN = `def compute_golden(x, axis=-1):
    return x.to(torch.float16)
`;

  async function runGeneratedVerifier(goldenBody: string): Promise<{
    status: number | null;
    report?: { toolFailure?: boolean; passed?: boolean; error?: string };
  }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-py-golden-dtype-'));
    tempDirs.push(dir);
    const contract = softmaxContract();
    await fs.writeFile(path.join(dir, 'golden_reference.py'), `import torch
${goldenBody}
${BASELINE}`, 'utf8');
    const verifyPath = path.join(dir, 'verify_double_golden.py');
    await fs.writeFile(verifyPath, buildA5DoubleGoldenScript(contract), 'utf8');
    const goldenPath = path.join(dir, 'golden_reference.py');
    const runPath = path.join(dir, 'run_verifier.py');
    await fs.writeFile(
      runPath,
      `import importlib.util, json, sys, torch

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

verifier = load("verifier", r"${verifyPath.replaceAll(String.fromCharCode(92), '/')}")
golden = load("golden", r"${goldenPath.replaceAll(String.fromCharCode(92), '/')}")
captured = []
original_emit = verifier._emit
def emit(report):
    captured.append(report)
    original_emit(report)
verifier._emit = emit
verifier._verify_frozen_manifest_entries = lambda *args, **kwargs: None
verifier._load_golden_module = lambda path: golden

def fake_candidate(*tensors, output_specs=None, attrs=None):
    outputs = golden.compute_golden(*tensors)
    if not isinstance(outputs, (tuple, list)):
        outputs = [outputs]
    actual = [tensor.to(dtype) for tensor, (_shape, dtype) in zip(outputs, output_specs or [])]
    return actual[0] if len(actual) == 1 else tuple(actual)

verifier._load_candidate_runner = lambda *args, **kwargs: (fake_candidate, 2)
sys.argv = ["verify", "--work-dir", r"${dir.replaceAll(String.fromCharCode(92), '/')}", "--frozen-dir", r"${dir.replaceAll(String.fromCharCode(92), '/')}", "--abi-version", "2"]
try:
    verifier.main()
except SystemExit:
    pass
print("CAPTURED=" + json.dumps(captured[-1] if captured else None))
`,
      'utf8',
    );
    const result = spawnSync('python', [runPath], { encoding: 'utf8', timeout: 60_000 });
    const match = /CAPTURED=(.*)$/m.exec(result.stdout);
    return {
      status: result.status,
      ...(match?.[1] ? { report: JSON.parse(match[1]) as { toolFailure?: boolean; passed?: boolean; error?: string } } : {}),
    };
  }

  it('passes original-dtype CPU inputs to a strict golden that upcasts internally', async () => {
    const result = await runGeneratedVerifier(STRICT_GOLDEN);
    expect(result.report?.toolFailure).toBe(false);
    expect(result.report?.passed).toBe(true);
  }, 60_000);

  it('reports toolFailure when compute_golden throws', async () => {
    const result = await runGeneratedVerifier(THROWING_GOLDEN);
    expect(result.report?.toolFailure).toBe(true);
    expect(result.report?.error).toContain('deliberate golden explosion');
  }, 60_000);

  it('rejects a low-precision floating golden output instead of silently passing', async () => {
    const result = await runGeneratedVerifier(LOW_PRECISION_GOLDEN);
    expect(result.report?.toolFailure).toBe(true);
    expect(result.report?.error).toContain('low-precision');
  }, 60_000);
});
