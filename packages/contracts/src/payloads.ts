import { z } from 'zod';
import {
  AccuracyPolicySchema,
  FailureClassSchema,
  FidelityRungSchema,
  ProfilingBottleneckSummarySchema,
  TensorSpecSchema,
  TriageActionSchema,
  VerificationEvidenceSchema,
} from './metrics.js';
import { RagKnowledgeSnippetSchema } from './rag.js';
import { DeliveryModeSchema } from './states.js';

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
  schemaVersion: z.literal('1.0'),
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
});

export type FrozenSpecContract = z.infer<typeof FrozenSpecContractSchema>;

export const TaskBriefLoopKindSchema = z.enum([
  'initial_impl',
  'inner_tuning',
  'outer_refactor',
  'rework_fix',
]);

export type TaskBriefLoopKind = z.infer<typeof TaskBriefLoopKindSchema>;

export const ArchitecturePlanSchema = z.object({
  tilingStrategy: z.string().min(1),
  ubLayoutAndReuse: z.string().min(1),
  pipelineStages: z.string().min(1),
  syncStrategy: z.string().min(1),
  computeInstructions: z.string().min(1),
});

export type ArchitecturePlan = z.infer<typeof ArchitecturePlanSchema>;

/**
 * Payload 2: Stage 2 Leader -> isolated Subagent task dispatch brief.
 */
export const TaskBriefSchema = z.object({
  briefId: z.string().min(1),
  branchId: z.string().min(1),
  baseCandidateRef: z.string().min(1).optional(),
  loopKind: TaskBriefLoopKindSchema,
  objective: z.string().min(1),
  architecturePlan: ArchitecturePlanSchema.optional(),
  ragSnippets: z.array(RagKnowledgeSnippetSchema),
  constraints: z.array(z.string()),
  maxLocalEvalBudget: z.number().int().positive(),
});

export type TaskBrief = z.infer<typeof TaskBriefSchema>;

export const RunSummaryOutcomeSchema = z.enum([
  'promoted',
  'reverted_accuracy_fail',
  'reverted_perf_regression',
  'build_failed',
  'budget_reached',
  'tool_error',
]);

export type RunSummaryOutcome = z.infer<typeof RunSummaryOutcomeSchema>;

export const RunSummaryMetricsSchema = z.object({
  accuracyPassed: z.boolean(),
  sanitizerZeroError: z.boolean(),
  medianLatencyUs: z.number().positive().optional(),
  speedupVsBase: z.number().positive().optional(),
  gainVsFirst: z.number().positive().optional(),
  etaHw: z.number().nonnegative().optional(),
});

export type RunSummaryMetrics = z.infer<typeof RunSummaryMetricsSchema>;

export const RunSummaryAntiPatternSchema = z.object({
  symptom: z.string().min(1),
  attemptedChange: z.string().min(1),
  rootCause: z.string().min(1),
  failureClass: FailureClassSchema.optional(),
  remediation: z.string().optional(),
});

export type RunSummaryAntiPattern = z.infer<typeof RunSummaryAntiPatternSchema>;

export const RunSummaryToolFailureSchema = z.object({
  phase: z.enum(['build', 'verify', 'profile']),
  reason: z.string().min(1),
});

export type RunSummaryToolFailure = z.infer<typeof RunSummaryToolFailureSchema>;

/**
 * Payload 3: Stage 2 Subagent -> Leader distilled run summary (keeps raw logs out of Leader context).
 */
export const RunSummarySchema = z.object({
  briefId: z.string().min(1),
  dispatchId: z.string().min(1),
  branchId: z.string().min(1),
  outcome: RunSummaryOutcomeSchema,
  candidateRef: z.string().min(1).optional(),
  changeSummary: z.string().min(1),
  metrics: RunSummaryMetricsSchema.optional(),
  profilingFeatures: ProfilingBottleneckSummarySchema.optional(),
  antiPatternLearned: RunSummaryAntiPatternSchema.optional(),
  failureClass: FailureClassSchema.optional(),
  triageAction: TriageActionSchema.optional(),
  toolFailure: RunSummaryToolFailureSchema.optional(),
  achievedRung: FidelityRungSchema.optional(),
  evalsConsumed: z.number().int().nonnegative(),
  rawLogRef: z.string().min(1),
});

export type RunSummary = z.infer<typeof RunSummarySchema>;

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

export const SemanticAuditFindingsSchema = z.object({
  verdict: z.enum(['pass', 'reject']),
  violations: z.array(SemanticViolationSchema),
});

export type SemanticAuditFindings = z.infer<typeof SemanticAuditFindingsSchema>;

export const DeterministicFindingsSchema = z.object({
  buildErrorSummary: z.string().optional(),
  failedTestCaseIds: z.array(z.string()).optional(),
  maxRelError: z.number().nonnegative().optional(),
  maxAbsError: z.number().nonnegative().optional(),
  rmse: z.number().nonnegative().optional(),
  errorBalance: z.number().optional(),
  sanitizerIssues: z.array(z.string()).optional(),
  measuredLatencyUs: z.number().positive().optional(),
});

export type DeterministicFindings = z.infer<typeof DeterministicFindingsSchema>;

/**
 * Payload 4: Stage 3 -> Stage 2 structured rejection diagnostic for rework.
 */
export const RejectionDiagnosticSchema = z.object({
  attempt: z.number().int().positive(),
  candidateRef: z.string().min(1),
  failedGates: z.array(RejectionGateSchema).min(1),
  deterministicFindings: DeterministicFindingsSchema,
  semanticAuditFindings: SemanticAuditFindingsSchema.optional(),
  verificationEvidence: VerificationEvidenceSchema.optional(),
  rawReportRef: z.string().min(1),
});

export type RejectionDiagnostic = z.infer<typeof RejectionDiagnosticSchema>;
