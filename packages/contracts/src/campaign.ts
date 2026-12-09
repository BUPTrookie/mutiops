import { z } from 'zod';
import {
  AsmDisasmStatusSchema,
  GenerationStartModeSchema,
  ReferenceModeSchema,
  SealedRefSchema,
} from './forgekernel.js';

export const CampaignBudgetSchema = z.object({
  maxGenerations: z.number().int().positive().default(3),
  stepRatio: z.number().gt(1).default(1.05),
  noiseFloorPct: z.number().nonnegative().default(1.5),
  perGenerationReserve: z
    .object({
      maxEvals: z.number().int().positive().default(4),
      maxWallClockMs: z.number().int().positive().default(60_000),
      maxBranchesK: z.number().int().positive().default(1),
    })
    .default({ maxEvals: 4, maxWallClockMs: 60_000, maxBranchesK: 1 }),
  promotionReserve: z
    .object({
      maxEvals: z.number().int().positive().default(1),
      maxWallClockMs: z.number().int().positive().default(30_000),
    })
    .default({ maxEvals: 1, maxWallClockMs: 30_000 }),
});
export type CampaignBudget = z.infer<typeof CampaignBudgetSchema>;

export const PromotionEvidenceSchema = z.object({
  genId: z.string().min(1),
  candidateRef: z.string().min(1),
  sealedSoSha256: z.string().min(1),
  refLatencyUs: z.number().positive(),
  candidateLatencyUs: z.number().positive(),
  ratio: z.number().positive(),
  spreadPct: z.number().nonnegative(),
  noiseFloorPct: z.number().nonnegative(),
  promoted: z.boolean(),
  reason: z.string(),
  confirmedAt: z.string().min(1),
});
export type PromotionEvidence = z.infer<typeof PromotionEvidenceSchema>;

export const GenerationRecordSchema = z.object({
  genId: z.string().min(1),
  genIndex: z.number().int().nonnegative(),
  parentGenId: z.string().min(1).optional(),
  startMode: GenerationStartModeSchema,
  referenceMode: ReferenceModeSchema,
  sealedRef: SealedRefSchema.optional(),
  targetRatio: z.number().positive(),
  status: z.enum(['running', 'sealed', 'promoted', 'rejected', 'stopped']),
  bestCandidateRef: z.string().min(1).optional(),
  bestLatencyUs: z.number().positive().optional(),
  refLatencyUs: z.number().positive().optional(),
  ratioVsRef: z.number().positive().optional(),
  noiseFloorPct: z.number().nonnegative(),
  promotionEvidence: PromotionEvidenceSchema.optional(),
  disasmVerdict: AsmDisasmStatusSchema.optional(),
  evalsUsed: z.number().int().nonnegative(),
  wallClockMs: z.number().int().nonnegative(),
  startedAt: z.string().min(1),
  completedAt: z.string().min(1).optional(),
});
export type GenerationRecord = z.infer<typeof GenerationRecordSchema>;

export const CampaignStateSchema = z.object({
  campaignId: z.string().min(1),
  taskId: z.string().min(1),
  generations: z.array(GenerationRecordSchema),
  activeGenId: z.string().min(1).optional(),
  budget: CampaignBudgetSchema,
  status: z.enum(['running', 'completed', 'stopped', 'failed']),
  stopReason: z.string().optional(),
  bestGenerationId: z.string().min(1).optional(),
});
export type CampaignState = z.infer<typeof CampaignStateSchema>;
