import { z } from 'zod';
import { AccuracyPolicySchema, TensorSpecSchema } from './metrics.js';
import { DeliveryModeSchema } from './states.js';
import { ExecutionPlanSchema } from './kernel-language.js';

export const TheoreticalCostSchema = z.object({
  ops: z.number().nonnegative(),
  minBytes: z.number().positive(),
  dominantUnit: z.enum(['cube', 'vector']),
});

export type TheoreticalCost = z.infer<typeof TheoreticalCostSchema>;

export const FrozenFilesManifestSchema = z.object({
  goldenScriptRelPath: z.string().min(1),
  testCasesRelPath: z.string().min(1),
  manifestSha256: z.string().min(1),
});

export type FrozenFilesManifest = z.infer<typeof FrozenFilesManifestSchema>;

/**
 * Payload 1: Stage 1 -> read-only frozen/ directory -> Stage 2 & Stage 3.
 */
export const FrozenSpecContractSchema = z.object({
  schemaVersion: z.enum(['1.0', '1.1']).default('1.0'),
  taskId: z.string().min(1),
  operatorName: z.string().min(1),
  operatorCategory: z.string().min(1).optional(),
  mathSpec: z.string().min(1),
  inputs: z.array(TensorSpecSchema).min(1),
  outputs: z.array(TensorSpecSchema).min(1),
  attributes: z.record(z.unknown()),
  theoreticalCost: TheoreticalCostSchema,
  accuracyPolicy: AccuracyPolicySchema,
  deliveryMode: DeliveryModeSchema,
  frozenFiles: FrozenFilesManifestSchema,
  /** Resolved by the orchestrator at freeze time; never authored by the Stage 1 model. */
  executionPlan: ExecutionPlanSchema.optional(),
});

export type FrozenSpecContract = z.infer<typeof FrozenSpecContractSchema>;

export const RejectionGateSchema = z.enum([
  'clean_build',
  'double_golden',
  'ms_sanitizer',
  'profiling',
  'verification_evidence',
  'semantic_audit',
  'perf_target',
]);

export type RejectionGate = z.infer<typeof RejectionGateSchema>;

export const SemanticViolationRuleSchema = z.enum([
  'high_level_api_bypass',
  'input_hardcoding',
  'tiling_spec_mismatch',
  'other',
]);

export type SemanticViolationRule = z.infer<typeof SemanticViolationRuleSchema>;

export const SemanticViolationSchema = z.object({
  rule: SemanticViolationRuleSchema,
  file: z.string().min(1),
  lineRange: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
  explanation: z.string().min(1),
});

export type SemanticViolation = z.infer<typeof SemanticViolationSchema>;

export const SemanticAuditVerdictSchema = z.object({
  verdict: z.enum(['pass', 'reject']),
  violations: z.array(SemanticViolationSchema),
  summary: z.string().min(1),
  checkedFiles: z.array(z.string().min(1)).optional(),
});

export type SemanticAuditVerdict = z.infer<typeof SemanticAuditVerdictSchema>;
