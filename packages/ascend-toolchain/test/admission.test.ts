import { describe, expect, it } from 'vitest';
import {
  admitFlashAttention,
  admitLayerNorm,
  admitMatMul,
  admitSoftmax,
  genericOutOfBounds,
  layerNormUbBytes,
  planGenericOutputTiles,
  simulateGenericOutputWrites,
  MULTIOPS_UB_BYTE_CAPACITY,
} from '../src/index.js';

function t(name: string, dtype: string, shape: number[]) {
  return { name, dtype, format: 'ND' as const, shape };
}

describe('ABI admission executable rules (recheck #3/#4/#5)', () => {
  it('admits FP16 x with FP32 gamma/beta and rejects oversize UB working sets', () => {
    expect(admitLayerNorm({ x: t('x', 'FP16', [32, 4096]), gamma: t('gamma', 'FP32', [4096]), beta: t('beta', 'FP32', [4096]), y: t('y', 'FP16', [32, 4096]) }).ok).toBe(true);

    // Same-dtype FP16 at cols=6500 is rejected by the six-temporary UB budget; the old
    // five-buffer estimate under-counted it.
    const sameDtypeWide = admitLayerNorm({
      x: t('x', 'FP16', [1, 6500]),
      gamma: t('gamma', 'FP16', [6500]),
      beta: t('beta', 'FP16', [6500]),
      y: t('y', 'FP16', [1, 6500]),
    });
    expect(sameDtypeWide.ok).toBe(false);
    expect(layerNormUbBytes(6500, 2, 2)).toBeGreaterThan(MULTIOPS_UB_BYTE_CAPACITY);
    expect(layerNormUbBytes(6000, 2, 2)).toBeLessThanOrEqual(MULTIOPS_UB_BYTE_CAPACITY);
    expect(
      admitLayerNorm({
        x: t('x', 'FP16', [1, 6000]),
        gamma: t('gamma', 'FP16', [6000]),
        beta: t('beta', 'FP16', [6000]),
        y: t('y', 'FP16', [1, 6000]),
      }).ok,
    ).toBe(true);

    // Mixed precision at the same width needs wider queues+buffers and must be rejected by
    // the capacity check before allocation, not starved by a wrong affineDtype.
    const mixedWide = admitLayerNorm({
      x: t('x', 'FP16', [1, 6500]),
      gamma: t('gamma', 'FP32', [6500]),
      beta: t('beta', 'FP32', [6500]),
      y: t('y', 'FP16', [1, 6500]),
    });
    expect(mixedWide.ok).toBe(false);
    if (!mixedWide.ok) expect(mixedWide.reason).toContain('UB working set');

    // A non-tail width still reaches the mixed kernel.
    expect(
      admitLayerNorm({
        x: t('x', 'FP16', [1, 4096]),
        gamma: t('gamma', 'FP32', [4096]),
        beta: t('beta', 'FP32', [4096]),
        y: t('y', 'FP16', [1, 4096]),
      }).ok,
    ).toBe(true);
  });

  it('validates every batch axis for MatMul and FlashAttention and rejects non-last Softmax axes', () => {
    expect(
      admitMatMul({
        a: t('a', 'FP16', [2, 3, 64, 128]),
        b: t('b', 'FP16', [2, 4, 128, 256]),
        c: t('c', 'FP16', [2, 3, 64, 256]),
      }).ok,
    ).toBe(false);

    expect(
      admitMatMul({
        a: t('a', 'FP16', [2, 3, 64, 128]),
        b: t('b', 'FP16', [2, 3, 128, 256]),
        c: t('c', 'FP16', [2, 3, 64, 256]),
      }).ok,
    ).toBe(true);

    expect(
      admitFlashAttention({
        q: t('q', 'FP16', [2, 4, 64, 64]),
        k: t('k', 'FP16', [2, 5, 64, 64]),
        v: t('v', 'FP16', [2, 5, 64, 64]),
        o: t('o', 'FP16', [2, 4, 64, 64]),
      }).ok,
    ).toBe(false);

    expect(admitSoftmax({ x: t('x', 'FP32', [16, 512]), y: t('y', 'FP32', [16, 512]), axis: 0 }).ok).toBe(false);
    expect(admitSoftmax({ x: t('x', 'FP32', [16, 512]), y: t('y', 'FP32', [16, 512]), axis: -1 }).ok).toBe(true);
  });

  it('plans per-output multi-core ranges so a short secondary output never overflows', () => {
    expect(genericOutOfBounds([16, 3], 8)).toBe(false);
    const writes = simulateGenericOutputWrites([16, 3], 8);
    expect(writes[1]).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 3 },
    ]);
    // Every output is covered exactly once, and nothing is written outside its capacity.
    for (const [index, ranges] of writes.entries()) {
      const capacity = [16, 3][index]!;
      const covered = new Set<number>();
      for (const range of ranges) {
        for (let i = range.start; i < range.end; i += 1) {
          expect(i).toBeGreaterThanOrEqual(0);
          expect(i).toBeLessThan(capacity);
          expect(covered.has(i)).toBe(false);
          covered.add(i);
        }
      }
      expect(covered.size).toBe(capacity);
    }
    expect(planGenericOutputTiles(3, 8).map((tile) => tile.length)).toEqual([1, 1, 1, 0, 0, 0, 0, 0]);
  });
});

describe('LayerNorm budget parity & generic semantics whitelist (recheck #7)', () => {
  it('matches the byte-aligned C++ budget exactly at cols=5456', () => {
    // 5456 * 2 x/y + 5456 * 4 gamma/beta + 6 * 5456 * 4 temporaries, each 32B aligned.
    expect(layerNormUbBytes(5456, 2, 4)).toBe(196448);
    expect(
      admitLayerNorm({
        x: t('x', 'FP16', [1, 5456]),
        gamma: t('gamma', 'FP32', [5456]),
        beta: t('beta', 'FP32', [5456]),
        y: t('y', 'FP16', [1, 5456]),
      }).ok,
    ).toBe(true);
    expect(
      admitLayerNorm({
        x: t('x', 'FP16', [1, 5457]),
        gamma: t('gamma', 'FP32', [5457]),
        beta: t('beta', 'FP32', [5457]),
        y: t('y', 'FP16', [1, 5457]),
      }).ok,
    ).toBe(false);
  });

  it('rejects VectorMul / split / broadcast / cast generic skeletons', async () => {
    const { genericSemanticsOf } = await import('../src/index.js');
    const base = {
      schemaVersion: '1.0' as const,
      taskId: 't',
      operatorName: 'VectorMul',
      mathSpec: 'z = x * y',
      inputs: [
        { name: 'x', dtype: 'FP16' as const, format: 'ND' as const, targetShapes: [[4]] },
        { name: 'y', dtype: 'FP16' as const, format: 'ND' as const, targetShapes: [[4]] },
      ],
      outputs: [{ name: 'z', dtype: 'FP16' as const, format: 'ND' as const, targetShapes: [[4]] }],
      attributes: {},
      theoreticalCost: { ops: 4, minBytes: 16, dominantUnit: 'vector' as const },
      accuracyPolicy: {
        tau: 0.001,
        delta: 0.001,
        eta: 0.001,
        k: 2,
        kRmse: 2,
        epsRmse: 0.001,
        epsEb: 0.001,
        requireSanitizerZeroError: true as const,
      },
      deliveryMode: { kind: 'budget_optimal' as const },
      frozenFiles: { goldenScriptRelPath: 'g.py', testCasesRelPath: 't.json', manifestSha256: 'a' },
    };
    expect(genericSemanticsOf(base)).toBeUndefined();
    for (const name of ['SplitOp', 'BroadcastOp', 'CastOp']) {
      expect(
        genericSemanticsOf({
          ...base,
          operatorName: name,
          inputs: [base.inputs[0]!],
          outputs: [base.outputs[0]!],
          mathSpec: 'y = x',
        }),
      ).toBeUndefined();
    }
    expect(
      genericSemanticsOf({ ...base, operatorName: 'VectorAdd', mathSpec: 'z = x + y' }),
    ).toBe('add');
    expect(genericSemanticsOf({ ...base, operatorName: 'CopyOp', inputs: [base.inputs[0]!], outputs: [base.outputs[0]!], mathSpec: 'y = x' })).toBe('copy');
  });
});
