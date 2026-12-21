import { z } from 'zod';
import {
  CandidateMetricsSchema,
  PrimaryBottleneckSchema,
  ProfilingBottleneckSummarySchema,
  RooflineMetricsSchema,
} from './metrics.js';
import { RejectionDiagnosticSchema, RunSummarySchema } from './payloads.js';
import { BudgetUsageSchema, TaskLifecycleStateSchema } from './states.js';

/**
 * Fine-grained error codes separating transient network/timeout failures,
 * auth/quota/context limits, and deterministic Ascend toolchain errors.
 */
export const AgentErrorCodeSchema = z.enum([
  'TRANSIENT_NETWORK',
  'REQUEST_TIMEOUT',
  'RATE_LIMITED',
  'PROCESS_CRASHED',
  'RESUME_REJECTED',
  'AUTH_FAILED',
  'QUOTA_EXCEEDED',
  'CONTEXT_OVERFLOW',
  'SCHEMA_VALIDATION_FAILED',
  'PERMISSION_DENIED',
  'TOOLCHAIN_BUILD_ERROR',
  'TOOLCHAIN_NPU_LEASE_TIMEOUT',
  'TOOLCHAIN_RUNTIME_ERROR',
  'ABORTED',
  'UNKNOWN',
]);

export type AgentErrorCode = z.infer<typeof AgentErrorCodeSchema>;

/**
 * Capability flags advertised by an AgentHarnessInstance for graceful degradation.
 */
export const HarnessCapabilitiesSchema = z.object({
  supportsSessionResume: z.boolean(),
  supportsActiveSteering: z.boolean(),
  supportsStructuredOutput: z.boolean(),
  supportsMcpInjection: z.boolean(),
  supportsToolApprovalHooks: z.boolean(),
  maxContextTokens: z.number().int().positive().optional(),
});

export type HarnessCapabilities = z.infer<typeof HarnessCapabilitiesSchema>;

/**
 * Normalized streaming events emitted by heterogeneous Agent Harness adapters.
 */
export const StandardAgentEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('session.started'),
    providerSessionId: z.string().min(1),
    pid: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('text.delta'),
    text: z.string(),
  }),
  z.object({
    type: z.literal('thinking.delta'),
    text: z.string(),
  }),
  z.object({
    type: z.literal('tool.started'),
    callId: z.string().min(1),
    toolName: z.string().min(1),
    argsSummary: z.string(),
  }),
  z.object({
    type: z.literal('tool.finished'),
    callId: z.string().min(1),
    ok: z.boolean(),
    resultSummary: z.string(),
    durationMs: z.number().nonnegative(),
  }),
  z.object({
    type: z.literal('runtime.request'),
    requestId: z.string().min(1),
    kind: z.enum(['approval', 'question']),
    payload: z.unknown(),
  }),
  z.object({
    type: z.literal('usage.updated'),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('turn.terminal'),
    status: z.enum(['completed', 'failed', 'interrupted', 'timeout']),
    errorCode: AgentErrorCodeSchema.optional(),
  }),
]);

export type StandardAgentEvent = z.infer<typeof StandardAgentEventSchema>;

export const Stage2CoordinatorFeedbackCategorySchema = z.enum([
  'spec_contract',
  'test_manifest',
  'toolchain',
  'environment',
  'harness',
  'verification',
  'strategy_blocked',
  'other',
]);

export type Stage2CoordinatorFeedbackCategory = z.infer<
  typeof Stage2CoordinatorFeedbackCategorySchema
>;

export const Stage2CoordinatorFeedbackFromRoleSchema = z.enum([
  'stage2_leader',
  'stage2_subagent',
  'stage2_runtime',
]);

export type Stage2CoordinatorFeedbackFromRole = z.infer<
  typeof Stage2CoordinatorFeedbackFromRoleSchema
>;

/**
 * Direct escalation channel from any Stage 2 actor to the Coordinator/operator.
 * Emitted both explicitly (strategy actions) and automatically for terminal outcomes.
 */
export const Stage2CoordinatorFeedbackEventSchema = z.object({
  kind: z.literal('coordinator.feedback'),
  feedbackId: z.string().min(1),
  fromRole: Stage2CoordinatorFeedbackFromRoleSchema,
  category: Stage2CoordinatorFeedbackCategorySchema,
  summary: z.string().min(1),
  details: z.string().optional(),
  branchId: z.string().min(1).optional(),
  blocking: z.boolean().default(true),
  suggestedActions: z.array(z.string()).default([]),
  createdAt: z.string().datetime().optional(),
});

export type Stage2CoordinatorFeedbackEvent = z.infer<
  typeof Stage2CoordinatorFeedbackEventSchema
>;

/**
 * Domain observability events emitted by Stage 2 plugins to drive UI evolution trees and logs.
 */
export const Stage2DomainEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('branch.created'),
    branchId: z.string().min(1),
    fromCandidateRef: z.string().min(1).optional(),
    reason: z.string().optional(),
  }),
  z.object({
    kind: z.literal('candidate.committed'),
    branchId: z.string().min(1),
    candidateId: z.string().min(1),
    candidateRef: z.string().min(1),
    metrics: CandidateMetricsSchema.optional(),
  }),
  z.object({
    kind: z.literal('branch.rolled_back'),
    branchId: z.string().min(1),
    toCandidateRef: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.object({
    kind: z.literal('profiling.collected'),
    branchId: z.string().min(1),
    candidateRef: z.string().min(1).optional(),
    summary: ProfilingBottleneckSummarySchema,
    roofline: RooflineMetricsSchema.optional(),
  }),
  z.object({
    kind: z.literal('outer_loop.triggered'),
    fromBranchId: z.string().min(1),
    toBranchId: z.string().min(1),
    stagnationRounds: z.number().int().nonnegative(),
    primaryBottleneck: PrimaryBottleneckSchema.optional(),
    reason: z.string().min(1),
  }),
  z.object({
    kind: z.literal('rag.hit'),
    queryKind: z.enum(['static_specs', 'refactor_cases']),
    hitCount: z.number().int().nonnegative(),
    snippetIds: z.array(z.string()),
  }),
  z.object({
    kind: z.literal('human.assistance_requested'),
    requestId: z.string().min(1),
    reason: z.string().min(1),
    suggestedActions: z.array(z.string()),
  }),
  z.object({
    kind: z.literal('dispatch.completed'),
    dispatchId: z.string().min(1),
    branchId: z.string().min(1),
    summary: RunSummarySchema,
  }),
  z.object({
    kind: z.literal('anti_cheat_violation'),
    branchId: z.string().min(1),
    violations: z.array(z.string()),
    reason: z.string().min(1),
  }),
  z.object({
    kind: z.literal('campaign.generation_started'),
    campaignId: z.string().min(1),
    genId: z.string().min(1),
    genIndex: z.number().int().nonnegative(),
    targetRatio: z.number().positive(),
  }),
  z.object({
    kind: z.literal('campaign.generation_sealed'),
    campaignId: z.string().min(1),
    genId: z.string().min(1),
    sealedSoSha256: z.string().min(1),
    disasmVerdict: z.string().min(1),
  }),
  z.object({
    kind: z.literal('campaign.generation_promoted'),
    campaignId: z.string().min(1),
    genId: z.string().min(1),
    ratio: z.number().positive().optional(),
    noiseFloorPct: z.number().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal('campaign.stopped'),
    campaignId: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.object({
    kind: z.literal('m0.frozen'),
    branchId: z.string().min(1),
    version: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('m0.reopen_denied'),
    branchId: z.string().min(1),
    reason: z.string().min(1),
    reopenIds: z.array(z.string().min(1)).default([]),
  }),
  z.object({
    kind: z.literal('m0.reopened'),
    branchId: z.string().min(1),
    version: z.number().int().nonnegative(),
    reopenIds: z.array(z.string().min(1)).default([]),
    priceKind: z.string().min(1),
    priceSource: z.string().min(1),
  }),
  Stage2CoordinatorFeedbackEventSchema,
]);

export type Stage2DomainEvent = z.infer<typeof Stage2DomainEventSchema>;

export const WorkflowEventTypeSchema = z.enum([
  'task.created',
  'state.transitioned',
  'spec.frozen',
  'stage2.domain',
  'stage2.outcome',
  'stage2.snapshot_saved',
  'stage3.gate_result',
  'agent.event',
  'budget.updated',
  'human.steering',
  'checkpoint.saved',
  'error.recorded',
  'coordinator.briefing',
]);

export type WorkflowEventType = z.infer<typeof WorkflowEventTypeSchema>;

/**
 * Classification of Coordinator Agent cross-stage briefings and Q&A replies.
 */
export const CoordinatorBriefingKindSchema = z.enum([
  'milestone_report',
  'on_demand_summary',
  'user_qa_reply',
  'anomaly_alert',
]);

export type CoordinatorBriefingKind = z.infer<typeof CoordinatorBriefingKindSchema>;

/**
 * Structured briefing / Q&A report emitted by the read-only Coordinator Agent
 * (or deterministic fallback) and persisted as `coordinator.briefing` workflow events.
 */
export const CoordinatorBriefingSchema = z.object({
  briefingId: z.string().min(1),
  taskId: z.string().min(1),
  kind: CoordinatorBriefingKindSchema,
  triggerState: TaskLifecycleStateSchema,
  headline: z.string().min(1),
  summaryMarkdown: z.string().min(1),
  highlights: z.array(z.string()).default([]),
  risksOrBlockers: z.array(z.string()).default([]),
  recommendedActions: z.array(z.string()).default([]),
  userQuestion: z.string().optional(),
  generatedBy: z.enum(['coordinator_harness', 'deterministic_fallback']),
  presetId: z.string().min(1).optional(),
  createdAt: z.string().datetime(),
});

export type CoordinatorBriefing = z.infer<typeof CoordinatorBriefingSchema>;

/**
 * Append-only event envelope persisted in events.jsonl with monotonically increasing seq.
 */
export const WorkflowEventEnvelopeSchema = z.object({
  seq: z.number().int().positive(),
  timestamp: z.string().datetime(),
  taskId: z.string().min(1),
  stageRevision: z.number().int().nonnegative(),
  type: WorkflowEventTypeSchema,
  payload: z.unknown(),
});

export type WorkflowEventEnvelope = z.infer<typeof WorkflowEventEnvelopeSchema>;

export const BestCandidatePointerSchema = z.object({
  candidateId: z.string().min(1),
  branchId: z.string().min(1),
  candidateRef: z.string().min(1),
  metrics: CandidateMetricsSchema,
});

export type BestCandidatePointer = z.infer<typeof BestCandidatePointerSchema>;

/**
 * Atomic materialized task checkpoint persisted in checkpoint.json.
 */
export const TaskCheckpointSchema = z.object({
  schemaVersion: z.literal('1.0'),
  taskId: z.string().min(1),
  lastSeq: z.number().int().nonnegative(),
  stageRevision: z.number().int().nonnegative(),
  state: TaskLifecycleStateSchema,
  interruptedFromState: TaskLifecycleStateSchema.optional(),
  frozenManifestSha256: z.string().min(1).optional(),
  bestCandidate: BestCandidatePointerSchema.optional(),
  budgetUsage: BudgetUsageSchema,
  /** Frozen pre-ledger baseline; new work counts base + distinct started operations. */
  evalLedgerBaseUsed: z.number().int().nonnegative().optional(),
  /** Committed Stage 3 verdicts used to authorize RAG writeback replay. */
  committedRagVerdicts: z
    .array(
      z.object({
        attempt: z.number().int().positive(),
        candidateRef: z.string().min(1),
        verdict: z.enum(['passed', 'rejected']),
      }),
    )
    .optional(),
  reworkAttempt: z.number().int().nonnegative(),
  latestRejection: RejectionDiagnosticSchema.optional(),
  stage2OpaqueState: z.unknown().optional(),
  updatedAt: z.string().datetime(),
});

export type TaskCheckpoint = z.infer<typeof TaskCheckpointSchema>;

export const OutboxReplayClassSchema = z.enum(['REPLAY_SAFE', 'PROCESS_BOUND']);

export type OutboxReplayClass = z.infer<typeof OutboxReplayClassSchema>;

export const OutboxStatusSchema = z.enum(['pending', 'in_flight', 'completed', 'failed']);

export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

/**
 * Transactional outbox entry stored in outbox.jsonl for crash-safe side-effect recovery.
 */
export const OutboxEntrySchema = z.object({
  entryId: z.string().min(1),
  taskId: z.string().min(1),
  stageRevision: z.number().int().nonnegative(),
  dispatchId: z.string().min(1).optional(),
  actionType: z.string().min(1),
  replayClass: OutboxReplayClassSchema,
  status: OutboxStatusSchema,
  payload: z.unknown(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  errorMessage: z.string().optional(),
});

export type OutboxEntry = z.infer<typeof OutboxEntrySchema>;

/**
 * Structured internal agent-to-agent communication kinds (Orca-style mailbox).
 */
export const AgentCommsKindSchema = z.enum([
  'brief',
  'report',
  'question',
  'escalation',
  'verdict',
  'steering',
  'reply',
  'handoff',
]);

export type AgentCommsKind = z.infer<typeof AgentCommsKindSchema>;

export const AgentCommsMessageSchema = z.object({
  messageId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  taskId: z.string().min(1),
  stageRevision: z.number().int().nonnegative(),
  fromRole: z.string().min(1),
  toRole: z.string().min(1),
  branchId: z.string().min(1).optional(),
  kind: AgentCommsKindSchema,
  subject: z.string().min(1),
  body: z.string(),
  replyToId: z.string().min(1).optional(),
  metadata: z.record(z.unknown()).optional(),
  timestamp: z.string().min(1),
});

export type AgentCommsMessage = z.infer<typeof AgentCommsMessageSchema>;
