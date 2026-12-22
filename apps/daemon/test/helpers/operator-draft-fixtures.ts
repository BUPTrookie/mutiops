import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type DeliveryMode,
  type Dtype,
} from '@multiops/contracts';
import type { Stage1DesignDraft } from '@multiops/stage1-design';

type OperatorDraftTensor = {
  name: string;
  dtype: Dtype;
  format: 'ND';
  targetShapes: number[][];
};

function inferCategory(operatorName: string): {
  category: string;
  dominantUnit: 'cube' | 'vector';
  mathSpec: string;
} {
  const lower = operatorName.toLowerCase();
  if (lower.includes('matmul') || lower.includes('gemm') || lower.includes('conv')) {
    return {
      category: 'matmul',
      dominantUnit: 'cube',
      mathSpec: `C = ${operatorName}(A, B) computed via Cube unit FP16 accumulation into FP32 with non-divisible M/N/K tail tiling.`,
    };
  }
  if (lower.includes('softmax')) {
    return {
      category: 'reduction',
      dominantUnit: 'vector',
      mathSpec: 'y = exp(x - max(x, axis=-1)) / sum(exp(x - max(x, axis=-1)), axis=-1) with FP32 stabilization.',
    };
  }
  if (lower.includes('attention') || lower.includes('flash')) {
    return {
      category: 'attention',
      dominantUnit: 'cube',
      mathSpec: 'O = softmax((Q @ K^T) / sqrt(d)) @ V using tiled online softmax and Cube/Vector overlap.',
    };
  }
  if (lower.includes('layernorm')) {
    return {
      category: 'normalization',
      dominantUnit: 'vector',
      mathSpec: 'y = ((x - mean(x, axis=-1)) / sqrt(var(x, axis=-1) + eps)) * gamma + beta with FP32 reduction.',
    };
  }
  return {
    category: 'normalization',
    dominantUnit: 'vector',
    mathSpec: `y = ${operatorName}(x) = x * rsqrt(mean(x^2, axis=-1) + eps) * weight with FP32 accumulation.`,
  };
}

/**
 * Semantic, operator-specific Stage 1 fixtures for the five A5 operators.
 * The same frozen contract drives mock toolchain validation and CPU reference checks.
 */
export function buildOperatorDraftFixture(
  taskId: string,
  operatorName: string,
  deliveryMode: DeliveryMode = { kind: 'budget_optimal' },
  feedbackHint?: string,
  initialInputs?: readonly { name: string; dtype: string; targetShapes: number[][] }[],
): Stage1DesignDraft {
  const profile = inferCategory(operatorName);
  const lower = operatorName.toLowerCase();
  const family = lower.includes('softmax')
    ? 'softmax'
    : lower.includes('attention') || lower.includes('flash')
      ? 'attention'
      : lower.includes('layernorm')
        ? 'layernorm'
        : lower.includes('matmul') || lower.includes('gemm')
          ? 'matmul'
          : 'rmsnorm';
  const dtype: Dtype = family === 'attention' ? 'BF16' : 'FP16';
  const revisionNote = feedbackHint
    ? ` Revised according to review feedback: ${feedbackHint.slice(0, 120)}.`
    : '';
  const tensor = (name: string, shapes: number[][], tensorDtype: Dtype = dtype): OperatorDraftTensor => ({
    name,
    dtype: tensorDtype,
    format: 'ND',
    targetShapes: shapes,
  });
  const provided = (name: string, defaults: OperatorDraftTensor[]): OperatorDraftTensor[] => {
    const match = initialInputs?.find((input) => input.name === name);
    return match !== undefined
      ? [tensor(match.name, match.targetShapes, match.dtype as Dtype)]
      : defaults;
  };

  let inputs: OperatorDraftTensor[];
  let outputs: OperatorDraftTensor[];
  let attributes: Record<string, unknown>;
  let goldenScriptContent: string;
  let testCases: Stage1DesignDraft['testCases']['cases'];
  let ops: number;
  let minBytes: number;

  if (family === 'matmul') {
    inputs = [
      ...provided('a', [tensor('a', [[128, 256], [33, 131]])]),
      ...provided('b', [tensor('b', [[256, 128], [131, 67]])]),
    ];
    outputs = [tensor('c', [[128, 128], [33, 67]])];
    attributes = { transposeA: false, transposeB: false };
    ops = 8.38e6;
    minBytes = 1.64e5;
    goldenScriptContent = `import torch

def compute_golden(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
    return torch.matmul(a.to(torch.float64), b.to(torch.float64))

def compute_baseline(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
    # Keep the input contract dtype: FP32 stays FP32 and FP16 stays FP16.
    return torch.matmul(a, b)
`;
    testCases = [
      { caseId: 'normal_128x256', category: 'normal', description: `Aligned Cube workload for ${operatorName}`, inputShapes: { a: [128, 256], b: [256, 128] }, distribution: 'uniform', seed: 101 },
      { caseId: 'boundary_16x16', category: 'boundary', description: 'Minimal single-fractal boundary tile', inputShapes: { a: [16, 16], b: [16, 16] }, distribution: 'near_zero', seed: 102 },
      { caseId: 'tail_33x131', category: 'tail', description: 'Non-divisible M/K/N tail dimensions', inputShapes: { a: [33, 131], b: [131, 67] }, distribution: 'mixed_scale', seed: 103 },
    ];
  } else if (family === 'layernorm') {
    inputs = [
      ...provided('x', [tensor('x', [[128, 1024], [33, 1027]])]),
      ...provided('gamma', [tensor('gamma', [[1024], [1027]], 'FP32')]),
      ...provided('beta', [tensor('beta', [[1024], [1027]], 'FP32')]),
    ];
    outputs = [tensor('y', [[128, 1024], [33, 1027]])];
    attributes = { eps: 1e-6 };
    ops = 4.2e6;
    minBytes = 5.2e5;
    goldenScriptContent = `import torch

def compute_golden(x: torch.Tensor, gamma: torch.Tensor, beta: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    xf = x.to(torch.float64)
    mean = xf.mean(dim=-1, keepdim=True)
    var = ((xf - mean) ** 2).mean(dim=-1, keepdim=True)
    return ((xf - mean) / torch.sqrt(var + eps)) * gamma.to(torch.float64) + beta.to(torch.float64)

def compute_baseline(x: torch.Tensor, gamma: torch.Tensor, beta: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    xf = x.float()
    mean = xf.mean(dim=-1, keepdim=True)
    var = ((xf - mean) ** 2).mean(dim=-1, keepdim=True)
    return (((xf - mean) / torch.sqrt(var + eps)) * gamma.float() + beta.float()).to(x.dtype)
`;
    testCases = [
      { caseId: 'normal_128x1024', category: 'normal', description: 'Aligned LayerNorm row', inputShapes: { x: [128, 1024], gamma: [1024], beta: [1024] }, distribution: 'uniform', seed: 101 },
      { caseId: 'boundary_1x32', category: 'boundary', description: 'Minimal boundary row', inputShapes: { x: [1, 32], gamma: [32], beta: [32] }, distribution: 'near_zero', seed: 102 },
      { caseId: 'tail_33x1027', category: 'tail', description: 'Non-divisible affine tail', inputShapes: { x: [33, 1027], gamma: [1027], beta: [1027] }, distribution: 'mixed_scale', seed: 103 },
    ];
  } else if (family === 'softmax') {
    inputs = provided('x', [tensor('x', [[128, 4096], [33, 4099]])]);
    outputs = [tensor('y', [[128, 4096], [33, 4099]])];
    attributes = { axis: -1 };
    ops = 3.3e6;
    minBytes = 2.4e6;
    goldenScriptContent = `import torch

def compute_golden(x: torch.Tensor, axis: int = -1) -> torch.Tensor:
    xf = x.to(torch.float64)
    shifted = xf - xf.max(dim=axis, keepdim=True).values
    exp = torch.exp(shifted)
    return exp / exp.sum(dim=axis, keepdim=True)

def compute_baseline(x: torch.Tensor, axis: int = -1) -> torch.Tensor:
    shifted = x - x.max(dim=axis, keepdim=True).values
    exp = torch.exp(shifted)
    return exp / exp.sum(dim=axis, keepdim=True)
`;
    testCases = [
      { caseId: 'normal_128x4096', category: 'normal', description: 'Aligned Softmax row', inputShapes: { x: [128, 4096] }, distribution: 'uniform', seed: 101 },
      { caseId: 'boundary_1x32', category: 'boundary', description: 'Minimal row', inputShapes: { x: [1, 32] }, distribution: 'near_zero', seed: 102 },
      { caseId: 'tail_33x4099', category: 'tail', description: 'Non-divisible softmax tail', inputShapes: { x: [33, 4099] }, distribution: 'mixed_scale', seed: 103 },
    ];
  } else if (family === 'attention') {
    inputs = [
      ...provided('q', [tensor('q', [[2, 8, 128, 64], [2, 8, 33, 64]])]),
      ...provided('k', [tensor('k', [[2, 8, 128, 64], [2, 8, 129, 64]])]),
      ...provided('v', [tensor('v', [[2, 8, 128, 64], [2, 8, 129, 64]])]),
    ];
    outputs = [tensor('o', [[2, 8, 128, 64], [2, 8, 33, 64]])];
    attributes = { scale: 0.125, causal: false };
    ops = 4.2e7;
    minBytes = 3.1e6;
    goldenScriptContent = `import torch

def compute_golden(q: torch.Tensor, k: torch.Tensor, v: torch.Tensor, scale: float = 0.125, causal: bool = False) -> torch.Tensor:
    qf, kf, vf = q.to(torch.float64), k.to(torch.float64), v.to(torch.float64)
    scores = torch.matmul(qf, kf.transpose(-1, -2)) * scale
    if causal:
        length = scores.shape[-1]
        mask = torch.triu(torch.ones(length, length, dtype=torch.bool, device=scores.device), diagonal=1)
        scores = scores.masked_fill(mask, float('-inf'))
    return torch.matmul(torch.softmax(scores, dim=-1), vf)

def compute_baseline(q: torch.Tensor, k: torch.Tensor, v: torch.Tensor, scale: float = 0.125, causal: bool = False) -> torch.Tensor:
    scores = torch.matmul(q, k.transpose(-1, -2)) * scale
    if causal:
        length = scores.shape[-1]
        mask = torch.triu(torch.ones(length, length, dtype=torch.bool, device=scores.device), diagonal=1)
        scores = scores.masked_fill(mask, float('-inf'))
    return torch.matmul(torch.softmax(scores, dim=-1), v).to(q.dtype)
`;
    testCases = [
      { caseId: 'normal_q128_kv128', category: 'normal', description: 'Aligned non-causal attention', inputShapes: { q: [2, 8, 128, 64], k: [2, 8, 128, 64], v: [2, 8, 128, 64] }, distribution: 'uniform', seed: 101 },
      { caseId: 'boundary_q1_kv1', category: 'boundary', description: 'Short single-token boundary', inputShapes: { q: [1, 1, 1, 64], k: [1, 1, 1, 64], v: [1, 1, 1, 64] }, distribution: 'near_zero', seed: 102 },
      { caseId: 'tail_q33_kv129', category: 'tail', description: 'Different Q/KV sequence lengths and tail', inputShapes: { q: [2, 8, 33, 64], k: [2, 8, 129, 64], v: [2, 8, 129, 64] }, distribution: 'mixed_scale', seed: 103 },
    ];
  } else {
    inputs = [
      ...provided('x', [tensor('x', [[128, 4096], [33, 4099]])]),
      ...provided('weight', [tensor('weight', [[4096], [4099]])]),
    ];
    outputs = [tensor('y', [[128, 4096], [33, 4099]])];
    attributes = { eps: 1e-6 };
    ops = 2.5e7;
    minBytes = 4.0e6;
    goldenScriptContent = `import torch

def compute_golden(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    xf = x.to(torch.float64)
    wf = weight.to(torch.float64)
    rms = torch.sqrt(torch.mean(xf * xf, dim=-1, keepdim=True) + eps)
    return (xf / rms) * wf

def compute_baseline(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    rms = torch.sqrt(torch.mean(x.float() * x.float(), dim=-1, keepdim=True) + eps)
    return (x.float() / rms).to(x.dtype) * weight
`;
    testCases = [
      { caseId: 'normal_128x4096', category: 'normal', description: `Standard 32B aligned workload for ${operatorName}`, inputShapes: { x: [128, 4096], weight: [4096] }, distribution: 'uniform', seed: 101 },
      { caseId: 'boundary_1x32', category: 'boundary', description: 'Minimal 32B vector boundary shape', inputShapes: { x: [1, 32], weight: [32] }, distribution: 'near_zero', seed: 102 },
      { caseId: 'tail_33x4099', category: 'tail', description: 'Non-divisible tail shape', inputShapes: { x: [33, 4099], weight: [4099] }, distribution: 'mixed_scale', seed: 103 },
    ];
  }

  if (initialInputs !== undefined && initialInputs.length > 0) {
    const semanticPrimaryNames = ['x', 'a', 'query', 'q', 'input', 'logits'];
    const affineNames = new Set(['weight', 'gamma', 'beta', 'bias', 'scale', 'shift']);
    const primaryInput =
      inputs.find((input) => semanticPrimaryNames.includes(input.name.toLowerCase())) ??
      inputs.find((input) => !affineNames.has(input.name.toLowerCase())) ??
      inputs[0];
    const inputDtype = (primaryInput?.dtype as Dtype | undefined) ?? dtype;
    const shapeFor = (name: string, index: number): number[] | undefined =>
      inputs.find((input) => input.name === name)?.targetShapes[index] ??
      inputs.find((input) => input.name === name)?.targetShapes[0];
    const broadcastBatch = (left: number[], right: number[]): number[] => {
      const out: number[] = [];
      const rank = Math.max(left.length, right.length);
      for (let offset = 1; offset <= rank; offset += 1) {
        const l = left[left.length - offset] ?? 1;
        const r = right[right.length - offset] ?? 1;
        out.unshift(l === 1 ? r : r === 1 ? l : l === r ? l : Math.max(l, r));
      }
      return out;
    };
    const matmulOutputShape = (aShape: number[], bShape: number[]): number[] => {
      if (aShape.length < 2 || bShape.length < 2) {
        return [aShape[0] ?? 1, bShape[bShape.length - 1] ?? 1];
      }
      const batch = broadcastBatch(aShape.slice(0, -2), bShape.slice(0, -2));
      return [...batch, aShape[aShape.length - 2]!, bShape[bShape.length - 1]!];
    };
    const caseCount = Math.max(1, ...inputs.map((input) => input.targetShapes.length));
    const deriveOutputShapes = (): number[][] => {
      if (family === 'matmul') {
        return Array.from({ length: caseCount }, (_, index) =>
          matmulOutputShape(
            shapeFor('a', index) ?? [8, 8],
            shapeFor('b', index) ?? [8, 8],
          ),
        );
      }
      const shapeList = primaryInput?.targetShapes ?? [[8, 8]];
      return Array.from({ length: caseCount }, (_, index) =>
        shapeList[index] ?? shapeList[0] ?? [8, 8],
      );
    };
    outputs = [
      tensor(
        family === 'matmul' ? 'c' : family === 'attention' ? 'o' : 'y',
        deriveOutputShapes(),
        inputDtype,
      ),
    ];
    const categories = ['normal', 'boundary', 'tail'] as const;
    testCases = Array.from({ length: caseCount }, (_, index) => {
      const category = categories[Math.min(index, categories.length - 1)]!;
      return {
        caseId: `${category}_user_${index + 1}`,
        category,
        description: `User supplied ${category} shape for ${operatorName}`,
        inputShapes: Object.fromEntries(
          inputs.map((input) => [
            input.name,
            input.targetShapes[index] ?? input.targetShapes[0] ?? [1],
          ]),
        ),
        distribution:
          category === 'normal'
            ? ('uniform' as const)
            : category === 'boundary'
              ? ('near_zero' as const)
              : ('mixed_scale' as const),
        seed: 201 + index,
      };
    });
  }
  return {
    specContract: {
      schemaVersion: '1.0',
      taskId,
      operatorName,
      operatorCategory: profile.category,
      mathSpec: profile.mathSpec,
      inputs,
      outputs,
      attributes,
      theoreticalCost: { ops, minBytes, dominantUnit: profile.dominantUnit },
      accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE[outputs[0]?.dtype ?? dtype],
      deliveryMode,
    },
    goldenScriptContent,
    testCases: { randomSeed: 42, cases: testCases },
    rationale: `Double-golden ${outputs[0]?.dtype ?? dtype} specification for ${operatorName} (${profile.category}, ${profile.dominantUnit}) covering normal, boundary, and non-divisible tail shapes.${revisionNote}`,
  };
}
