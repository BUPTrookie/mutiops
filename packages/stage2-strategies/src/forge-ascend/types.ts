import {
  BinaryInspectionResultSchema,
  CandidateMetricsSchema,
  FailureClassSchema,
  FidelityRungSchema,
  FidelityRungStatsSchema,
  M0ArchitectureContractSchema,
  PrimaryBottleneckSchema,
  RagKnowledgeSnippetSchema,
  RagRefactorCaseSchema,
  RefactorExperienceDraftSchema,
  ReopenPriceSchema,
  SealedRefSchema,
  Stage2CoordinatorFeedbackCategorySchema,
  TriageActionSchema,
} from '@multiops/contracts';
import {
  Stage2PublicSnapshotSchema,
  Stage2PublicTriageEntrySchema,
} from '@multiops/stage2-spi';
import { z } from 'zod';

const nullableOptStr = z
  .string()
  .min(1)
  .nullish()
  .transform((v) => v ?? undefined);

/**
 * Milestone phase in the Ascend M0->M1..M3 kernel optimization hierarchy.
 */
export const AscendMilestonePhaseSchema = z.enum(['M0', 'M1', 'M2', 'M3']);
export type AscendMilestonePhase = z.infer<typeof AscendMilestonePhaseSchema>;

/**
 * Deterministic verification tag attached to a DAG decision node.
 */
export const AscendVerifyTagSchema = z.enum([
  'msprof',
  'bisheng',
  'mssanitizer',
  'accuracy',
  'none',
]);
export type AscendVerifyTag = z.infer<typeof AscendVerifyTagSchema>;

/**
 * Execution lifecycle status of a single DAG decision node.
 */
export const AscendDecisionStatusSchema = z.enum([
  'pending',
  'scaffold',
  'kept',
  'reopened',
  'dead_end',
]);
export type AscendDecisionStatus = z.infer<typeof AscendDecisionStatusSchema>;

/**
 * Strongly-typed node in the Ascend optimization decision DAG.
 */
export const AscendDecisionNodeSchema = z.object({
  id: z.string().min(1),
  phase: AscendMilestonePhaseSchema,
  action: z.string().min(1),
  purpose: z.string().min(1),
  triggerCondition: z
    .string()
    .min(1)
    .nullish()
    .transform((v) => v ?? 'always'),
  cost: z
    .string()
    .min(1)
    .nullish()
    .transform((v) => v ?? 'low'),
  dependsOn: z
    .array(z.string().min(1))
    .nullish()
    .transform((v) => v ?? []),
  companions: z
    .array(z.string().min(1))
    .nullish()
    .transform((v) => v ?? []),
  verifyTag: AscendVerifyTagSchema.nullish().transform((v) => v ?? 'msprof'),
  status: AscendDecisionStatusSchema.nullish().transform((v) => v ?? 'pending'),
  placeholderNote: nullableOptStr,
  m0Contract: M0ArchitectureContractSchema.optional(),
  kbEntryIds: z.array(z.string().min(1)).optional(),
});

export type AscendDecisionNode = z.infer<typeof AscendDecisionNodeSchema>;

/**
 * Persisted candidate pointer stored inside ForgeAscendCheckpoint.
 */
export const StoredCandidateRecordSchema = z.object({
  candidateId: z.string().min(1),
  branchId: z.string().min(1),
  candidateRef: z.string().min(1),
  metrics: CandidateMetricsSchema,
  summary: z.string(),
});

export type StoredCandidateRecord = z.infer<typeof StoredCandidateRecordSchema>;

/**
 * Companion package progress marker (`part k of n`).
 */
export const PackageProgressSchema = z.object({
  k: z.number().int().positive(),
  n: z.number().int().positive(),
});

export type PackageProgress = z.infer<typeof PackageProgressSchema>;

/**
 * Objective per-round trace entry separating measured hardware facts from Leader commentary.
 */
export const AscendRoundTraceEntrySchema = z.object({
  round: z.number().int().positive(),
  branchId: z.string().min(1),
  decisionIds: z.array(z.string().min(1)),
  packageProgress: PackageProgressSchema.optional(),
  verdict: z.enum(['KEEP', 'REVERT', 'NEUTRAL']),
  candidateRef: z.string().min(1).optional(),
  metrics: CandidateMetricsSchema.optional(),
  failureSignature: z.string().optional(),
  errorFingerprint: z.string().optional(),
  failureClass: FailureClassSchema.optional(),
  triageAction: TriageActionSchema.optional(),
  achievedRung: FidelityRungSchema.optional(),
  summary: z.string().optional(),
});

export type AscendRoundTraceEntry = z.infer<typeof AscendRoundTraceEntrySchema>;

/**
 * Transactional outer-loop patch state supporting automatic DAG + Git Ref rollback on regression.
 */
export const PendingPatchTransactionSchema = z.object({
  patchId: z.string().min(1),
  causeClass: z.string().min(1),
  milestoneBefore: z.number().int().nonnegative(),
  bestBeforeUs: z.number().positive().optional(),
  prePatchCandidateRef: z.string().min(1).optional(),
  reopenedDecisionIds: z.array(z.string().min(1)),
  startRound: z.number().int().positive(),
  targetBranchId: z.string().min(1),
  decisionsSnapshot: z.array(AscendDecisionNodeSchema).optional(),
  targetLocus: z.string().optional(),
  directionSummary: z.string().optional(),
  reopenPrice: ReopenPriceSchema.optional(),
});

export type PendingPatchTransaction = z.infer<typeof PendingPatchTransactionSchema>;

/**
 * Compact dead-end direction entry preventing repeated fruitless exploration.
 */
export const DeadEndDirectionSchema = z.object({
  locus: z.string().min(1),
  direction: z.string().min(1),
  reason: z.string().min(1),
  round: z.number().int().positive(),
});

export type DeadEndDirection = z.infer<typeof DeadEndDirectionSchema>;

/**
 * Full opaque checkpoint persisted via `ctx.state.saveStrategyCheckpoint<ForgeAscendCheckpoint>()`.
 */
export const ForgeAscendCheckpointSchema = z.object({
  stageRevision: z.number().int().nonnegative(),
  currentRound: z.number().int().nonnegative(),
  roundsInRevision: z.number().int().nonnegative().default(0),
  segmentStartRound: z.number().int().positive().default(1),
  activeBranchId: z.string().min(1),
  nextBranchIndex: z.number().int().positive().default(1),
  lineageGreen: z.boolean(),
  m0Audited: z.boolean(),
  milestoneVersion: z.number().int().nonnegative(),
  decisions: z.array(AscendDecisionNodeSchema),
  trace: z.array(AscendRoundTraceEntrySchema),
  globalBest: StoredCandidateRecordSchema.optional(),
  branchBestRefs: z.record(z.string()),
  branchBestRecords: z.record(StoredCandidateRecordSchema).default({}),
  branchWorkingRefs: z.record(z.string()).default({}),
  initializedBranches: z.array(z.string()).default([]),
  openPendingPatch: PendingPatchTransactionSchema.optional(),
  deadEndDirections: z.array(DeadEndDirectionSchema),
  fruitlessReopenStreak: z.number().int().nonnegative(),
  baselineLatencyUs: z.number().positive().optional(),
  firstCandidateLatencyUs: z.number().positive().optional(),
  staticSpecsQueried: z.boolean().default(false),
  staticSpecs: z.array(RagKnowledgeSnippetSchema).default([]),
  lastRefactorCases: z.array(RagRefactorCaseSchema).default([]),
  initialBottleneck: PrimaryBottleneckSchema.optional(),
  reworkResolvedInRevision: z.boolean().default(true),
  lastFeedback: z.string().optional(),
  leaderProviderSessionId: z.string().optional(),
  rungStats: FidelityRungStatsSchema.default({
    rung0Attempted: 0,
    rung0Passed: 0,
    rung1Passed: 0,
    rung2Passed: 0,
    rung3Passed: 0,
    earlyPrunedCount: 0,
  }),
  triageHistory: z.array(Stage2PublicTriageEntrySchema).default([]),
  branchSessionIds: z.record(z.string()).default({}),
  branchDebugRetries: z.record(z.number().int().nonnegative()).default({}),
  branchTriageFeedback: z.record(z.string()).default({}),
  branchWorkspaceFiles: z.record(z.array(z.string())).default({}),
  m0Frozen: z.boolean().default(false),
  m0Version: z.number().int().nonnegative().default(0),
  m0Contract: M0ArchitectureContractSchema.optional(),
  m0AuditHistory: z
    .array(
      z.object({
        round: z.number(),
        m0Version: z.number(),
        verdict: z.string(),
        diagnosis: z.string(),
        attributionsCount: z.number().optional(),
      }),
    )
    .default([]),
  generationIndex: z.number().int().nonnegative().default(0),
  activeSealedRef: SealedRefSchema.optional(),
  activeRefInspection: BinaryInspectionResultSchema.optional(),
  ratioVsReference: z.number().positive().optional(),
  publicSnapshot: Stage2PublicSnapshotSchema.optional(),
});

export type ForgeAscendCheckpoint = z.infer<typeof ForgeAscendCheckpointSchema>;

/**
 * Structured output returned by Leader during Phase 0 DAG distillation.
 */
export const DistilledDagOutputSchema = z.object({
  rationale: nullableOptStr,
  decisions: z.array(AscendDecisionNodeSchema).min(1),
});

export type DistilledDagOutput = z.infer<typeof DistilledDagOutputSchema>;

/**
 * Structured output returned by Leader during Mandatory M0 Audit-on-Green.
 */
export const M0AuditOutputSchema = z.object({
  verdict: z.enum(['OK', 'G1', 'G2', 'G3', 'G4', 'G5', 'R1', 'R2', 'DEFERRED']),
  diagnosis: z.string().min(1),
  reopenIds: z
    .array(z.string().min(1))
    .nullish()
    .transform((v) => v ?? []),
  updatedNodes: z
    .array(AscendDecisionNodeSchema)
    .nullish()
    .transform((v) => v ?? []),
  newNodes: z
    .array(AscendDecisionNodeSchema)
    .nullish()
    .transform((v) => v ?? []),
  newBranchName: nullableOptStr,
  targetLocus: nullableOptStr,
  directionSummary: nullableOptStr,
  reopenPrice: ReopenPriceSchema.optional(),
  attributions: z
    .array(
      z.object({
        axis: z.string(),
        category: z.enum(['expected_in_m0', 'student_defect', 'milestone_defect']),
        detail: z.string(),
      }),
    )
    .optional(),
});

export type M0AuditOutput = z.infer<typeof M0AuditOutputSchema>;

/**
 * Structured output returned by Leader during Outer Meta Loop diagnosis.
 */
export const MetaDiagnoseOutputSchema = z.object({
  diagnosisClass: z.enum([
    'G1',
    'G2',
    'G3',
    'G4',
    'G5',
    'R1',
    'R2',
    'DEFERRED',
    'CONVERGE',
    'INFEASIBLE_STOP',
    'REQUEST_HUMAN',
    'REPORT_COORDINATOR',
  ]),
  reason: z.string().min(1),
  reopenIds: z
    .array(z.string().min(1))
    .nullish()
    .transform((v) => v ?? []),
  updatedNodes: z
    .array(AscendDecisionNodeSchema)
    .nullish()
    .transform((v) => v ?? []),
  newNodes: z
    .array(AscendDecisionNodeSchema)
    .nullish()
    .transform((v) => v ?? []),
  newBranchName: nullableOptStr,
  targetLocus: nullableOptStr,
  directionSummary: nullableOptStr,
  reopenPrice: ReopenPriceSchema.optional(),
  attributions: z
    .array(
      z.object({
        axis: z.string(),
        category: z.enum(['expected_in_m0', 'student_defect', 'milestone_defect']),
        detail: z.string(),
      }),
    )
    .optional(),
  experienceDraft: RefactorExperienceDraftSchema.nullish().transform((v) => v ?? undefined),
  suggestedActions: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? undefined),
  feedbackCategory: Stage2CoordinatorFeedbackCategorySchema.nullish().transform(
    (v) => v ?? undefined,
  ),
  feedbackDetails: z
    .string()
    .nullish()
    .transform((v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)),
});

export type MetaDiagnoseOutput = z.infer<typeof MetaDiagnoseOutputSchema>;

/**
 * Optional structured output parsed from Subagent turn responses alongside text markers.
 */
export const SubagentStructuredReportSchema = z.object({
  changeSummary: nullableOptStr,
  isScaffold: z
    .boolean()
    .nullish()
    .transform((v) => v ?? false),
  placeholders: z
    .array(z.string().min(1))
    .nullish()
    .transform((v) => v ?? []),
  restoredPlaceholders: z
    .array(z.string().min(1))
    .nullish()
    .transform((v) => v ?? []),
  packageProgress: PackageProgressSchema.nullish().transform((v) => v ?? undefined),
});

export type SubagentStructuredReport = z.infer<typeof SubagentStructuredReportSchema>;
