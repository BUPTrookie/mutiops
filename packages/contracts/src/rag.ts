import { z } from 'zod';
import {
  DtypeSchema,
  FailureClassSchema,
  HardwareValiditySchema,
  PrimaryBottleneckSchema,
} from './metrics.js';

/**
 * Three local JSONL knowledge collections managed by packages/rag-engine.
 */
export const RagCollectionNameSchema = z.enum([
  'cann_static_specs',
  'refactor_experiences',
  'anti_patterns',
  'hw_mechanisms',
]);

export type RagCollectionName = z.infer<typeof RagCollectionNameSchema>;
export const RagCollectionSchema = RagCollectionNameSchema;
export type RagCollection = RagCollectionName;

/**
 * Stored knowledge record persisted inside JSONL collections.
 */
export const RagOriginStageSchema = z.enum(['stage1', 'stage2', 'stage3']);
export type RagOriginStage = z.infer<typeof RagOriginStageSchema>;

export const RagEffectLabelSchema = z.enum([
  'effective',
  'partial',
  'ineffective',
  'negative',
]);
export type RagEffectLabel = z.infer<typeof RagEffectLabelSchema>;

export const RagEffectValiditySchema = z.enum(['verified', 'unknown', 'deprecated']);
export type RagEffectValidity = z.infer<typeof RagEffectValiditySchema>;

/** Optional provenance shared by stored docs, retrieval results and writeback drafts. */
export const RagLineageFields = {
  originStage: RagOriginStageSchema.optional(),
  attempt: z.number().int().positive().optional(),
  candidateRef: z.string().min(1).optional(),
  lineageId: z.string().min(1).optional(),
  supersedesId: z.string().min(1).optional(),
  effectLabel: RagEffectLabelSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
  validity: RagEffectValiditySchema.optional(),
  platformSpecific: z.boolean().optional(),
  operationId: z.string().min(1).optional(),
} as const;

/** Optional task attribution, shared by documents, retrieval results and drafts. */
export const RagTaskLineageFields = {
  taskId: z.string().min(1).optional(),
  operatorName: z.string().min(1).optional(),
} as const;

/** Effect labels derived only from trusted measured ratios (never an extra LLM call). */
export interface EffectRatioInput {
  gainOpt?: number;
  speedupVsBase?: number;
}

export interface DerivedEffectLabel {
  effectLabel?: RagEffectLabel;
  confidence?: number;
  metric?: 'gainOpt' | 'speedupVsBase';
  ratio?: number;
}

export const EFFECT_CONFIDENCE = {
  single: 0.75,
  agreeing: 0.9,
  conflicting: 0.6,
} as const;

function labelForRatio(ratio: number | undefined): RagEffectLabel | undefined {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) {
    return undefined;
  }
  const delta = ratio - 1;
  if (delta < 0) {
    return 'negative';
  }
  if (delta < 0.01 - 1e-9) {
    return 'ineffective';
  }
  if (delta <= 0.05 + 1e-9) {
    return 'partial';
  }
  return 'effective';
}

export function deriveEffectLabel(input: EffectRatioInput): DerivedEffectLabel {
  const gainLabel = labelForRatio(input.gainOpt);
  const speedupLabel = labelForRatio(input.speedupVsBase);
  if (gainLabel !== undefined && speedupLabel !== undefined) {
    if (gainLabel === speedupLabel) {
      return {
        effectLabel: gainLabel,
        confidence: EFFECT_CONFIDENCE.agreeing,
        metric: 'gainOpt',
        ratio: input.gainOpt,
      };
    }
    return {
      effectLabel: gainLabel,
      confidence: EFFECT_CONFIDENCE.conflicting,
      metric: 'gainOpt',
      ratio: input.gainOpt,
    };
  }
  if (gainLabel !== undefined) {
    return {
      effectLabel: gainLabel,
      confidence: EFFECT_CONFIDENCE.single,
      metric: 'gainOpt',
      ratio: input.gainOpt,
    };
  }
  if (speedupLabel !== undefined) {
    return {
      effectLabel: speedupLabel,
      confidence: EFFECT_CONFIDENCE.single,
      metric: 'speedupVsBase',
      ratio: input.speedupVsBase,
    };
  }
  return {};
}

export const RagDocumentSchema = z.object({
  id: z.string().min(1),
  collection: RagCollectionNameSchema,
  title: z.string().min(1),
  content: z.string().min(1),
  operatorCategory: z.string().min(1).optional(),
  dtypes: z.array(DtypeSchema).optional(),
  bottleneckType: PrimaryBottleneckSchema.optional(),
  failureClass: FailureClassSchema.optional(),
  targetSoc: z.string().optional(),
  cannVersion: z.string().optional(),
  remediation: z.string().optional(),
  tags: z.array(z.string()).default([]),
  source: z.string().optional(),
  createdAt: z.string().datetime(),
  metadata: z.record(z.unknown()).optional(),
  ...RagTaskLineageFields,
  ...RagLineageFields,
});

export type RagDocument = z.infer<typeof RagDocumentSchema>;

/**
 * Concise snippet injected into Stage 2 TaskBrief or Leader prompt context.
 */
export const RagKnowledgeSnippetSchema = z.object({
  id: z.string().min(1),
  collection: RagCollectionNameSchema,
  title: z.string().min(1),
  content: z.string().min(1),
  score: z.number().nonnegative().optional(),
  tags: z.array(z.string()).optional(),
  source: z.string().optional(),
  hardwareValidity: HardwareValiditySchema.optional(),
  failureClass: FailureClassSchema.optional(),
  targetSoc: z.string().optional(),
  cannVersion: z.string().optional(),
  ...RagTaskLineageFields,
  ...RagLineageFields,
});

export type RagKnowledgeSnippet = z.infer<typeof RagKnowledgeSnippetSchema>;

/**
 * Flexible RAG snippet shape allowing optional collection for SPI anti-pattern and spec retrieval.
 */
export const RagSnippetSchema = RagKnowledgeSnippetSchema.extend({
  collection: RagCollectionNameSchema.optional(),
});

export type RagSnippet = z.infer<typeof RagSnippetSchema>;

/**
 * Query for static CANN 8.5+ / Ascend C programming specifications.
 */
export const RagSpecQuerySchema = z.object({
  queryText: z.string().min(1),
  operatorCategory: z.string().min(1).optional(),
  dtypes: z.array(DtypeSchema).optional(),
  topK: z.number().int().positive().default(5),
  targetSoc: z.string().optional(),
  cannVersion: z.string().optional(),
  kernelLanguage: z.string().min(1).optional(),
});

export type RagSpecQuery = z.infer<typeof RagSpecQuerySchema>;

/**
 * Query for historical refactor cases and anti-patterns driven by msprof bottleneck patterns.
 */
export const RagBottleneckQuerySchema = z.object({
  queryText: z.string().min(1),
  operatorCategory: z.string().min(1).optional(),
  dominantUnit: z.enum(['cube', 'vector']).optional(),
  bottleneckType: PrimaryBottleneckSchema.optional(),
  topK: z.number().int().positive().default(5),
  includeAntiPatterns: z.boolean().default(true),
  targetSoc: z.string().optional(),
  cannVersion: z.string().optional(),
  kernelLanguage: z.string().min(1).optional(),
});

export type RagBottleneckQuery = z.infer<typeof RagBottleneckQuerySchema>;
export type RagBottleneckQueryInput = z.input<typeof RagBottleneckQuerySchema>;

/**
 * Retrieved cross-task refactoring experience matched to a bottleneck query.
 */
export const RagRefactorCaseSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  operatorCategory: z.string().min(1),
  bottleneckType: PrimaryBottleneckSchema,
  refactorAction: z.string().min(1),
  etaHwBefore: z.number().nonnegative().optional(),
  etaHwAfter: z.number().nonnegative().optional(),
  gainOpt: z.number().positive().optional(),
  score: z.number().nonnegative().optional(),
  content: z.string().min(1),
  targetSoc: z.string().optional(),
  cannVersion: z.string().optional(),
  hardwareValidity: HardwareValiditySchema.optional(),
  antiPatterns: z.array(RagSnippetSchema).optional(),
  ...RagTaskLineageFields,
  ...RagLineageFields,
});

export type RagRefactorCase = z.infer<typeof RagRefactorCaseSchema>;

/**
 * Draft experience produced in Stage 2 and persisted atomically to RAG only after Stage 3 delivery.
 */
export const RefactorExperienceDraftSchema = z.object({
  taskId: z.string().min(1),
  operatorName: z.string().min(1),
  operatorCategory: z.string().min(1),
  inputShapeSummary: z.string().min(1),
  initialBottleneck: PrimaryBottleneckSchema,
  refactorAction: z.string().min(1),
  architectureSummary: z.string().min(1),
  etaHwBefore: z.number().nonnegative().optional(),
  etaHwAfter: z.number().nonnegative().optional(),
  gainOpt: z.number().positive().optional(),
  speedupVsBase: z.number().positive().optional(),
  targetSoc: z.string().optional(),
  cannVersion: z.string().optional(),
  kernelLanguage: z.string().min(1).optional(),
  tags: z.array(z.string()).default([]),
  ...RagLineageFields,
});

export type RefactorExperienceDraft = z.infer<typeof RefactorExperienceDraftSchema>;

/**
 * Alias of RefactorExperienceDraftSchema for cross-package consistency.
 */
export const RefactorExperienceSchema = RefactorExperienceDraftSchema;

export type RefactorExperience = RefactorExperienceDraft;

/**
 * Negative-optimization or failure anti-pattern recorded during Stage 2 iterations.
 */
export const AntiPatternDraftSchema = z.object({
  taskId: z.string().min(1),
  branchId: z.string().min(1),
  operatorCategory: z.string().min(1).optional(),
  bottleneckType: PrimaryBottleneckSchema.optional(),
  failureClass: FailureClassSchema.optional(),
  targetSoc: z.string().optional(),
  cannVersion: z.string().optional(),
  kernelLanguage: z.string().min(1).optional(),
  remediation: z.string().optional(),
  symptom: z.string().min(1),
  attemptedChange: z.string().min(1),
  rootCause: z.string().min(1),
  tags: z.array(z.string()).default([]),
  operatorName: z.string().min(1).optional(),
  ...RagLineageFields,
});

export type AntiPatternDraft = z.infer<typeof AntiPatternDraftSchema>;

/**
 * Alias of AntiPatternDraftSchema for cross-package consistency.
 */
export const AntiPatternEntrySchema = AntiPatternDraftSchema;

export type AntiPatternEntry = AntiPatternDraft;

export const MechanismProbeResultSchema = z.object({
  probeId: z.string().min(1),
  passed: z.boolean(),
  command: z.string(),
  device: z.string(),
  cannVersion: z.string(),
  metrics: z.record(z.number()),
  logExcerpt: z.string().optional(),
  executedAt: z.string().min(1),
});
export type MechanismProbeResult = z.infer<typeof MechanismProbeResultSchema>;

export const HardwareMechanismReviewSchema = z.object({
  reviewer: z.enum(['llm', 'human']),
  verdict: z.enum(['certified', 'quarantined']),
  operatorAgnostic: z.boolean(),
  zeroSourceLeak: z.boolean(),
  evidenceSufficient: z.boolean(),
  reason: z.string().min(1),
  reviewedAt: z.string().min(1),
});
export type HardwareMechanismReview = z.infer<typeof HardwareMechanismReviewSchema>;

export const HardwareMechanismEntrySchema = z.object({
  id: z.string().min(1),
  arch: z.string().min(1),
  soc: z.string().min(1),
  cannVersion: z.string().min(1),
  title: z.string().min(1),
  mechanism: z.string().min(1),
  applicability: z.array(z.string().min(1)).min(1),
  triggerSymptoms: z.array(z.string().min(1)).min(1),
  minimalExample: z.string().min(1),
  limitations: z.array(z.string().min(1)).min(1),
  measuredEvidence: z
    .object({
      metric: z.string().min(1),
      before: z.number(),
      after: z.number(),
      caseId: z.string().optional(),
      device: z.string().optional(),
      command: z.string().optional(),
    })
    .optional(),
  probeCommand: z.string().min(1).optional(),
  probeResult: MechanismProbeResultSchema.optional(),
  status: z.enum(['candidate', 'certified', 'quarantined']),
  lintWarnings: z.array(z.string()).default([]),
  review: HardwareMechanismReviewSchema.optional(),
  provenance: z.object({
    derivedFrom: z.enum(['stage2', 'stage3', 'human']),
    taskId: z.string().optional(),
    candidateRef: z.string().optional(),
    author: z.string().min(1),
  }),
  tags: z.array(z.string()).default([]),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type HardwareMechanismEntry = z.infer<typeof HardwareMechanismEntrySchema>;

export const HardwareMechanismDraftSchema = HardwareMechanismEntrySchema.omit({
  id: true,
  status: true,
  lintWarnings: true,
  review: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  id: z.string().min(1).optional(),
});
export type HardwareMechanismDraft = z.infer<typeof HardwareMechanismDraftSchema>;
