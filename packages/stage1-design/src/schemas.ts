import { z } from 'zod';
import {
  AccuracyPolicySchema,
  DeliveryModeSchema,
  DtypeSchema,
  TensorFormatSchema,
  TensorShapeSchema,
  TensorSpecSchema,
  TheoreticalCostSchema,
} from '@multiops/contracts';

/**
 * Category of a Stage 1 operator verification test case.
 * - `normal`: standard aligned dimensions and typical value distributions
 * - `boundary`: minimal/unit/degenerate or extreme-value boundary shapes
 * - `tail`: non-divisible dimensions (e.g. non-multiple of 16/32B or UB block size)
 */
export const TestCaseCategorySchema = z.enum(['normal', 'boundary', 'tail']);

export type TestCaseCategory = z.infer<typeof TestCaseCategorySchema>;

/**
 * Explicit per-tensor record for a frozen verification case. Preserves shape, dtype,
 * layout and per-tensor attributes so draft parsing never silently drops them.
 */
export const Stage1CaseTensorSchema = z.object({
  name: z.string().min(1),
  shape: TensorShapeSchema,
  dtype: DtypeSchema.optional(),
  layout: TensorFormatSchema.optional(),
  attrs: z.record(z.unknown()).optional(),
});

export type Stage1CaseTensor = z.infer<typeof Stage1CaseTensorSchema>;

/**
 * Single deterministic test case specification persisted into `test_cases.json`.
 *
 * Legacy `inputShapes` + default dtype remain accepted; new named `inputs`/`outputs`
 * records and `inputDtypes`/`outputDtypes`/`outputShapes` maps are preserved verbatim.
 */
export const Stage1TestCaseSchema = z
  .object({
    caseId: z.string().min(1),
    category: TestCaseCategorySchema,
    description: z.string().min(1).optional(),
    inputShapes: z.record(TensorShapeSchema).optional(),
    outputShapes: z.record(TensorShapeSchema).optional(),
    inputDtypes: z.record(DtypeSchema).optional(),
    outputDtypes: z.record(DtypeSchema).optional(),
    inputs: z.array(Stage1CaseTensorSchema).optional(),
    outputs: z.array(Stage1CaseTensorSchema).optional(),
    distribution: z.string().min(1).default('uniform'),
    seed: z.number().int().nonnegative().optional(),
    valueRange: z.tuple([z.number(), z.number()]).optional(),
    attributesOverride: z.record(z.unknown()).optional(),
  })
  .refine(
    (tc) =>
      (tc.inputShapes !== undefined && Object.keys(tc.inputShapes).length > 0) ||
      (tc.inputs !== undefined && tc.inputs.length > 0),
    {
      message: 'test case must specify inputShapes or inputs with at least one tensor',
    },
  );

export type Stage1TestCase = z.infer<typeof Stage1TestCaseSchema>;

/**
 * Complete Stage 1 test suite containing global random seed and categorized cases.
 */
export const Stage1TestCasesSchema = z.object({
  randomSeed: z.number().int().nonnegative(),
  cases: z.array(Stage1TestCaseSchema).min(1),
});

export type Stage1TestCases = z.infer<typeof Stage1TestCasesSchema>;

/**
 * Stage 1 operator specification draft prior to read-only directory freezing.
 */
export const SpecContractDraftSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  taskId: z.string().min(1).optional(),
  operatorName: z.string().min(1),
  operatorCategory: z.string().min(1).optional(),
  mathSpec: z.string().min(1),
  inputs: z.array(TensorSpecSchema).min(1),
  outputs: z.array(TensorSpecSchema).min(1),
  attributes: z.record(z.unknown()).default({}),
  theoreticalCost: TheoreticalCostSchema,
  accuracyPolicy: AccuracyPolicySchema,
  deliveryMode: DeliveryModeSchema.optional(),
});

export type SpecContractDraft = z.infer<typeof SpecContractDraftSchema>;

/**
 * Complete Stage 1 Design Agent (Agent1) structured output draft.
 */
export const Stage1DesignDraftSchema = z.object({
  specContract: SpecContractDraftSchema,
  goldenScriptContent: z.string().min(1),
  testCases: Stage1TestCasesSchema,
  rationale: z.string().min(1),
});

export type Stage1DesignDraft = z.infer<typeof Stage1DesignDraftSchema>;

/**
 * Desktop review Batch annotation targeting a Stage 1 draft artifact or field.
 */
export const Stage1BatchAnnotationSchema = z.object({
  target: z.string().min(1),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
  comment: z.string().min(1),
});

export type Stage1BatchAnnotation = z.infer<typeof Stage1BatchAnnotationSchema>;

/**
 * Structured human revision feedback combining overall instruction with Batch annotations.
 */
export const Stage1HumanFeedbackSchema = z.object({
  instruction: z.string().min(1),
  annotations: z.array(Stage1BatchAnnotationSchema).optional(),
});

export type Stage1HumanFeedback = z.infer<typeof Stage1HumanFeedbackSchema>;

/**
 * Human confirmation overrides merged into the draft immediately before freezing.
 */
export const Stage1ConfirmOverridesSchema = z.object({
  taskId: z.string().min(1).optional(),
  operatorCategory: z.string().min(1).optional(),
  mathSpec: z.string().min(1).optional(),
  inputs: z.array(TensorSpecSchema).min(1).optional(),
  outputs: z.array(TensorSpecSchema).min(1).optional(),
  attributes: z.record(z.unknown()).optional(),
  theoreticalCost: TheoreticalCostSchema.partial().optional(),
  accuracyPolicy: AccuracyPolicySchema.partial().optional(),
  deliveryMode: DeliveryModeSchema.optional(),
  goldenScriptContent: z.string().min(1).optional(),
  testCases: Stage1TestCasesSchema.optional(),
  goldenScriptRelPath: z.string().min(1).optional(),
  testCasesRelPath: z.string().min(1).optional(),
});

export type Stage1ConfirmOverrides = z.infer<typeof Stage1ConfirmOverridesSchema>;
