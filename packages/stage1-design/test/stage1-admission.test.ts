import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ACCURACY_POLICY_BY_DTYPE } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DesignStageRunner,
  Stage1ValidationError,
  validateDesignDraft,
  type Stage1DesignDraft,
} from '../src/index.js';

const GOLDEN = `import torch

def compute_golden(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    x64 = x.to(torch.float64)
    rms = torch.sqrt(torch.mean(x64 * x64, dim=-1, keepdim=True) + eps)
    return (x64 / rms) * weight.to(torch.float64)

def compute_baseline(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    rms = torch.sqrt(torch.mean(x.float() * x.float(), dim=-1, keepdim=True) + eps)
    return (x.float() / rms).to(x.dtype) * weight
`;

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function makeDraft(overrides: {
  inputFormat?: 'ND' | 'FRACTAL_NZ';
  outputs?: Array<{ name: string; shape: number[]; layout?: string }>;
  inputs?: Array<{ name: string; shape: number[]; layout?: string }>;
} = {}): Stage1DesignDraft {
  const draft = {
    specContract: {
      schemaVersion: '1.0',
      taskId: 'task-admission',
      operatorName: 'RmsNorm',
      mathSpec: 'y = x * weight',
      inputs: [
        { name: 'x', dtype: 'FP16', format: overrides.inputFormat ?? 'ND', targetShapes: [[16, 1024]] },
        { name: 'weight', dtype: 'FP32', format: 'ND', targetShapes: [[1024]] },
      ],
      outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
      attributes: {},
      theoreticalCost: { ops: 1, minBytes: 1, dominantUnit: 'vector' },
      accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
      deliveryMode: { kind: 'budget_optimal' },
    },
    goldenScriptContent: GOLDEN,
    testCases: {
      randomSeed: 1,
      cases: [
        {
          caseId: 'normal',
          category: 'normal',
          inputShapes: { x: [16, 1024], weight: [1024] },
          ...(overrides.inputs !== undefined ? { inputs: overrides.inputs } : {}),
          ...(overrides.outputs !== undefined ? { outputs: overrides.outputs } : {}),
        },
        {
          caseId: 'tail',
          category: 'tail',
          inputShapes: { x: [7, 4099], weight: [4099] },
        },
      ],
    },
    rationale: 'test',
  };
  expect(validateDesignDraft(draft).ok).toBe(true);
  return draft as unknown as Stage1DesignDraft;
}

describe('Stage 1 confirmAndFreeze unified manifest admission (recheck #5)', () => {
  async function expectFreezeRejected(draft: Stage1DesignDraft): Promise<void> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-s1-admission-'));
    roots.push(root);
    const runner = new DesignStageRunner();
    await expect(
      runner.confirmAndFreeze({ frozenDir: path.join(root, 'frozen'), draft }),
    ).rejects.toBeInstanceOf(Stage1ValidationError);
    // Nothing must be frozen.
    await expect(fs.access(path.join(root, 'frozen'))).rejects.toThrow();
  }

  it('rejects a contract with a non-ND format', async () => {
    await expectFreezeRejected(makeDraft({ inputFormat: 'FRACTAL_NZ' }));
  });

  it('rejects a named output with a non-ND layout', async () => {
    await expectFreezeRejected(
      makeDraft({ outputs: [{ name: 'y', shape: [16, 1024], layout: 'NCHW' }] }),
    );
  });

  it('rejects duplicate named input tensors', async () => {
    await expectFreezeRejected(
      makeDraft({
        inputs: [
          { name: 'x', shape: [16, 1024] },
          { name: 'x', shape: [16, 1024] },
          { name: 'weight', shape: [1024] },
        ],
      }),
    );
  });

  it('rejects missing named input tensors', async () => {
    await expectFreezeRejected(makeDraft({ inputs: [{ name: 'x', shape: [16, 1024] }] }));
  });
});
