import { Stage1DesignDraftSchema, type Stage1DesignDraft } from './schemas.js';

const DTYPE_BYTES: Readonly<Record<string, number>> = {
  FP16: 2,
  BF16: 2,
  FP32: 4,
  INT8: 1,
  INT32: 4,
  INT64: 8,
  BOOL: 1,
};

/**
 * Re-run the device ABI admission rules before the spec is frozen, so an invalid case
 * (FP64, rank > 8, non-positive dimension, overflowing buffer) fails Stage 1 instead of
 * reaching a runner later.
 */
export function validateDeviceCaseAdmission(draft: Stage1DesignDraft): string[] {
  const errors: string[] = [];
  const check = (label: string, dtype: string, shape: readonly number[] | undefined): void => {
    const upper = dtype.toUpperCase();
    if (upper === 'FP64') {
      errors.push(`${label}: FP64 has no device ABI element width`);
      return;
    }
    const elemBytes = DTYPE_BYTES[upper];
    if (elemBytes === undefined) {
      errors.push(`${label}: unsupported device dtype ${dtype}`);
      return;
    }
    if (shape === undefined) {
      return;
    }
    if (shape.length === 0 || shape.length > 8) {
      errors.push(`${label}: rank ${shape.length} is outside 1..8`);
      return;
    }
    let numel = 1;
    for (const dim of shape) {
      if (!Number.isInteger(dim) || dim <= 0) {
        errors.push(`${label}: dimensions must be positive integers`);
        return;
      }
      numel *= dim;
      if (!Number.isSafeInteger(numel)) {
        errors.push(`${label}: element count overflows`);
        return;
      }
    }
    if (numel * elemBytes > Number.MAX_SAFE_INTEGER || numel * elemBytes > 2 ** 63 - 1) {
      errors.push(`${label}: byte size exceeds the device buffer upper bound`);
    }
  };

  for (const testCase of draft.testCases.cases) {
    for (const input of draft.specContract.inputs) {
      const named = testCase.inputs?.find((t) => t.name === input.name);
      const shape = named?.shape ?? testCase.inputShapes?.[input.name] ?? input.targetShapes[0];
      const dtype =
        named?.dtype ?? testCase.inputDtypes?.[input.name] ?? input.dtype;
      if (named?.layout !== undefined && named.layout !== 'ND') {
        errors.push(`case "${testCase.caseId}" input "${input.name}": layout ${named.layout} is not ND`);
      }
      check(`case "${testCase.caseId}" input "${input.name}"`, dtype, shape);
    }
    for (const output of draft.specContract.outputs) {
      const named = testCase.outputs?.find((t) => t.name === output.name);
      const shape =
        named?.shape ?? testCase.outputShapes?.[output.name] ?? output.targetShapes[0];
      const dtype =
        named?.dtype ?? testCase.outputDtypes?.[output.name] ?? output.dtype;
      check(`case "${testCase.caseId}" output "${output.name}"`, dtype, shape);
    }
  }
  return errors;
}

/**
 * Required Python function names in `golden_reference.py` representing the
 * high-precision golden reference (G) and same-precision baseline (B).
 */
export const DOUBLE_GOLDEN_SIGNATURES = ['compute_golden', 'compute_baseline'] as const;

export interface DesignValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  draft?: Stage1DesignDraft;
}

/**
 * Thrown when a Stage 1 design draft fails deterministic validation after
 * exhausting auto-repair rounds or prior to freezing.
 */
export class Stage1ValidationError extends Error {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];

  constructor(
    errors: readonly string[],
    warnings: readonly string[] = [],
    message?: string,
  ) {
    super(
      message ??
        `Stage 1 design draft validation failed (${errors.length} error(s)): ${errors.join('; ')}`,
    );
    this.name = 'Stage1ValidationError';
    this.errors = errors;
    this.warnings = warnings;
  }
}

function hasPythonFunctionDef(script: string, fnName: string): boolean {
  const pattern = new RegExp(`^\\s*def\\s+${fnName}\\s*\\(`, 'm');
  return pattern.test(script);
}

/**
 * Deterministically validate a Stage 1 design draft for schema conformance,
 * positive Roofline static cost bounds, test case coverage (normal + boundary/tail),
 * and double-golden Python reference function signatures.
 */
export function validateDesignDraft(draft: unknown): DesignValidationResult {
  const parsed = Stage1DesignDraftSchema.safeParse(draft);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((issue) =>
      issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
    );
    return {
      ok: false,
      errors,
      warnings: [],
    };
  }

  const validDraft = parsed.data;
  const errors: string[] = [];
  const warnings: string[] = [];

  // 1. Theoretical Roofline static cost bounds
  const { ops, minBytes } = validDraft.specContract.theoreticalCost;
  if (!Number.isFinite(ops) || ops <= 0) {
    errors.push(`specContract.theoreticalCost.ops must be > 0 for Roofline calculation, got ${ops}`);
  }
  if (!Number.isFinite(minBytes) || minBytes <= 0) {
    errors.push(
      `specContract.theoreticalCost.minBytes must be > 0 for Roofline calculation, got ${minBytes}`,
    );
  }

  // 2. Test case completeness: >= 1 normal AND >= 1 boundary or tail
  let normalCount = 0;
  let boundaryCount = 0;
  let tailCount = 0;
  const seenCaseIds = new Set<string>();
  const declaredInputNames = validDraft.specContract.inputs.map((inp) => inp.name);

  for (const testCase of validDraft.testCases.cases) {
    if (seenCaseIds.has(testCase.caseId)) {
      errors.push(`Duplicate test caseId "${testCase.caseId}" in testCases.cases`);
    } else {
      seenCaseIds.add(testCase.caseId);
    }

    if (testCase.category === 'normal') {
      normalCount += 1;
    } else if (testCase.category === 'boundary') {
      boundaryCount += 1;
    } else if (testCase.category === 'tail') {
      tailCount += 1;
    }

    const declaredShapeNames = new Set<string>([
      ...(testCase.inputs?.map((t) => t.name) ?? []),
      ...Object.keys(testCase.inputShapes ?? {}),
    ]);
    for (const inputName of declaredInputNames) {
      if (!declaredShapeNames.has(inputName)) {
        errors.push(
          `Test case "${testCase.caseId}" is missing a shape entry for declared input "${inputName}"`,
        );
      }
    }

    if (
      testCase.valueRange !== undefined &&
      testCase.valueRange[0] > testCase.valueRange[1]
    ) {
      errors.push(
        `Test case "${testCase.caseId}" has invalid valueRange [${testCase.valueRange[0]}, ${testCase.valueRange[1]}]`,
      );
    }

    // Explicit output records must match the frozen contract arity exactly.
    const explicitOutputs =
      testCase.outputs !== undefined
        ? testCase.outputs
        : testCase.outputShapes !== undefined
          ? Object.entries(testCase.outputShapes).map(([name, shape]) => ({ name, shape }))
          : undefined;
    if (explicitOutputs !== undefined) {
      if (explicitOutputs.length !== validDraft.specContract.outputs.length) {
        errors.push(
          `Test case "${testCase.caseId}" declares ${explicitOutputs.length} output tensor(s) but the contract has ${validDraft.specContract.outputs.length}`,
        );
      }
      const declaredOutputNames = validDraft.specContract.outputs.map((o) => o.name);
      for (const output of explicitOutputs) {
        if (!declaredOutputNames.includes(output.name)) {
          errors.push(
            `Test case "${testCase.caseId}" declares unknown output tensor "${output.name}"`,
          );
        }
      }
    }
  }

  if (normalCount < 1) {
    errors.push("testCases.cases must include at least one 'normal' test case");
  }
  if (boundaryCount + tailCount < 1) {
    errors.push(
      "testCases.cases must include at least one 'boundary' or 'tail' (non-divisible tail) test case",
    );
  } else if (tailCount === 0) {
    warnings.push(
      "testCases.cases has no explicit 'tail' (non-divisible) test case; consider adding one to verify tail-block handling",
    );
  }

  // 3. Double-golden Python reference script checks
  const trimmedScript = validDraft.goldenScriptContent.trim();
  if (trimmedScript.length === 0) {
    errors.push('goldenScriptContent must be non-empty');
  } else {
    for (const fnName of DOUBLE_GOLDEN_SIGNATURES) {
      if (!hasPythonFunctionDef(trimmedScript, fnName)) {
        errors.push(
          `goldenScriptContent must define double-golden signature "def ${fnName}(...)"`,
        );
      }
    }
    if (!/\b(torch|numpy|np)\b/.test(trimmedScript)) {
      warnings.push(
        'goldenScriptContent does not reference torch or numpy; verify it executes standalone in Python',
      );
    }
  }

  if (validDraft.rationale.trim().length === 0) {
    errors.push('rationale must be non-empty');
  }

  const ok = errors.length === 0;
  return {
    ok,
    errors,
    warnings,
    ...(ok ? { draft: validDraft } : {}),
  };
}
