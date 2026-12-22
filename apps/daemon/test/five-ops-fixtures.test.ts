import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FrozenSpecContract } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOperatorDraftFixture } from './helpers/operator-draft-fixtures.js';
import { buildCaseManifest } from '@multiops/ascend-toolchain';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
  }
});

function contractFor(draft: ReturnType<typeof buildOperatorDraftFixture>): FrozenSpecContract {
  return {
    ...draft.specContract,
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'fixture-manifest',
    },
  };
}

function runPython(script: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('python', [script, ...args], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

const OPERATORS = ['RmsNorm', 'MatMul', 'LayerNorm', 'Softmax', 'FlashAttention'] as const;

describe('five-operator fixtures', () => {
  it.each(OPERATORS)('%s freezes valid cases and CPU torch golden/baseline agree', async (operator) => {
    const draft = buildOperatorDraftFixture(`task-${operator}`, operator);
    const contract = contractFor(draft);
    const manifest = buildCaseManifest(draft.testCases, contract);
    expect(manifest.cases.length).toBeGreaterThanOrEqual(3);
    expect(new Set(manifest.cases.map((c) => c.category))).toEqual(
      new Set(['normal', 'boundary', 'tail']),
    );
    expect(draft.goldenScriptContent).toContain('def compute_golden');
    expect(draft.goldenScriptContent).toContain('def compute_baseline');

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `multiops-fixture-${operator}-`));
    dirs.push(dir);
    const goldenPath = path.join(dir, 'golden_reference.py');
    await fs.writeFile(goldenPath, draft.goldenScriptContent, 'utf8');

    const inputs =
      operator === 'MatMul'
        ? 'a = torch.randn(8, 6, dtype=torch.float16); b = torch.randn(6, 5, dtype=torch.float16); kwargs = {}; args = (a, b)'
        : operator === 'LayerNorm'
          ? 'x = torch.randn(4, 12, dtype=torch.float16); gamma = torch.randn(12, dtype=torch.float32); beta = torch.randn(12, dtype=torch.float32); kwargs = {"eps": 1e-6}; args = (x, gamma, beta)'
          : operator === 'Softmax'
            ? 'x = torch.randn(4, 12, dtype=torch.float16); kwargs = {"axis": -1}; args = (x,)'
            : operator === 'FlashAttention'
              ? 'q = torch.randn(1, 2, 4, 8, dtype=torch.bfloat16); k = torch.randn(1, 2, 5, 8, dtype=torch.bfloat16); v = torch.randn(1, 2, 5, 8, dtype=torch.bfloat16); kwargs = {"scale": 0.353553, "causal": False}; args = (q, k, v)'
              : 'x = torch.randn(4, 12, dtype=torch.float16); weight = torch.randn(12, dtype=torch.float32); kwargs = {"eps": 1e-6}; args = (x, weight)';
    const runner = path.join(dir, 'check.py');
    await fs.writeFile(
      runner,
      `import importlib.util, torch, sys
spec = importlib.util.spec_from_file_location("golden", ${JSON.stringify(goldenPath)})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
${inputs}
golden = mod.compute_golden(*args, **kwargs)
baseline = mod.compute_baseline(*args, **kwargs)
assert tuple(golden.shape) == tuple(baseline.shape), (golden.shape, baseline.shape)
assert torch.isfinite(golden).all() and torch.isfinite(baseline).all()
diff = (golden.to(torch.float64) - baseline.to(torch.float64)).abs()
tolerance = 2e-2
assert float(diff.max()) <= tolerance, float(diff.max())
print("OK", tuple(golden.shape), float(diff.max()))
`,
      'utf8',
    );
    const res = await runPython(runner, []);
    expect(res.code, `${operator}: ${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('OK');
  }, 60_000);

  it('threads user-provided MatMul and mixed-precision RmsNorm inputs into frozen cases', () => {
    const matmul = buildOperatorDraftFixture('task-user-matmul', 'MatMul', undefined, undefined, [
      { name: 'a', dtype: 'FP32', targetShapes: [[2, 3]] },
      { name: 'b', dtype: 'FP32', targetShapes: [[3, 4]] },
    ]);
    expect(matmul.specContract.outputs[0]).toMatchObject({
      name: 'c',
      dtype: 'FP32',
      targetShapes: [[2, 4]],
    });
    const manifest = buildCaseManifest(matmul.testCases, contractFor(matmul));
    const primary = manifest.cases.find((c) => c.caseId === manifest.primaryCaseId)!;
    expect(primary.inputs.map((i) => [i.name, i.shape])).toEqual([
      ['a', [2, 3]],
      ['b', [3, 4]],
    ]);

    const rms = buildOperatorDraftFixture('task-user-rms', 'RmsNorm', undefined, undefined, [
      { name: 'x', dtype: 'FP16', targetShapes: [[4, 8]] },
      { name: 'weight', dtype: 'FP32', targetShapes: [[8]] },
    ]);
    expect(rms.specContract.inputs.map((i) => [i.name, i.dtype])).toEqual([
      ['x', 'FP16'],
      ['weight', 'FP32'],
    ]);
    const rmsManifest = buildCaseManifest(rms.testCases, contractFor(rms));
    expect(rmsManifest.cases[0]?.inputs.map((i) => i.dtype)).toEqual(['FP16', 'FP32']);
  });

  it('derives batch MatMul outputs for every user shape and keeps FP32 baseline dtype', async () => {
    const matmul = buildOperatorDraftFixture('task-user-batch-matmul', 'MatMul', undefined, undefined, [
      { name: 'a', dtype: 'FP32', targetShapes: [[2, 3, 4], [1, 5, 4]] },
      { name: 'b', dtype: 'FP32', targetShapes: [[2, 4, 5], [1, 4, 7]] },
    ]);
    expect(matmul.specContract.outputs[0]).toMatchObject({
      name: 'c',
      dtype: 'FP32',
      targetShapes: [[2, 3, 5], [1, 5, 7]],
    });
    expect(matmul.testCases.cases).toHaveLength(2);
    expect(matmul.testCases.cases[0]?.inputShapes).toEqual({
      a: [2, 3, 4],
      b: [2, 4, 5],
    });
    expect(matmul.testCases.cases[1]?.inputShapes).toEqual({
      a: [1, 5, 4],
      b: [1, 4, 7],
    });
    const manifest = buildCaseManifest(matmul.testCases, contractFor(matmul));
    expect(manifest.cases.map((c) => c.inputs.map((i) => i.shape))).toEqual([
      [
        [2, 3, 4],
        [2, 4, 5],
      ],
      [
        [1, 5, 4],
        [1, 4, 7],
      ],
    ]);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-fixture-batch-matmul-'));
    dirs.push(dir);
    const goldenPath = path.join(dir, 'golden_reference.py');
    await fs.writeFile(goldenPath, matmul.goldenScriptContent, 'utf8');
    const runner = path.join(dir, 'check.py');
    await fs.writeFile(
      runner,
      `import importlib.util, torch
spec = importlib.util.spec_from_file_location("golden", ${JSON.stringify(goldenPath)})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
for a_shape, b_shape in [((2,3,4),(2,4,5)), ((1,5,4),(1,4,7))]:
    a = torch.randn(*a_shape, dtype=torch.float32)
    b = torch.randn(*b_shape, dtype=torch.float32)
    golden = mod.compute_golden(a, b)
    baseline = mod.compute_baseline(a, b)
    assert baseline.dtype == torch.float32, baseline.dtype
    assert tuple(golden.shape) == tuple(baseline.shape), (golden.shape, baseline.shape)
    assert torch.isfinite(baseline).all()
print("OK")
`,
      'utf8',
    );
    const res = await runPython(runner, []);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain('OK');
  }, 60_000);

  it('selects the semantic primary tensor when affine inputs are ordered first', () => {
    const rms = buildOperatorDraftFixture('task-user-rms-order', 'RmsNorm', undefined, undefined, [
      { name: 'weight', dtype: 'FP32', targetShapes: [[8]] },
      { name: 'x', dtype: 'FP16', targetShapes: [[4, 8]] },
    ]);
    expect(rms.specContract.outputs[0]).toMatchObject({
      name: 'y',
      dtype: 'FP16',
      targetShapes: [[4, 8]],
    });
    const manifest = buildCaseManifest(rms.testCases, contractFor(rms));
    const primary = manifest.cases.find((c) => c.caseId === manifest.primaryCaseId)!;
    expect(primary.inputs.map((i) => [i.name, i.shape])).toEqual([
      ['x', [4, 8]],
      ['weight', [8]],
    ]);
  });

});
