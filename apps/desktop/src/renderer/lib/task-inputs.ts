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
export interface TensorParseError {
  inputName?: string;
  field: string;
  message: string;
}

export interface TensorParseResult {
  specs?: TensorSpec[];
  errors: TensorParseError[];
}

const MAX_RANK = 8;

/** Full validation used by the creation modal; empty input means "no explicit inputs". */
export function parseInitialInputsTextResult(
  raw: string,
  fallbackDtype: Dtype,
): TensorParseResult {
  const errors: TensorParseError[] = [];
  const parts = splitInputEntries(raw);
  if (parts.length === 0) {
    return { errors };
  }
  const specs: TensorSpec[] = [];
  const seenNames = new Set<string>();
  for (const part of parts) {
    const colonIdx = part.indexOf(':');
    if (colonIdx <= 0) {
      errors.push({ field: 'input', message: `输入项缺少 "name:" 前缀: ${part}` });
      continue;
    }
    const name = part.slice(0, colonIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) {
      errors.push({ field: 'name', message: `非法张量名 "${name}"` });
      continue;
    }
    if (seenNames.has(name)) {
      errors.push({ inputName: name, field: 'name', message: `张量名重复: ${name}` });
      continue;
    }
    seenNames.add(name);
    const rhs = part.slice(colonIdx + 1).trim();
    const shapeMatches = Array.from(rhs.matchAll(/\[([^\]]*)\]/g));
    if (shapeMatches.length === 0) {
      errors.push({ inputName: name, field: 'shape', message: `${name} 缺少 [dims] 形状` });
      continue;
    }
    const targetShapes: number[][] = [];
    for (const match of shapeMatches) {
      const content = (match[1] ?? '').trim();
      if (content.length === 0) {
        errors.push({ inputName: name, field: 'shape', message: `${name} 存在空维度` });
        continue;
      }
      const rawDims = content.split(',');
      const dims: number[] = [];
      let invalid = false;
      for (const rawDim of rawDims) {
        const token = rawDim.trim();
        if (!/^[1-9][0-9]*$/.test(token)) {
          errors.push({
            inputName: name,
            field: 'shape',
            message: `${name} 维度必须是正整数，收到 "${token}"`,
          });
          invalid = true;
          break;
        }
        dims.push(Number(token));
      }
      if (invalid) continue;
      if (dims.length > MAX_RANK) {
        errors.push({
          inputName: name,
          field: 'shape',
          message: `${name} rank=${dims.length} 超过上限 ${MAX_RANK}`,
        });
        continue;
      }
      targetShapes.push(dims);
    }
    const withoutShapes = rhs.replace(/\[[^\]]*\]/g, ' ').replace(/[\s,;|/]+/g, ' ').trim();
    if (withoutShapes.length > 0) {
      const tokens = withoutShapes.split(' ').filter(Boolean);
      const unknown = tokens.find((token) => DTYPE_ALIASES[token.toLowerCase()] === undefined);
      if (unknown !== undefined) {
        errors.push({
          inputName: name,
          field: 'dtype',
          message: `${name} 含未知 dtype 或残留字符 "${unknown}"`,
        });
      }
    }
    if (targetShapes.length > 0 && errors.every((e) => e.inputName !== name)) {
      specs.push({
        name,
        dtype: resolveDtypeToken(rhs, fallbackDtype),
        format: 'ND',
        targetShapes,
      });
    }
  }
  return {
    ...(errors.length === 0 && specs.length > 0 ? { specs } : {}),
    errors,
  };
}

export function parseInitialInputsText(
  raw: string,
  fallbackDtype: Dtype,
): TensorSpec[] | undefined {
  const result = parseInitialInputsTextResult(raw, fallbackDtype);
  return result.errors.length > 0 ? undefined : result.specs;
}
