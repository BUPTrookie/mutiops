import { describe, expect, it } from 'vitest';
import {
  parseInitialInputsText,
  parseInitialInputsTextResult,
} from '../src/renderer/lib/task-inputs.js';

describe('task input validation', () => {
  it('accepts legal mixed precision and multiple shapes per tensor', () => {
    const result = parseInitialInputsTextResult(
      'x: [128, 4096], [33, 4099] float16, weight: [4096], [4099] float32',
      'FP16',
    );
    expect(result.errors).toEqual([]);
    expect(result.specs).toHaveLength(2);
    expect(result.specs?.[0]).toMatchObject({ name: 'x', dtype: 'FP16', targetShapes: [[128, 4096], [33, 4099]] });
    expect(result.specs?.[1]).toMatchObject({ name: 'weight', dtype: 'FP32' });
  });

  it.each([
    ['x: [128, 0, 32]', '空维度或 0 维度'],
    ['x: [-1, 32]', '负维度'],
    ['x: [1e2, 32]', '指数维度'],
    ['x: [1, 32] FP17', '未知 dtype'],
    ['x: [1, 2, 3, 4, 5, 6, 7, 8, 9]', 'rank 超限'],
    ['x: [16] float16, x: [32] float16', '重复名'],
  ])('rejects invalid tensor text: %s', (raw) => {
    const result = parseInitialInputsTextResult(raw, 'FP16');
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.specs ?? []).toHaveLength(0);
    expect(parseInitialInputsText(raw, 'FP16')).toBeUndefined();
  });

  it('treats empty input as no explicit tensors without errors', () => {
    const result = parseInitialInputsTextResult('   ', 'FP16');
    expect(result.errors).toEqual([]);
    expect(result.specs).toBeUndefined();
  });
});
