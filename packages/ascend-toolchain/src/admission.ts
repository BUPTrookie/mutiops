import type { Dtype, FrozenSpecContract, TensorFormat } from '@multiops/contracts';

/**
 * Shared ABI v2 admission rules. The generated C++ kernels mirror these rules; keeping the
 * arithmetic here makes UB-capacity and dtype/layout decisions executable in unit tests
 * instead of only asserted as strings.
 */

export const MULTIOPS_UB_BYTE_CAPACITY = 196608;

export const ABI_SUPPORTED_DTYPES: Readonly<Record<string, number>> = {
  FP16: 0,
  BF16: 1,
  FP32: 2,
  INT32: 3,
  INT64: 4,
  INT8: 5,
  UINT8: 6,
  BOOL: 7,
};

export function abiCodeOf(dtype: Dtype | string): number {
  const norm = dtype.trim().toUpperCase();
  return ABI_SUPPORTED_DTYPES[norm] ?? -1;
}

export function abiElementBytes(dtype: Dtype | string): number {
  const code = abiCodeOf(dtype);
  switch (code) {
    case 0:
    case 1:
      return 2;
    case 2:
    case 3:
      return 4;
    case 4:
      return 8;
    case 5:
    case 6:
    case 7:
      return 1;
    default:
      return 0;
  }
}

export function alignTo32(bytes: number): number {
  return Math.ceil(bytes / 32) * 32;
}

export interface TensorAdmission {
  name: string;
  dtype: Dtype | string;
  format: TensorFormat | string;
  shape: readonly number[];
}

export interface AdmissionFailure {
  ok: false;
  code: number;
  reason: string;
}

export type AdmissionResult = { ok: true } | AdmissionFailure;

function fail(code: number, reason: string): AdmissionFailure {
  return { ok: false, code, reason };
}

/**
 * Device ABI admission that must run before any device allocation. FP64 (and unknown dtypes)
 * have no ABI element width; non-ND layouts carry no stride information; rank > 8 and
 * non-positive dimensions are rejected; element and byte products must not overflow.
 */
export function admitTensors(
  tensors: readonly TensorAdmission[],
  opts: { allowedDtypes?: readonly string[]; label: string },
): AdmissionResult {
  const allowed = opts.allowedDtypes;
  for (const tensor of tensors) {
    const code = abiCodeOf(tensor.dtype);
    if (code < 0) {
      return fail(-90, `${opts.label}: tensor "${tensor.name}" has unsupported device dtype ${tensor.dtype}`);
    }
    if (allowed !== undefined && !allowed.includes(String(tensor.dtype).toUpperCase())) {
      return fail(
        -90,
        `${opts.label}: tensor "${tensor.name}" dtype ${tensor.dtype} is not supported by this kernel`,
      );
    }
    if (String(tensor.format).toUpperCase() !== 'ND') {
      return fail(
        -91,
        `${opts.label}: tensor "${tensor.name}" layout ${tensor.format} is not implemented (ND only)`,
      );
    }
    if (tensor.shape.length === 0 || tensor.shape.length > 8) {
      return fail(-92, `${opts.label}: tensor "${tensor.name}" rank ${tensor.shape.length} is outside 1..8`);
    }
    let numel = 1;
    for (const dim of tensor.shape) {
      if (!Number.isInteger(dim) || dim <= 0) {
        return fail(-93, `${opts.label}: tensor "${tensor.name}" has a non-positive dimension`);
      }
      numel *= dim;
      if (!Number.isSafeInteger(numel)) {
        return fail(-94, `${opts.label}: tensor "${tensor.name}" element count overflows`);
      }
    }
    const bytes = numel * abiElementBytes(tensor.dtype);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      return fail(-95, `${opts.label}: tensor "${tensor.name}" byte size overflows`);
    }
  }
  return { ok: true };
}

function numelOf(shape: readonly number[]): number {
  return shape.reduce((acc, d) => acc * d, 1);
}

// ---- UB capacity budgets (all queues and temporaries, 32B-aligned) ----

export function rmsNormUbBytes(cols: number, xBytes: number, weightBytes: number): number {
  const aligned = Math.ceil(cols / 16) * 16;
  return (
    alignTo32(aligned * xBytes) + // inQueueX
    alignTo32(aligned * weightBytes) + // inQueueW
    alignTo32(aligned * xBytes) + // outQueueY
    alignTo32(aligned * 4) * 3 + // bufX32, bufW32, bufSq
    alignTo32(aligned * 4) + // bufTmp
    alignTo32(32) // bufSum
  );
}

export function layerNormUbBytes(cols: number, xBytes: number, affineBytes: number): number {
  const aligned = Math.ceil(cols / 16) * 16;
  return (
    alignTo32(aligned * xBytes) + // inQueueX
    alignTo32(aligned * affineBytes) + // inQueueG
    alignTo32(aligned * affineBytes) + // inQueueB
    alignTo32(aligned * xBytes) + // outQueueY
    alignTo32(aligned * 4) * 6 + // bufX32, bufG32, bufB32, bufDiff, bufSq, bufTmp
    alignTo32(32) // bufSum
  );
}

export function matMulUbBytes(n: number, bytes: number): number {
  const aligned = Math.ceil(n / 16) * 16;
  return (
    alignTo32(aligned * bytes) + // inQueueB
    alignTo32(aligned * bytes) + // outQueueC
    alignTo32(aligned * 4) * 2 + // bufB32, bufAcc
    32
  );
}

export function softmaxUbBytes(cols: number, bytes: number): number {
  const aligned = Math.ceil(cols / 16) * 16;
  return (
    alignTo32(aligned * bytes) * 2 + // inQueueX, outQueueY
    alignTo32(aligned * 4) * 3 + // bufX32, bufExp, bufTmp
    alignTo32(32)
  );
}

export function flashAttentionUbBytes(d: number, bytes: number): number {
  const aligned = Math.ceil(d / 16) * 16;
  return (
    alignTo32(aligned * bytes) * 2 + // inQueueVec, outQueueO
    alignTo32(aligned * 4) * 4 + // bufQ32, bufKV32, bufAcc32, bufProd32
    alignTo32(aligned * 4) + // bufTmp
    alignTo32(32)
  );
}

export function checkUb(bytes: number): AdmissionResult {
  return bytes <= MULTIOPS_UB_BYTE_CAPACITY
    ? { ok: true }
    : fail(-19, `computed UB working set ${bytes}B exceeds ${MULTIOPS_UB_BYTE_CAPACITY}B`);
}

// ---- Operator-specific admission ----

export interface RmsNormAdmissionInput {
  x: TensorAdmission;
  weight?: TensorAdmission;
  y: TensorAdmission;
}

export function admitRmsNorm(input: RmsNormAdmissionInput): AdmissionResult {
  const tensors = [input.x, input.y, ...(input.weight !== undefined ? [input.weight] : [])];
  const base = admitTensors(tensors, {
    label: 'rmsnorm',
    allowedDtypes: ['FP16', 'BF16', 'FP32'],
  });
  if (!base.ok) {
    return base;
  }
  if (abiCodeOf(input.x.dtype) !== abiCodeOf(input.y.dtype)) {
    return fail(-14, `rmsnorm: output dtype ${input.y.dtype} must equal input dtype ${input.x.dtype}`);
  }
  const cols = input.x.shape[input.x.shape.length - 1]!;
  const rows = numelOf(input.x.shape) / cols;
  if (numelOf(input.y.shape) !== rows * cols) {
    return fail(-16, 'rmsnorm: output numel does not match input extent');
  }
  let weightBytes = abiElementBytes(input.x.dtype);
  if (input.weight !== undefined) {
    const wCode = abiCodeOf(input.weight.dtype);
    const xCode = abiCodeOf(input.x.dtype);
    if (wCode !== xCode && !(wCode === 2 && xCode !== 2)) {
      return fail(-17, `rmsnorm: unsupported mixed precision ${input.x.dtype} x ${input.weight.dtype}`);
    }
    if (numelOf(input.weight.shape) !== cols) {
      return fail(-18, 'rmsnorm: weight numel must equal the last input dimension');
    }
    weightBytes = abiElementBytes(input.weight.dtype);
  }
  return checkUb(rmsNormUbBytes(cols, abiElementBytes(input.x.dtype), weightBytes));
}

export interface LayerNormAdmissionInput {
  x: TensorAdmission;
  gamma?: TensorAdmission;
  beta?: TensorAdmission;
  y: TensorAdmission;
}

export function admitLayerNorm(input: LayerNormAdmissionInput): AdmissionResult {
  const affines = [input.gamma, input.beta].filter(
    (t): t is TensorAdmission => t !== undefined,
  );
  const base = admitTensors([input.x, input.y, ...affines], {
    label: 'layernorm',
    allowedDtypes: ['FP16', 'BF16', 'FP32'],
  });
  if (!base.ok) {
    return base;
  }
  if (abiCodeOf(input.x.dtype) !== abiCodeOf(input.y.dtype)) {
    return fail(-32, `layernorm: output dtype ${input.y.dtype} must equal input dtype ${input.x.dtype}`);
  }
  const cols = input.x.shape[input.x.shape.length - 1]!;
  const rows = numelOf(input.x.shape) / cols;
  if (numelOf(input.y.shape) !== rows * cols) {
    return fail(-34, 'layernorm: output numel does not match input extent');
  }
  // Determine the affine dtype from the FIRST present affine tensor, then require the rest
  // to agree. The previous initialisation from x.dtype rejected valid mixed precision.
  let affineDtype: string | undefined;
  for (const affine of affines) {
    if (numelOf(affine.shape) !== cols) {
      return fail(-36, `layernorm: affine tensor "${affine.name}" numel must equal the last dimension`);
    }
    const code = abiCodeOf(affine.dtype);
    const xCode = abiCodeOf(input.x.dtype);
    if (code !== xCode && !(code === 2 && xCode !== 2)) {
      return fail(-35, `layernorm: unsupported mixed precision ${input.x.dtype} x ${affine.dtype}`);
    }
    if (affineDtype === undefined) {
      affineDtype = String(affine.dtype).toUpperCase();
    } else if (affineDtype !== String(affine.dtype).toUpperCase()) {
      return fail(-37, 'layernorm: gamma and beta must share one element type');
    }
  }
  const affineBytes =
    affineDtype !== undefined ? abiElementBytes(affineDtype) : abiElementBytes(input.x.dtype);
  return checkUb(layerNormUbBytes(cols, abiElementBytes(input.x.dtype), affineBytes));
}

export interface MatMulAdmissionInput {
  a: TensorAdmission;
  b: TensorAdmission;
  c: TensorAdmission;
}

export function admitMatMul(input: MatMulAdmissionInput): AdmissionResult {
  const base = admitTensors([input.a, input.b, input.c], {
    label: 'matmul',
    allowedDtypes: ['FP16', 'BF16', 'FP32'],
  });
  if (!base.ok) {
    return base;
  }
  const { a, b, c } = input;
  if (abiCodeOf(a.dtype) !== abiCodeOf(b.dtype) || abiCodeOf(c.dtype) !== abiCodeOf(a.dtype)) {
    return fail(-22, 'matmul: A/B/C dtypes must agree');
  }
  if (a.shape.length < 2 || b.shape.length < 2 || c.shape.length < 2) {
    return fail(-20, 'matmul: rank must be at least 2 (2-D or verified equal-batch)');
  }
  const m = a.shape[a.shape.length - 2]!;
  const k = a.shape[a.shape.length - 1]!;
  const kRight = b.shape[b.shape.length - 2]!;
  const n = b.shape[b.shape.length - 1]!;
  if (k !== kRight) {
    return fail(-23, `matmul: contraction dim mismatch A[...,${k}] vs B[...,${kRight}]`);
  }
  const batchA = a.shape.slice(0, -2);
  const batchB = b.shape.slice(0, -2);
  const batchC = c.shape.slice(0, -2);
  for (let i = 0; i < Math.max(batchA.length, batchB.length); i += 1) {
    if ((batchA[i] ?? 1) !== (batchB[i] ?? 1)) {
      return fail(-24, 'matmul: batch dimensions must match on every axis');
    }
  }
  for (let i = 0; i < Math.max(batchA.length, batchC.length); i += 1) {
    if ((batchA[i] ?? 1) !== (batchC[i] ?? 1)) {
      return fail(-25, 'matmul: output batch dimensions must match the inputs');
    }
  }
  if (
    c.shape[c.shape.length - 2] !== m ||
    c.shape[c.shape.length - 1] !== n ||
    c.shape.length !== a.shape.length
  ) {
    return fail(-25, 'matmul: output shape must be [batch..., M, N]');
  }
  return checkUb(matMulUbBytes(n, abiElementBytes(a.dtype)));
}

export interface SoftmaxAdmissionInput {
  x: TensorAdmission;
  y: TensorAdmission;
  axis?: unknown;
}

export function admitSoftmax(input: SoftmaxAdmissionInput): AdmissionResult {
  const base = admitTensors([input.x, input.y], {
    label: 'softmax',
    allowedDtypes: ['FP16', 'BF16', 'FP32'],
  });
  if (!base.ok) {
    return base;
  }
  if (abiCodeOf(input.x.dtype) !== abiCodeOf(input.y.dtype)) {
    return fail(-42, 'softmax: output dtype must equal input dtype');
  }
  const rank = input.x.shape.length;
  const lastAxis = rank - 1;
  if (input.axis !== undefined && input.axis !== -1 && input.axis !== lastAxis) {
    return fail(
      -46,
      `softmax: only axis=-1 (last axis) is implemented, got axis=${String(input.axis)}`,
    );
  }
  if (numelOf(input.y.shape) !== numelOf(input.x.shape)) {
    return fail(-44, 'softmax: output numel must equal input numel');
  }
  const cols = input.x.shape[lastAxis]!;
  return checkUb(softmaxUbBytes(cols, abiElementBytes(input.x.dtype)));
}

export interface FlashAttentionAdmissionInput {
  q: TensorAdmission;
  k: TensorAdmission;
  v: TensorAdmission;
  o: TensorAdmission;
  causal?: unknown;
  attrs?: Record<string, unknown>;
}

export function admitFlashAttention(input: FlashAttentionAdmissionInput): AdmissionResult {
  const base = admitTensors([input.q, input.k, input.v, input.o], {
    label: 'flash_attention',
    allowedDtypes: ['FP16', 'BF16', 'FP32'],
  });
  if (!base.ok) {
    return base;
  }
  const { q, k, v, o } = input;
  for (const t of [k, v, o]) {
    if (abiCodeOf(t.dtype) !== abiCodeOf(q.dtype)) {
      return fail(-52, 'flash_attention: Q/K/V/O dtypes must agree');
    }
  }
  const d = q.shape[q.shape.length - 1]!;
  if (k.shape[k.shape.length - 1] !== d || v.shape[v.shape.length - 1] !== d) {
    return fail(-53, 'flash_attention: head dimension must agree across Q/K/V');
  }
  const sq = q.shape[q.shape.length - 2]!;
  const skv = k.shape[k.shape.length - 2]!;
  if (v.shape[v.shape.length - 2] !== skv) {
    return fail(-54, 'flash_attention: K/V sequence lengths must agree');
  }
  const batchQ = q.shape.slice(0, -2);
  const batchK = k.shape.slice(0, -2);
  const batchV = v.shape.slice(0, -2);
  for (let i = 0; i < Math.max(batchQ.length, batchK.length, batchV.length); i += 1) {
    if ((batchQ[i] ?? 1) !== (batchK[i] ?? 1) || (batchQ[i] ?? 1) !== (batchV[i] ?? 1)) {
      return fail(-55, 'flash_attention: BH grouping must match on every batch axis');
    }
  }
  if (o.shape.length !== q.shape.length || o.shape.some((dim, i) => dim !== q.shape[i])) {
    return fail(-56, 'flash_attention: output shape must equal Q shape');
  }
  if (sq <= 0 || skv <= 0) {
    return fail(-54, 'flash_attention: sequence lengths must be positive');
  }
  const causal = input.attrs?.causal;
  const isCausal = input.attrs?.is_causal;
  if (causal !== undefined && typeof causal !== 'boolean') {
    return fail(-58, 'flash_attention: causal must be a boolean when present');
  }
  if (causal === undefined && isCausal !== undefined && typeof isCausal !== 'boolean') {
    return fail(-58, 'flash_attention: is_causal must be a boolean when present');
  }
  return checkUb(flashAttentionUbBytes(d, abiElementBytes(q.dtype)));
}

export type GenericSemantics = 'copy' | 'add';

/**
 * Generic skeleton logic is only enabled for explicitly declared copy / elementwise-add
 * contracts with matching arity and shape rules. Names or math specs that merely contain
 * words like "vector" or "elementwise" are NOT treated as add (e.g. VectorMul), and
 * split/broadcast/cast are not treated as copy.
 */
export function genericSemanticsOf(contract: FrozenSpecContract): GenericSemantics | undefined {
  const name = contract.operatorName.trim().toLowerCase();
  const math = contract.mathSpec.replace(/\s+/g, ' ').trim().toLowerCase();
  const nIn = contract.inputs.length;
  const nOut = contract.outputs.length;
  if (/(split|broadcast|cast|mul|div|sub|matmul|norm|softmax|attention|gather|scatter)/.test(name) || /\*|\/|-|split|broadcast|cast/.test(math)) {
    return undefined;
  }
  const identityAssignment = /^[a-z_]\w*\s*=\s*[a-z_]\w*\s*;?$/.test(math);
  const addAssignment = /^[a-z_]\w*\s*=\s*[a-z_]\w*\s*\+\s*[a-z_]\w*\s*;?$/.test(math);

  if (nIn === 1 && nOut >= 1) {
    if (/(copy|duplicate|identity)/.test(name) || identityAssignment) {
      return 'copy';
    }
    return undefined;
  }
  if (nIn === 2 && nOut === 1) {
    if (/^(vector)?add$/.test(name) || addAssignment) {
      return 'add';
    }
    return undefined;
  }
  return undefined;
}

export function genericAllowedDtypes(): string[] {
  return ['FP16', 'BF16', 'FP32', 'INT32'];
}

export interface GenericTile {
  block: number;
  start: number;
  length: number;
}

/**
 * Per-output independent core partitioning. Each output is divided by its OWN length so a
 * shorter secondary output can never inherit another tensor's global offset / core length.
 */
export function planGenericOutputTiles(outLength: number, blockNum: number): GenericTile[] {
  if (outLength <= 0 || blockNum <= 0) {
    return [];
  }
  const perCore = Math.floor(outLength / blockNum);
  const remainder = outLength % blockNum;
  const tiles: GenericTile[] = [];
  for (let block = 0; block < blockNum; block += 1) {
    const start = block * perCore + Math.min(block, remainder);
    const length = perCore + (block < remainder ? 1 : 0);
    tiles.push({ block, start, length });
  }
  return tiles;
}

/**
 * Simulate the generated multi-core writes and return, per output, the written index ranges.
 * Used by tests to prove no write ever leaves that output's own capacity.
 */
export function simulateGenericOutputWrites(
  outLengths: readonly number[],
  blockNum: number,
): Array<Array<{ start: number; end: number }>> {
  return outLengths.map((length) =>
    planGenericOutputTiles(length, blockNum)
      .filter((tile) => tile.length > 0)
      .map((tile) => ({ start: tile.start, end: tile.start + tile.length })),
  );
}

export function genericOutOfBounds(
  outLengths: readonly number[],
  blockNum: number,
): boolean {
  return simulateGenericOutputWrites(outLengths, blockNum).some((ranges, index) => {
    const capacity = outLengths[index]!;
    const covered = new Set<number>();
    for (const range of ranges) {
      for (let i = range.start; i < range.end; i += 1) {
        if (i < 0 || i >= capacity) {
          return true;
        }
        if (covered.has(i)) {
          return true;
        }
        covered.add(i);
      }
    }
    return covered.size !== capacity;
  });
}
