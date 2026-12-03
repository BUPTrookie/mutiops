import { execFileSync } from 'node:child_process';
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
