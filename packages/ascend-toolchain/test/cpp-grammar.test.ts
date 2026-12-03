import { DEFAULT_ACCURACY_POLICY_BY_DTYPE, type FrozenSpecContract } from '@multiops/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildA5BenchMain,
  buildA5KernelSource,
  buildA5LegacyBenchMain,
  buildCaseManifest,
  buildRunnerDriverCMakeLists,
} from '../src/index.js';

function contractFor(name: string, inputs: Array<[string, string, number[]]>, outputs: Array<[string, string, number[]]>, attributes: Record<string, unknown> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'grammar',
    operatorName: name,
    mathSpec: 'y = x',
    inputs: inputs.map(([n, d, s]) => ({ name: n, dtype: d as never, format: 'ND' as const, targetShapes: [s] })),
    outputs: outputs.map(([n, d, s]) => ({ name: n, dtype: d as never, format: 'ND' as const, targetShapes: [s] })),
    attributes,
    theoreticalCost: { ops: 8, minBytes: 64, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: { goldenScriptRelPath: 'g.py', testCasesRelPath: 't.json', manifestSha256: 'x' },
  };
}

const UNTYPED_CONST = /^\s*const\s+[A-Za-z_]\w*\s*=/m;

function assertGrammar(label: string, source: string): void {
  expect(source, `${label} contains an untyped C++ const declaration`).not.toMatch(UNTYPED_CONST);
  expect(source, `${label} leaks a JS template placeholder`).not.toContain('${');
  expect(source, `${label} contains undefined/NaN`).not.toMatch(/\b(undefined|NaN)\b/);
}

describe('generated C++ host/kernel grammar (recheck #2)', () => {
  it('emits typed declarations in every specialised kernel and host harness', () => {
    const sources: Array<[string, string]> = [
      ['rmsnorm', buildA5KernelSource(contractFor('RmsNorm', [['x', 'FP16', [16, 1024]], ['weight', 'FP32', [1024]]], [['y', 'FP16', [16, 1024]]], { eps: 1e-6 }))],
      ['matmul', buildA5KernelSource(contractFor('MatMul', [['a', 'FP16', [64, 128]], ['b', 'FP16', [128, 256]]], [['c', 'FP16', [64, 256]]]))],
      ['layernorm', buildA5KernelSource(contractFor('LayerNorm', [['x', 'FP16', [32, 768]], ['gamma', 'FP32', [768]], ['beta', 'FP32', [768]]], [['y', 'FP16', [32, 768]]]))],
      ['softmax', buildA5KernelSource(contractFor('Softmax', [['x', 'FP32', [16, 512]]], [['y', 'FP32', [16, 512]]]))],
      ['flash', buildA5KernelSource(contractFor('FlashAttention', [['q', 'BF16', [2, 4, 64, 64]], ['k', 'BF16', [2, 4, 64, 64]], ['v', 'BF16', [2, 4, 64, 64]]], [['o', 'BF16', [2, 4, 64, 64]]], { causal: false }))],
      ['generic-copy', buildA5KernelSource(contractFor('CopyOp', [['x', 'FP16', [16, 64]]], [['out0', 'FP16', [16, 64]], ['out1', 'FP16', [16, 32]]]))],
      ['generic-add', buildA5KernelSource(contractFor('VectorAdd', [['x', 'FP16', [16, 64]], ['y', 'FP16', [16, 64]]], [['z', 'FP16', [16, 64]]]))],
    ];
    for (const [label, source] of sources) {
      assertGrammar(label, source);
    }
  });

  it('emits typed declarations in v2 and legacy v1 host harnesses', () => {
    const rms = contractFor('RmsNorm', [['x', 'FP16', [16, 1024]], ['weight', 'FP16', [1024]]], [['y', 'FP16', [16, 1024]]], { eps: 1e-6 });
    const manifest = buildCaseManifest({ cases: [{ caseId: 'c0', inputShapes: { x: [16, 1024], weight: [1024] } }] }, rms);
    assertGrammar('bench-main-v2', buildA5BenchMain(rms, manifest));
    assertGrammar('bench-main-v1', buildA5LegacyBenchMain(rms, manifest));
    // Runner CMake must use only shell/CMake variables, never escaped JS placeholders.
    const cmake = buildRunnerDriverCMakeLists('dav-3510');
    expect(cmake).toContain('${CMAKE_CURRENT_SOURCE_DIR}/op_kernel');
    expect(cmake).toContain('${ASCEND_HOME_PATH}');
  });
});

describe('numeric attribute rendering (host grammar scan, not compiler acceptance)', () => {
  it('renders integer eps values as valid C++ float literals', () => {
    const rms = contractFor(
      'RmsNorm',
      [['x', 'FP16', [16, 1024]], ['weight', 'FP32', [1024]]],
      [['y', 'FP16', [16, 1024]]],
      { eps: 1 },
    );
    const source = buildA5KernelSource(rms);
    expect(source).not.toMatch(/(?<![\d.])\d+f\b/);
    expect(source).toContain('static_cast<float>(1.0)');

    const zero = buildA5KernelSource(
      contractFor('LayerNorm', [['x', 'FP16', [8, 64]], ['gamma', 'FP32', [64]], ['beta', 'FP32', [64]]], [['y', 'FP16', [8, 64]]], { eps: 0 }),
    );
    expect(zero).not.toMatch(/(?<![\d.])\d+f\b/);
    expect(zero).toContain('static_cast<float>(0.0)');

    const legacyContract = contractFor(
      'RmsNorm',
      [['x', 'FP16', [16, 1024]], ['weight', 'FP16', [1024]]],
      [['y', 'FP16', [16, 1024]]],
      { eps: 1 },
    );
    const manifest = buildCaseManifest(
      { cases: [{ caseId: 'c0', inputShapes: { x: [16, 1024], weight: [1024] } }] },
      legacyContract,
    );
    expect(buildA5LegacyBenchMain(legacyContract, manifest)).not.toMatch(/(?<![\d.])\d+f\b/);
  });
});
