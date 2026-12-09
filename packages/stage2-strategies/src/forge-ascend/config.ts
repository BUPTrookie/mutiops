import { z, type ZodType, type ZodTypeDef } from 'zod';
import {
  BinaryInspectionResultSchema,
  GenerationStartModeSchema,
  ReferenceModeSchema,
  SealedRefSchema,
} from '@multiops/contracts';

/** Default Ascend 950DT peak FP16/Cube compute throughput (Ops/s). */
export const DEFAULT_ASCEND_950DT_P_PEAK_OPS_PER_SEC = 8e14;

/** Default Ascend 950DT peak HBM memory bandwidth (Bytes/s). */
export const DEFAULT_ASCEND_950DT_B_PEAK_BYTES_PER_SEC = 3.2e12;

const BaseForgeAscendConfigSchema = z.object({
  enableOuterLoop: z.boolean().default(true),
  enableRag: z.boolean().default(true),
  enableMultiFidelity: z.boolean().default(true),
  enableFailureTriage: z.boolean().default(true),
  enableCrossBranchCrossover: z.boolean().default(true),
  enableM0AuditOnGreen: z.boolean().default(true),
  enableCompanionPackageExemption: z.boolean().default(true),
  referenceMode: ReferenceModeSchema.default('source'),
  generationStartMode: GenerationStartModeSchema.default('clean-slate'),
  enableM0HardFreeze: z.boolean().default(true),
  maxGenerations: z.number().int().positive().default(1),
  stepRatio: z.number().gt(1).default(1.05),
  noiseFloorPct: z.number().nonnegative().default(1.5),
  initialSealedRef: SealedRefSchema.optional(),
  initialRefInspection: BinaryInspectionResultSchema.optional(),
  generationIndex: z.number().int().nonnegative().default(0),
  parallelBranches: z.number().int().positive().default(1),
  maxDebugRetries: z.number().int().nonnegative().default(2),
  plateauWindowW: z.number().int().positive().default(3),
  minGainPct: z.number().nonnegative().default(1.5),
  maxFruitlessReopens: z.number().int().nonnegative().default(2),
  maxBranchesK: z.number().int().positive().default(4),
  maxTotalRounds: z.number().int().positive().default(12),
  localEvalQuotaPerRound: z.number().int().positive().default(4),
  leaderTimeoutMs: z.number().int().positive().default(180_000),
  subagentTimeoutMs: z.number().int().positive().default(240_000),
  pPeakOpsPerSec: z
    .number()
    .positive()
    .default(DEFAULT_ASCEND_950DT_P_PEAK_OPS_PER_SEC),
  bPeakBytesPerSec: z
    .number()
    .positive()
    .default(DEFAULT_ASCEND_950DT_B_PEAK_BYTES_PER_SEC),
});

/**
 * Configuration schema for ForgeAscendLoopStrategy (`forge-ascend-loop`).
 * Accepts both `plateauWindowW` and `stagnationWindowW` (preferring `plateauWindowW ?? stagnationWindowW ?? 3`),
 * both `hardwarePeakOps` / `pPeakOpsPerSec` and `hardwarePeakBytes` / `bPeakBytesPerSec`,
 * plus KernelBrain multi-fidelity and DRDebug failure triage switches.
 */
export const ForgeAscendConfigSchema: ZodType<
  z.infer<typeof BaseForgeAscendConfigSchema>,
  ZodTypeDef,
  unknown
> = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const rec = { ...(raw as Record<string, unknown>) };
  if (rec.plateauWindowW === undefined && rec.stagnationWindowW !== undefined) {
    rec.plateauWindowW = rec.stagnationWindowW;
  }
  if (rec.hardwarePeakOps !== undefined && rec.pPeakOpsPerSec === undefined) {
    rec.pPeakOpsPerSec = rec.hardwarePeakOps;
  } else if (rec.hardwarePeakOps !== undefined) {
    rec.pPeakOpsPerSec = rec.hardwarePeakOps;
  }
  if (rec.hardwarePeakBytes !== undefined && rec.bPeakBytesPerSec === undefined) {
    rec.bPeakBytesPerSec = rec.hardwarePeakBytes;
  } else if (rec.hardwarePeakBytes !== undefined) {
    rec.bPeakBytesPerSec = rec.hardwarePeakBytes;
  }
  return rec;
}, BaseForgeAscendConfigSchema);

export type ForgeAscendConfig = z.infer<typeof BaseForgeAscendConfigSchema>;
export type ForgeAscendConfigInput = z.input<typeof BaseForgeAscendConfigSchema> & {
  stagnationWindowW?: number;
  hardwarePeakOps?: number;
  hardwarePeakBytes?: number;
};
