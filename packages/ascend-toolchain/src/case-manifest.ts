import type { Dtype, FrozenSpecContract, TensorFormat } from '@multiops/contracts';
import { abiElementBytes } from './admission.js';

/**
 * Operator family used to derive deterministic output shapes and ABI admission rules.
 */
export type A5OperatorFamily =
  | 'rmsnorm'
  | 'matmul'
  | 'layernorm'
  | 'softmax'
  | 'flash_attention'
  | 'generic';

/**
 * Loose shape of a test case as persisted by Stage 1 (`test_cases.json`) or supplied
 * by legacy fixture files. The normalizer accepts every historical spelling and emits
 * one explicit manifest consumed by the Python verifier, Python benchmark and C++
 * `bench_main`.
 */
export interface TestCaseLike {
  caseId?: string;
  id?: string;
  category?: string;
  kind?: string;
  tags?: string[];
  description?: string;
  dtype?: string;
  dtypes?: string[];
  inputDtypes?: Record<string, string> | string[];
  outputDtypes?: Record<string, string> | string[];
  shapes?: number[][];
  shape?: number[];
  inputShapes?: Record<string, number[]>;
  outputShapes?: Record<string, number[]> | number[][];
  inputs?: Array<{ name?: string; shape?: number[]; dtype?: string; layout?: string }>;
  outputs?: Array<{ name?: string; shape?: number[]; dtype?: string; layout?: string }>;
  distribution?: string;
  seed?: number;
  valueRange?: [number, number];
  attributesOverride?: Record<string, unknown>;
}

export type CaseCategory = 'normal' | 'boundary' | 'tail' | 'unknown';

export interface ManifestTensor {
  name: string;
  shape: number[];
  dtype: Dtype;
  format: TensorFormat;
}

export interface ManifestCase {
  caseId: string;
  category: CaseCategory;
  seed: number;
  distribution: string;
  valueRange?: [number, number];
  attrs: Record<string, unknown>;
  inputs: ManifestTensor[];
  outputs: ManifestTensor[];
}

/**
 * Versioned, explicit frozen verification manifest shared by every verification driver.
 */
export interface CaseManifest {
  schemaVersion: '1.0';
  family: A5OperatorFamily;
  randomSeed: number;
  primaryCaseId: string;
  boundaryCaseId?: string;
  tailCaseId?: string;
  cases: ManifestCase[];
}

export const MAX_TENSOR_RANK = 8;

const KNOWN_DTYPES: ReadonlySet<string> = new Set([
  'FP16',
  'BF16',
  'FP32',
  'FP64',
  'INT8',
  'INT32',
  'INT64',
  'BOOL',
]);

const DTYPE_ALIASES: Readonly<Record<string, Dtype>> = {
  FP16: 'FP16',
  FLOAT16: 'FP16',
  HALF: 'FP16',
  BF16: 'BF16',
  BFLOAT16: 'BF16',
  FP32: 'FP32',
  FLOAT32: 'FP32',
  FLOAT: 'FP32',
  FP64: 'FP64',
  FLOAT64: 'FP64',
  DOUBLE: 'FP64',
  INT8: 'INT8',
  INT32: 'INT32',
  INT64: 'INT64',
  BOOL: 'BOOL',
};

export function normalizeDtype(raw: string | undefined, fallback: Dtype): Dtype {
  if (raw === undefined) {
    return fallback;
  }
  const mapped = DTYPE_ALIASES[raw.trim().toUpperCase()];
  if (mapped === undefined) {
    throw new Error(`Unsupported tensor dtype "${raw}" in frozen verification case`);
  }
  return mapped;
}

export function isFloatingDtype(dtype: Dtype): boolean {
  return dtype === 'FP16' || dtype === 'BF16' || dtype === 'FP32' || dtype === 'FP64';
}

export function classifyA5OperatorFamily(operatorName: string): A5OperatorFamily {
  const norm = operatorName.trim();
  if (/rms[-_]?norm/i.test(norm)) {
    return 'rmsnorm';
  }
  if (/mat[-_]?mul|gemm|bmm/i.test(norm)) {
    return 'matmul';
  }
  if (/layer[-_]?norm/i.test(norm)) {
    return 'layernorm';
  }
  if (/soft[-_]?max/i.test(norm)) {
    return 'softmax';
  }
  if (/flash[-_]?attention|sdpa|scaled[-_]?dot[-_]?product[-_]?attention|attention/i.test(norm)) {
    return 'flash_attention';
  }
  return 'generic';
}

function assertDeviceDtypeAndBytes(
  dtype: Dtype,
  shape: readonly number[],
  context: string,
): void {
  if (dtype === 'FP64') {
    throw new Error(
      `${context}: FP64 has no device ABI element width and is not allowed in a frozen device manifest (CPU golden may still compute in FP64)`,
    );
  }
  const elemBytes = abiElementBytes(dtype);
  if (elemBytes <= 0) {
    throw new Error(`${context}: dtype ${dtype} is not supported by the device ABI`);
  }
  let bytes = 1;
  for (const dim of shape) {
    bytes *= dim;
    if (!Number.isSafeInteger(bytes) || bytes > Number.MAX_SAFE_INTEGER / elemBytes) {
      throw new Error(`${context}: element/byte product overflows`);
    }
  }
  if (bytes * elemBytes > Number.MAX_SAFE_INTEGER || bytes * elemBytes > 2 ** 63 - 1) {
    throw new Error(`${context}: byte size exceeds the addressable buffer upper bound`);
  }
}

function assertShape(shape: readonly number[], context: string): number[] {
  if (!Array.isArray(shape) || shape.length === 0) {
    throw new Error(`${context}: tensor shape must be a non-empty array`);
  }
  if (shape.length > MAX_TENSOR_RANK) {
    throw new Error(
      `${context}: tensor rank ${shape.length} exceeds ABI v2 maximum of ${MAX_TENSOR_RANK}`,
    );
  }
  const normalized: number[] = [];
  let numel = 1;
  for (const dim of shape) {
    if (!Number.isInteger(dim) || dim <= 0) {
      throw new Error(`${context}: tensor dimensions must be positive integers, got ${dim}`);
    }
    numel *= dim;
    if (!Number.isSafeInteger(numel)) {
      throw new Error(`${context}: tensor element count overflows safe integer range`);
    }
    normalized.push(dim);
  }
  return normalized;
}

export function formatFromName(raw: string | undefined): TensorFormat {
  if (raw === undefined) {
    return 'ND';
  }
  const norm = raw.trim().toUpperCase();
  if (
    norm === 'ND' ||
    norm === 'NCHW' ||
    norm === 'NHWC' ||
    norm === 'NC1HWC0' ||
    norm === 'FRACTAL_NZ' ||
    norm === 'FRACTAL_Z'
  ) {
    return norm as TensorFormat;
  }
  throw new Error(`Unsupported tensor layout "${raw}" in frozen verification case`);
}

/**
 * ABI v2 device kernels implement only plain ND layouts. Non-ND filter/blocked formats
 * carry no stride information in the descriptor and must be rejected at admission.
 */
function assertNdFormat(format: TensorFormat, context: string): TensorFormat {
  if (format !== 'ND') {
    throw new Error(
      `${context}: tensor layout "${format}" is not implemented by the ABI v2 device kernels (ND only)`,
    );
  }
  return format;
}

function normalizeCategory(raw: TestCaseLike): CaseCategory {
  const explicit = String(raw.category ?? raw.kind ?? '').toLowerCase();
  if (explicit === 'normal' || explicit === 'boundary' || explicit === 'tail') {
    return explicit;
  }
  const label = [raw.caseId, raw.id, raw.description, ...(raw.tags ?? [])]
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
    .toLowerCase();
  if (/\btail\b|odd|non[-_]?divisible|unaligned|remainder/.test(label)) {
    return 'tail';
  }
  if (/\bboundary\b|edge|min|zero|small/.test(label)) {
    return 'boundary';
  }
  if (/\bnormal\b|primary|main|typical/.test(label)) {
    return 'normal';
  }
  return 'unknown';
}

function deriveOutputShape(
  family: A5OperatorFamily,
  inputs: readonly ManifestTensor[],
  outputIndex: number,
  contract: FrozenSpecContract,
): number[] {
  if (family === 'matmul' && inputs.length >= 2) {
    const a = inputs[0]!;
    const b = inputs[1]!;
    if (a.shape.length >= 2 && b.shape.length >= 2) {
      const batch = a.shape.slice(0, -2);
      return [...batch, a.shape[a.shape.length - 2]!, b.shape[b.shape.length - 1]!];
    }
  }
  if (family === 'flash_attention' && inputs.length >= 3) {
    return [...inputs[0]!.shape];
  }
  if (outputIndex === 0 && inputs.length > 0) {
    return [...inputs[0]!.shape];
  }
  return [...(contract.outputs[outputIndex]?.targetShapes[0] ?? contract.inputs[0]?.targetShapes[0] ?? [1])];
}

interface NamedTensorRecord {
  name?: string;
  shape?: number[];
  dtype?: string;
  layout?: string;
}

function buildNamedTensorMap(
  records: readonly NamedTensorRecord[],
  expectedNames: readonly string[],
  label: string,
  caseId: string,
): Map<string, NamedTensorRecord> {
  const map = new Map<string, NamedTensorRecord>();
  for (const record of records) {
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (name.length === 0) {
      throw new Error(`case "${caseId}" has a ${label} record without a name`);
    }
    if (!expectedNames.includes(name)) {
      throw new Error(`case "${caseId}" declares unknown ${label} tensor "${name}"`);
    }
    if (map.has(name)) {
      throw new Error(`case "${caseId}" declares duplicate ${label} tensor "${name}"`);
    }
    map.set(name, record);
  }
  for (const expected of expectedNames) {
    if (!map.has(expected)) {
      throw new Error(`case "${caseId}" is missing named ${label} tensor "${expected}"`);
    }
  }
  return map;
}

function wireInputShape(
  raw: TestCaseLike,
  index: number,
  name: string,
  family: A5OperatorFamily,
  baseShape: readonly number[] | undefined,
  named: Map<string, NamedTensorRecord> | undefined,
): number[] {
  const explicit = named?.get(name)?.shape;
  if (explicit !== undefined) {
    return explicit;
  }
  const byName = raw.inputShapes?.[name];
  if (byName !== undefined) {
    return byName;
  }
  const positional = raw.shapes?.[index];
  if (positional !== undefined) {
    return positional;
  }
  if (index === 0 && raw.shape !== undefined) {
    return raw.shape;
  }
  if (index > 0 && baseShape !== undefined) {
    // RmsNorm weight / LayerNorm gamma/beta legacy shorthand: one vector per channel.
    if (family === 'rmsnorm' || family === 'layernorm') {
      return [baseShape[baseShape.length - 1] ?? 1];
    }
    return [...baseShape];
  }
  return baseShape !== undefined ? [...baseShape] : [1];
}

function wireInputDtype(
  raw: TestCaseLike,
  index: number,
  name: string,
  fallback: Dtype,
  named: Map<string, NamedTensorRecord> | undefined,
): Dtype {
  const explicit = named?.get(name)?.dtype;
  if (explicit !== undefined) {
    return normalizeDtype(explicit, fallback);
  }
  const byName = Array.isArray(raw.inputDtypes) ? undefined : raw.inputDtypes?.[name];
  if (byName !== undefined) {
    return normalizeDtype(byName, fallback);
  }
  const positional = Array.isArray(raw.inputDtypes) ? raw.inputDtypes[index] : undefined;
  if (positional !== undefined) {
    return normalizeDtype(positional, fallback);
  }
  if (raw.dtypes?.[index] !== undefined) {
    return normalizeDtype(raw.dtypes[index], fallback);
  }
  if (raw.dtype !== undefined) {
    return normalizeDtype(raw.dtype, fallback);
  }
  return fallback;
}

function wireOutputShape(
  raw: TestCaseLike,
  index: number,
  name: string,
  derived: number[],
  named: Map<string, NamedTensorRecord> | undefined,
): number[] {
  const explicit = named?.get(name)?.shape;
  if (explicit !== undefined) {
    return explicit;
  }
  if (Array.isArray(raw.outputShapes)) {
    const positional = raw.outputShapes[index];
    if (positional !== undefined) {
      return positional;
    }
  }
  const byName = Array.isArray(raw.outputShapes) ? undefined : raw.outputShapes?.[name];
  if (byName !== undefined) {
    return byName;
  }
  return derived;
}

function wireOutputDtype(
  raw: TestCaseLike,
  index: number,
  name: string,
  fallback: Dtype,
  named: Map<string, NamedTensorRecord> | undefined,
): Dtype {
  const explicit = named?.get(name)?.dtype;
  if (explicit !== undefined) {
    return normalizeDtype(explicit, fallback);
  }
  const byName = Array.isArray(raw.outputDtypes) ? undefined : raw.outputDtypes?.[name];
  if (byName !== undefined) {
    return normalizeDtype(byName, fallback);
  }
  const positional = Array.isArray(raw.outputDtypes) ? raw.outputDtypes[index] : undefined;
  if (positional !== undefined) {
    return normalizeDtype(positional, fallback);
  }
  if (raw.dtype !== undefined && KNOWN_DTYPES.has(raw.dtype.trim().toUpperCase())) {
    return normalizeDtype(raw.dtype, fallback);
  }
  return fallback;
}

function extractRawCases(raw: unknown): { randomSeed: number; cases: TestCaseLike[] } {
  if (Array.isArray(raw)) {
    return { randomSeed: 2026, cases: raw as TestCaseLike[] };
  }
  if (typeof raw === 'object' && raw !== null) {
    const obj = raw as { randomSeed?: unknown; cases?: unknown };
    const randomSeed =
      typeof obj.randomSeed === 'number' && Number.isFinite(obj.randomSeed)
        ? Math.trunc(obj.randomSeed)
        : 2026;
    if (Array.isArray(obj.cases)) {
      return { randomSeed, cases: obj.cases as TestCaseLike[] };
    }
  }
  return { randomSeed: 2026, cases: [] };
}

/**
 * Normalize frozen test-case records (legacy `inputShapes`/`dtype` and newer named
 * input/output records) into a single explicit versioned manifest.
 */
export function buildCaseManifest(raw: unknown, contract: FrozenSpecContract): CaseManifest {
  const { randomSeed, cases: rawCases } = extractRawCases(raw);
  const family = classifyA5OperatorFamily(contract.operatorName);
  const seen = new Set<string>();
  const cases: ManifestCase[] = [];

  rawCases.forEach((rawCase, index) => {
    const record: TestCaseLike =
      typeof rawCase === 'object' && rawCase !== null ? (rawCase as TestCaseLike) : {};
    const caseId = String(record.caseId ?? record.id ?? `case_${index}`);
    if (seen.has(caseId)) {
      throw new Error(`Duplicate frozen test caseId "${caseId}"`);
    }
    seen.add(caseId);

    const baseShape = record.shape ?? record.shapes?.[0] ?? contract.inputs[0]?.targetShapes[0];
    const namedInputs =
      record.inputs !== undefined
        ? buildNamedTensorMap(
            record.inputs,
            contract.inputs.map((i) => i.name),
            'input',
            caseId,
          )
        : undefined;
    const namedOutputs =
      record.outputs !== undefined
        ? buildNamedTensorMap(
            record.outputs,
            contract.outputs.map((o) => o.name),
            'output',
            caseId,
          )
        : undefined;

    const inputs: ManifestTensor[] = contract.inputs.map((inputSpec, inputIndex) => {
      const name = inputSpec.name;
      const shape = assertShape(
        wireInputShape(record, inputIndex, name, family, baseShape, namedInputs),
        `case "${caseId}" input "${name}"`,
      );
      const dtype = wireInputDtype(record, inputIndex, name, inputSpec.dtype, namedInputs);
      assertDeviceDtypeAndBytes(dtype, shape, `case "${caseId}" input "${name}"`);
      return {
        name,
        shape,
        dtype,
        format: assertNdFormat(
          formatFromName(namedInputs?.get(name)?.layout ?? inputSpec.format),
          `case "${caseId}" input "${name}"`,
        ),
      };
    });

    const outputs: ManifestTensor[] = contract.outputs.map((outputSpec, outputIndex) => {
      const name = outputSpec.name;
      const derived = deriveOutputShape(family, inputs, outputIndex, contract);
      const shape = assertShape(
        wireOutputShape(record, outputIndex, name, derived, namedOutputs),
        `case "${caseId}" output "${name}"`,
      );
      const dtype = wireOutputDtype(record, outputIndex, name, outputSpec.dtype, namedOutputs);
      assertDeviceDtypeAndBytes(dtype, shape, `case "${caseId}" output "${name}"`);
      return {
        name,
        shape,
        dtype,
        format: assertNdFormat(
          formatFromName(namedOutputs?.get(name)?.layout ?? outputSpec.format),
          `case "${caseId}" output "${name}"`,
        ),
      };
    });

    const seed =
      typeof record.seed === 'number' && Number.isFinite(record.seed)
        ? Math.trunc(record.seed)
        : randomSeed + index + 1;

    let valueRange: [number, number] | undefined;
    if (
      Array.isArray(record.valueRange) &&
      record.valueRange.length === 2 &&
      Number.isFinite(record.valueRange[0]) &&
      Number.isFinite(record.valueRange[1])
    ) {
      if (record.valueRange[0] > record.valueRange[1]) {
        throw new Error(`case "${caseId}" has inverted valueRange`);
      }
      valueRange = [record.valueRange[0], record.valueRange[1]];
    }

    cases.push({
      caseId,
      category: normalizeCategory(record),
      seed,
      distribution: record.distribution ?? 'uniform',
      ...(valueRange !== undefined ? { valueRange } : {}),
      // Merge contract defaults with per-case overrides once, so every driver (Python
      // accuracy, Python benchmark, C++ bench_main) receives the same full attrs object.
      attrs: { ...(contract.attributes ?? {}), ...(record.attributesOverride ?? {}) },
      inputs,
      outputs,
    });
  });

  if (cases.length === 0) {
    throw new Error(
      `Frozen verification cases for operator "${contract.operatorName}" are empty; refusing to build a manifest`,
    );
  }

  const primary = cases.find((c) => c.category === 'normal') ?? cases[0]!;
  const boundary = cases.find((c) => c.category === 'boundary');
  const tail = cases.find((c) => c.category === 'tail');

  return {
    schemaVersion: '1.0',
    family,
    randomSeed,
    primaryCaseId: primary.caseId,
    ...(boundary !== undefined ? { boundaryCaseId: boundary.caseId } : {}),
    ...(tail !== undefined ? { tailCaseId: tail.caseId } : {}),
    cases,
  };
}

/**
 * Deterministically pick primary / boundary / tail case IDs from a raw case list.
 * Boundary and tail are evaluated independently per case so a case carrying both
 * labels satisfies both requests (fixes the previous `else if` class-collapse bug).
 */
export function selectSanitizerCaseIds(rawTestCasesJson: unknown): string[] {
  const { cases } = extractRawCases(rawTestCasesJson);
  if (cases.length === 0) {
    return [];
  }

  const getId = (tc: TestCaseLike, idx: number): string => String(tc.caseId ?? tc.id ?? `case_${idx}`);
  const labelOf = (tc: TestCaseLike, id: string): string =>
    [id, tc.category ?? '', tc.kind ?? '', tc.description ?? '', ...(tc.tags ?? [])]
      .join(' ')
      .toLowerCase();

  const selected: string[] = [getId(cases[0]!, 0)];
  const selectedSet = new Set<string>(selected);

  const boundaryIndex = cases.findIndex(
    (tc, idx) => idx > 0 && /\bboundary\b|edge|min|zero|small/.test(labelOf(tc, getId(tc, idx))),
  );
  const tailIndex = cases.findIndex(
    (tc, idx) =>
      idx > 0 &&
      /\btail\b|odd|non[-_]?divisible|unaligned|remainder/.test(labelOf(tc, getId(tc, idx))),
  );

  for (const idx of [boundaryIndex, tailIndex]) {
    if (idx >= 0) {
      const id = getId(cases[idx]!, idx);
      if (!selectedSet.has(id)) {
        selected.push(id);
        selectedSet.add(id);
      }
    }
  }

  if (selected.length < 3) {
    for (let i = 1; i < cases.length && selected.length < 3; i += 1) {
      const id = getId(cases[i]!, i);
      if (!selectedSet.has(id)) {
        selected.push(id);
        selectedSet.add(id);
      }
    }
  }

  return selected;
}

/**
 * Explicit case request: every requested ID must exist, otherwise the call fails
 * instead of silently falling back to a default case.
 */
export function resolveRequestedCaseIds(manifest: CaseManifest, requested: readonly string[]): string[] {
  const known = new Set(manifest.cases.map((c) => c.caseId));
  const missing = requested.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new Error(
      `Requested verification case ID(s) [${missing.join(', ')}] are not present in the frozen case manifest`,
    );
  }
  if (requested.length === 0) {
    throw new Error('Requested verification case ID list is empty');
  }
  return [...requested];
}

/**
 * Deterministic subset selection used by rung1 smoke verifies.
 */
export function selectSmokeCases(manifest: CaseManifest, maxCases: number): ManifestCase[] {
  const limit = Math.max(1, Math.trunc(maxCases));
  if (manifest.cases.length <= limit) {
    return [...manifest.cases];
  }
  const selected: ManifestCase[] = [];
  const push = (caseEntry: ManifestCase | undefined): void => {
    if (caseEntry && !selected.includes(caseEntry) && selected.length < limit) {
      selected.push(caseEntry);
    }
  };
  push(manifest.cases.find((c) => c.caseId === manifest.primaryCaseId));
  push(manifest.cases.find((c) => c.caseId === manifest.tailCaseId));
  push(manifest.cases.find((c) => c.caseId === manifest.boundaryCaseId));
  for (const caseEntry of manifest.cases) {
    if (selected.length >= limit) {
      break;
    }
    push(caseEntry);
  }
  return selected.slice(0, limit);
}

/**
 * Fail closed when a frozen verifier reports an executed case set that does not exactly
 * equal the manifest case set (no empty, missing, duplicate or unexpected IDs).
 */
export function diffExecutedCaseIds(
  expectedCaseIds: readonly string[],
  executedCaseIds: readonly string[],
): { ok: boolean; missing: string[]; unexpected: string[]; duplicates: string[] } {
  const expected = new Set(expectedCaseIds);
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const id of executedCaseIds) {
    if (seen.has(id)) {
      duplicates.push(id);
    }
    seen.add(id);
  }
  const missing = expectedCaseIds.filter((id) => !seen.has(id));
  const unexpected = executedCaseIds.filter((id) => !expected.has(id));
  return {
    ok:
      executedCaseIds.length > 0 &&
      missing.length === 0 &&
      unexpected.length === 0 &&
      duplicates.length === 0,
    missing,
    unexpected,
    duplicates,
  };
}
