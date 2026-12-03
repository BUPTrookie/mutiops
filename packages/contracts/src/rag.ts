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
]);

export type RagCollectionName = z.infer<typeof RagCollectionNameSchema>;

/**
 * Stored knowledge record persisted inside JSONL collections.
 */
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
  tags: z.array(z.string()).default([]),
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
  remediation: z.string().optional(),
  symptom: z.string().min(1),
  attemptedChange: z.string().min(1),
  rootCause: z.string().min(1),
  tags: z.array(z.string()).default([]),
});

export type AntiPatternDraft = z.infer<typeof AntiPatternDraftSchema>;

/**
 * Alias of AntiPatternDraftSchema for cross-package consistency.
 */
export const AntiPatternEntrySchema = AntiPatternDraftSchema;

export type AntiPatternEntry = AntiPatternDraft;
