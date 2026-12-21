import { z } from 'zod';
import { ExecutionPlanSchema } from './kernel-language.js';

/** Whether the Teacher role may inspect reference source code. Students are always black-box. */
export const ReferenceModeSchema = z.enum(['source', 'blackbox']);
export type ReferenceMode = z.infer<typeof ReferenceModeSchema>;

/** Whether a new generation starts from an empty skeleton or an existing warm-start branch. */
export const GenerationStartModeSchema = z.enum(['clean-slate', 'warm-start']);
export type GenerationStartMode = z.infer<typeof GenerationStartModeSchema>;

export const AsmDisasmStatusSchema = z.enum(['ASM-OK', 'ASM-PARTIAL', 'ASM-WAIVED']);
export type AsmDisasmStatus = z.infer<typeof AsmDisasmStatusSchema>;

export const BinaryInspectionToolSchema = z.enum([
  'msobjdump',
  'llvm-objdump',
  'llvm-readelf',
  'nm',
  'none',
]);
export type BinaryInspectionTool = z.infer<typeof BinaryInspectionToolSchema>;

const IsaCategoryCountsSchema = z.object({
  cube: z.number().int().nonnegative().default(0),
  vector: z.number().int().nonnegative().default(0),
  mte: z.number().int().nonnegative().default(0),
  scalar: z.number().int().nonnegative().default(0),
  sync: z.number().int().nonnegative().default(0),
  memory: z.number().int().nonnegative().default(0),
  other: z.number().int().nonnegative().default(0),
});
export type IsaCategoryCounts = z.infer<typeof IsaCategoryCountsSchema>;

export const BinaryInspectionResultSchema = z.object({
  tool: BinaryInspectionToolSchema,
  available: z.boolean(),
  verdict: AsmDisasmStatusSchema,
  reason: z.string().optional(),
  kernelSymbols: z.array(z.string()).default([]),
  sections: z.array(z.string()).default([]),
  totalInstructions: z.number().int().nonnegative().default(0),
  opcodeHistogram: z.record(z.number().int().nonnegative()).default({}),
  isaCategoryCounts: IsaCategoryCountsSchema,
  syncFlags: z.object({
    pipeBarrierAllCount: z.number().int().nonnegative().default(0),
    setWaitFlagCount: z.number().int().nonnegative().default(0),
  }),
  sourceLeakFree: z.boolean(),
  rawExcerpt: z.string().max(4096).optional(),
});
export type BinaryInspectionResult = z.infer<typeof BinaryInspectionResultSchema>;

export const SealedSealKindSchema = z.enum(['abi-so', 'source-bundle']);
export type SealedSealKind = z.infer<typeof SealedSealKindSchema>;

export const SealedRefSchema = z.object({
  genId: z.string().min(1),
  /** Seal artifact kind; legacy rows default to the binary ABI .so form. */
  sealKind: SealedSealKindSchema.default('abi-so'),
  backendId: z.string().min(1).optional(),
  executionPlan: ExecutionPlanSchema.optional(),
  soPath: z.string().min(1),
  soSha256: z.string().min(1),
  soBytes: z.number().int().nonnegative(),
  abiVersion: z.string().min(1),
  entryPoint: z.string().min(1),
  socVersion: z.string().min(1),
  npuArch: z.string().min(1),
  cannVersion: z.string().min(1),
  sourceCandidateRef: z.string().min(1).optional(),
  sourceCommitSha: z.string().min(1).optional(),
  frozenManifestSha256: z.string().min(1).optional(),
  disasmPath: z.string().min(1).optional(),
  disasmStatus: AsmDisasmStatusSchema,
  referenceLatencyUs: z.number().positive().optional(),
  createdAt: z.string().min(1),
});
export type SealedRef = z.infer<typeof SealedRefSchema>;

export const PairedBenchmarkResultSchema = z.object({
  refLatencyUs: z.number().positive(),
  candidateLatencyUs: z.number().positive(),
  ratio: z.number().positive(),
  spreadPct: z.number().nonnegative(),
  order: z.array(z.enum(['ref', 'candidate'])).default([
    'ref',
    'candidate',
    'candidate',
    'ref',
  ]),
  refSamplesUs: z.array(z.number().positive()).default([]),
  candidateSamplesUs: z.array(z.number().positive()).default([]),
  confirmed: z.boolean(),
});
export type PairedBenchmarkResult = z.infer<typeof PairedBenchmarkResultSchema>;

export const SealedBuildResultSchema = z.object({
  ok: z.boolean(),
  sealKind: SealedSealKindSchema.optional(),
  backendId: z.string().min(1).optional(),
  sourceManifestSha256: z.string().min(1).optional(),
  soPath: z.string().optional(),
  soSha256: z.string().optional(),
  soBytes: z.number().int().nonnegative().optional(),
  abiVersion: z.string().optional(),
  entryPoint: z.string().optional(),
  buildLog: z.string(),
  reason: z.string().optional(),
});
export type SealedBuildResult = z.infer<typeof SealedBuildResultSchema>;

export const DEFAULT_PAIRED_BENCHMARK_ORDER = [
  'ref',
  'candidate',
  'candidate',
  'ref',
] as const;

export const M0ArchitectureContractSchema = z.object({
  kernelSplit: z.array(z.string()).default([]),
  tileShape: z.object({
    m: z.number().int().positive().optional(),
    n: z.number().int().positive().optional(),
    k: z.number().int().positive().optional(),
    summary: z.string().optional(),
  }),
  corePartition: z.object({
    aic: z.number().int().nonnegative().optional(),
    aiv: z.number().int().nonnegative().optional(),
    blockDim: z.number().int().positive().optional(),
    summary: z.string().optional(),
  }),
  ubBudgetBytes: z.number().int().nonnegative().optional(),
  l1BudgetBytes: z.number().int().nonnegative().optional(),
  tqueDepth: z.record(z.number().int().nonnegative()).default({}),
  registerBudget: z.number().int().nonnegative().optional(),
  pipelineStages: z.number().int().positive().optional(),
  syncTopology: z.enum(['tque', 'set-wait', 'cross-core', 'none']).default('tque'),
  issueOrder: z.array(z.string()).default([]),
  intermediateLedger: z.array(z.string()).default([]),
  evidence: z
    .array(
      z.object({
        kind: z.enum(['measured', 'estimate']),
        source: z.string(),
        value: z.string(),
      }),
    )
    .default([]),
});
export type M0ArchitectureContract = z.infer<typeof M0ArchitectureContractSchema>;

export const ReopenPriceSchema = z.object({
  kind: z.enum(['measured_evidence', 'kb_entry', 'lever_pricing']),
  source: z.string().min(1),
  metricSummary: z.string().min(1),
  kbEntryId: z.string().min(1).optional(),
});
export type ReopenPrice = z.infer<typeof ReopenPriceSchema>;
