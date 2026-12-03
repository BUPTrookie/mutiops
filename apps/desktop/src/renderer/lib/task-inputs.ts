import type { Dtype, TensorSpec } from '@multiops/contracts';

const DTYPE_ALIASES: Readonly<Record<string, Dtype>> = {
  fp16: 'FP16',
  float16: 'FP16',
  half: 'FP16',
  f16: 'FP16',
  bf16: 'BF16',
  bfloat16: 'BF16',
  fp32: 'FP32',
  float32: 'FP32',
  float: 'FP32',
  f32: 'FP32',
  fp64: 'FP64',
  float64: 'FP64',
  double: 'FP64',
  f64: 'FP64',
  int8: 'INT8',
  i8: 'INT8',
  int32: 'INT32',
  i32: 'INT32',
  int: 'INT32',
  int64: 'INT64',
  i64: 'INT64',
  long: 'INT64',
  bool: 'BOOL',
  boolean: 'BOOL',
};

export interface OperatorTemplatePreset {
  label: string;
  operatorName: string;
  dtype: Dtype;
  shapesText: string;
  requirementPrompt: string;
}

export const OPERATOR_TEMPLATES: readonly OperatorTemplatePreset[] = [
  {
    label: 'RmsNorm',
    operatorName: 'RmsNorm',
    dtype: 'FP16',
    shapesText: 'x: [128, 4096], [33, 4099] float16, weight: [4096], [4099] float32',
    requirementPrompt:
      '实现昇腾 Ascend C RmsNorm 算子（y = x * rsqrt(mean(x^2, axis=-1) + eps) * weight），输入 x 为 float16、weight 支持混合精度 float32，FP32 规约累加并正确处理非 32B 整除尾块。',
  },
  {
    label: 'MatMul',
    operatorName: 'MatMul',
    dtype: 'FP16',
    shapesText: 'a: [128, 256], [33, 131] float16, b: [256, 128], [131, 67] float16',
    requirementPrompt:
      '实现昇腾 Ascend C Cube 单元 FP16 MatMul 算子（FP32 L0C 累加输出 FP16），覆盖 M/N/K 非 16 整除尾块分形对齐与 Double-Buffer 流水线。',
  },
  {
    label: 'LayerNorm',
    operatorName: 'LayerNorm',
    dtype: 'FP16',
    shapesText: 'x: [128, 1024], [33, 1027] float16, gamma: [1024], [1027] float32, beta: [1024], [1027] float32',
    requirementPrompt:
      '实现昇腾 Ascend C 混合精度 LayerNorm 算子（mean/var 采用 FP32 规约，gamma/beta 为 float32，输出 float16），支持非 32B 对齐尾块。',
  },
  {
    label: 'Softmax',
    operatorName: 'Softmax',
    dtype: 'FP16',
    shapesText: 'x: [128, 4096], [33, 4099] float16',
    requirementPrompt:
      '实现昇腾 Ascend C 数值稳定 Softmax 算子（axis=-1），使用 Vector Pipe 进行 FP32 max/sum 规约与非整除尾块屏蔽处理。',
  },
  {
    label: 'FlashAttention',
    operatorName: 'FlashAttention',
    dtype: 'BF16',
    shapesText: 'Q: [2, 8, 128, 64] bfloat16, K: [2, 8, 128, 64] bfloat16, V: [2, 8, 128, 64] bfloat16',
    requirementPrompt:
      '实现昇腾 Ascend C FlashAttention 融合算子（online softmax 分块归约 + Cube QK^T / PV 流水重叠，bfloat16 输入/输出，FP32 累加）。',
  },
];

function splitInputEntries(raw: string): string[] {
  const entries: string[] = [];
  let bracketDepth = 0;
  let start = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (bracketDepth === 0) {
      if (ch === ';') {
        const chunk = raw.slice(start, i).trim();
        if (chunk) entries.push(chunk);
        start = i + 1;
      } else if (ch === ',') {
        const rest = raw.slice(i + 1);
        if (/^\s*[A-Za-z_][A-Za-z0-9_.-]*\s*:/.test(rest)) {
          const chunk = raw.slice(start, i).trim();
          if (chunk) entries.push(chunk);
          start = i + 1;
        }
      }
    }
  }

  const tail = raw.slice(start).trim();
  if (tail) entries.push(tail);
  return entries;
}

function resolveDtypeToken(remainderText: string, fallbackDtype: Dtype): Dtype {
  const withoutShapes = remainderText.replace(/\[[^\]]*\]/g, ' ').trim();
  if (!withoutShapes) return fallbackDtype;

  const tokens = withoutShapes
    .split(/[\s,/|]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  for (const tok of tokens) {
    const mapped = DTYPE_ALIASES[tok];
    if (mapped) return mapped;
  }
  return fallbackDtype;
}

/**
 * Parse multi-input tensor spec text supporting per-input optional dtype overrides.
 * Examples:
 * - "x: [128, 4096] float16, w: [4096] float32"
 * - "Q: [2, 8, 128, 64] bfloat16, K: [2, 8, 128, 64] bfloat16, V: [2, 8, 128, 64] bfloat16"
 * - "x:[128,4096],[33,4099]; weight:[4096],[4099]"
 */
export function parseInitialInputsText(raw: string, fallbackDtype: Dtype): TensorSpec[] | undefined {
  const parts = splitInputEntries(raw);
  if (parts.length === 0) return undefined;

  const specs: TensorSpec[] = [];
  for (const part of parts) {
    const colonIdx = part.indexOf(':');
    if (colonIdx <= 0) continue;
    const name = part.slice(0, colonIdx).trim();
    const rhs = part.slice(colonIdx + 1).trim();
    const shapeMatches = Array.from(rhs.matchAll(/\[([0-9,\s]+)\]/g));
    const targetShapes: number[][] = [];
    for (const m of shapeMatches) {
      const dims = (m[1] ?? '')
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (dims.length > 0) {
        targetShapes.push(dims);
      }
    }
    if (name && targetShapes.length > 0) {
      specs.push({
        name,
        dtype: resolveDtypeToken(rhs, fallbackDtype),
        format: 'ND',
        targetShapes,
      });
    }
  }
  return specs.length > 0 ? specs : undefined;
}
