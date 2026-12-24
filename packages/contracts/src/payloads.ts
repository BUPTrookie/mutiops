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
import { ExecutionPlanSchema } from './kernel-language.js';
import { BaselineBenchmarkResultSchema } from './baselines.js';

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
  /** Concise direct message from Leader to Student; also delivered via collaboration artifact. */
  leaderMessage: z.string().min(1).optional(),
  /** Detailed design/architecture document authored by Leader for Student. */
  designDocument: z.string().min(1).optional(),
  /** Durable dispatch artifact path persisted by the host. */
  leaderArtifactPath: z.string().min(1).optional(),
  ragSnippets: z.array(RagKnowledgeSnippetSchema),
  constraints: z.array(z.string()),
  maxLocalEvalBudget: z.number().int().positive(),
});

export type TaskBrief = z.infer<typeof TaskBriefSchema>;

/** Who must answer a Student question and how long the slot stays parked. */
export const StudentQuestionTargetSchema = z.enum(['leader', 'human']);
export type StudentQuestionTarget = z.infer<typeof StudentQuestionTargetSchema>;

/**
 * Structured blocking question a Student asks instead of finishing its turn.
 * `options` are suggestions only — the answer is free text.
 */
export const StudentQuestionPayloadSchema = z
  .object({
    question: z.string().min(1).max(8000),
    target: StudentQuestionTargetSchema.default('leader'),
    options: z.array(z.string().min(1).max(600)).max(12).optional(),
    /** Why the Student is blocked; kept short so it can be injected into a prompt. */
    context: z.string().min(1).max(4000).optional(),
    /** Recommended next action the Student would take if unanswered. */
    suggestedNextStep: z.string().min(1).max(2000).optional(),
  })
  .strict();

export type StudentQuestionPayload = z.infer<typeof StudentQuestionPayloadSchema>;

/**
 * Structured final report returned by the Stage 2 Student harness.
 * `leaderReport` is the concise direct report shown to Leader; detailed fields
 * are preserved in the durable Student report artifact.
 *
 * `needsInput`/`question` (阶段3) turn the same report into a blocking interaction:
 * the host parks the dispatch instead of settling it as a normal success.
 */
export const StudentStructuredReportSchema = z
  .object({
    status: z.string().optional(),
    changeSummary: z.string().optional(),
    leaderReport: z.string().optional(),
    filesChanged: z.array(z.string()).optional(),
    designDecisions: z.array(z.string()).optional(),
    verificationNotes: z.string().optional(),
    openIssues: z.array(z.string()).optional(),
    nextStep: z.string().optional(),
    needsInput: z.boolean().optional(),
    question: StudentQuestionPayloadSchema.optional(),
  })
  .passthrough();

export type StudentStructuredReport = z.infer<typeof StudentStructuredReportSchema>;

/** True when a parsed Student report asks for input and may block its dispatch. */
export function studentReportRequestsInput(
  report: StudentStructuredReport | undefined,
): StudentQuestionPayload | undefined {
  if (report === undefined) return undefined;
  const question = report.question;
  const flagged =
    report.needsInput === true ||
    (typeof report.status === 'string' &&
      ['needs_input', 'needsInput', 'waiting_input'].includes(report.status.trim()));
  if (question === undefined) {
    if (!flagged) return undefined;
    // Legacy/partial shapes: `openIssues`/`nextStep` carry the ask, so fall back to
    // whatever text is available rather than dropping the interaction.
    const fallback =
      (typeof report.nextStep === 'string' && report.nextStep.trim().length > 0
        ? report.nextStep.trim()
        : undefined) ??
      (Array.isArray(report.openIssues) && report.openIssues.length > 0
        ? String(report.openIssues[0])
        : undefined) ??
      (typeof report.leaderReport === 'string' && report.leaderReport.trim().length > 0
        ? report.leaderReport.trim()
        : undefined);
    if (fallback === undefined) return undefined;
    const parsed = StudentQuestionPayloadSchema.safeParse({
      question: fallback.slice(0, 8000),
      target: 'leader',
    });
    return parsed.success ? parsed.data : undefined;
  }
  const parsed = StudentQuestionPayloadSchema.safeParse(question);
  if (!parsed.success) return undefined;
  if (!flagged && parsed.data.target !== 'human') {
    // A question without the blocking flag is advisory (report body) unless it is
    // explicitly escalated to the human.
    return undefined;
  }
  return parsed.data;
}

/**
 * Payload 3 (阶段3): the durable answer to a Student `question`.
 *
 * The answer is authored by the host on behalf of the Leader or the human, so it
 * always carries the identity of the interaction it closes; the mailbox uses
 * `questionMessageId` to keep replay of the same answer idempotent.
 */
export const QuestionAnswerPayloadSchema = z
  .object({
    questionMessageId: z.string().min(1),
    answer: z.string().min(1).max(16000),
    answeredBy: z.enum(['leader', 'human', 'host']),
    /** Set when the answer closes a `human_assistance` gate. */
    gateId: z.string().min(1).optional(),
    decision: z.string().min(1).max(120).optional(),
    selectedAction: z.string().min(1).max(600).optional(),
    /** Digest of the question text the answer was produced against (audit only). */
    questionDigest: z.string().min(1).max(128).optional(),
  })
  .strict();

export type QuestionAnswerPayload = z.infer<typeof QuestionAnswerPayloadSchema>;

/**
 * Payload 4 (阶段3): persistent human steering instruction.
 *
 * `legacyMessageId` keeps the v1 `HumanSteeringMessage.messageId` so a restart can
 * still tell which notes were already injected; `gateId` links an
 * `override_instruction` response back to the assistance gate it answers.
 */
export const HumanSteeringPayloadSchema = z
  .object({
    instruction: z.string().min(1).max(16000),
    targetRole: z.enum(['leader', 'student']).default('leader'),
    branchId: z.string().min(1).optional(),
    dispatchId: z.string().min(1).optional(),
    legacyMessageId: z.string().min(1).optional(),
    gateId: z.string().min(1).optional(),
    annotations: z.record(z.unknown()).optional(),
  })
  .strict();

export type HumanSteeringPayload = z.infer<typeof HumanSteeringPayloadSchema>;

/** Decision vocabulary of a `human_assistance` gate (mirrors HumanAssistanceResponse). */
export const HumanGateDecisionSchema = z.enum(['resume', 'abort', 'override_instruction']);
export type HumanGateDecision = z.infer<typeof HumanGateDecisionSchema>;

/**
 * Payload 5 (阶段3): resolution record of a human assistance gate.
 * Persisted as the reply body of the gate so a restart can rebuild the answer.
 */
export const HumanGateResolutionPayloadSchema = z
  .object({
    gateId: z.string().min(1),
    decision: HumanGateDecisionSchema,
    responder: z.string().min(1).max(200),
    instruction: z.string().min(1).max(16000).optional(),
    selectedAction: z.string().min(1).max(600).optional(),
    /** Daemon-side legacy assistance request id, when the gate was opened for it. */
    assistanceRequestId: z.string().min(1).optional(),
    respondedAt: z.string().min(1),
  })
  .strict();

export type HumanGateResolutionPayload = z.infer<typeof HumanGateResolutionPayloadSchema>;

/**
 * Distilled Student report context passed directly to Leader on the next turn.
 */
export const StudentReportSummarySchema = z.object({
  parseStatus: z.enum(['structured', 'text_fallback']),
  artifactId: z.string().min(1).optional(),
  artifactPath: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  leaderReport: z.string().min(1),
  changeSummary: z.string().min(1),
  filesChanged: z.array(z.string()),
  openIssues: z.array(z.string()),
  nextStep: z.string().optional(),
});

export type StudentReportSummary = z.infer<typeof StudentReportSummarySchema>;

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
  competitorComparisons: z.array(BaselineBenchmarkResultSchema).optional(),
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

export const SemanticAuditVerdictSchema = z.object({
  verdict: z.enum(['pass', 'reject']),
  violations: z.array(SemanticViolationSchema),
  summary: z.string().min(1),
  checkedFiles: z.array(z.string().min(1)).optional(),
});

export type SemanticAuditVerdict = z.infer<typeof SemanticAuditVerdictSchema>;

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
