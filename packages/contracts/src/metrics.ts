import { z } from 'zod';
import { BaselineBenchmarkResultSchema } from './baselines.js';

/**
 * Supported Ascend NPU tensor element data types.
 */
export const DtypeSchema = z.enum([
  'FP16',
  'BF16',
  'FP32',
  'FP64',
  'INT8',
  'INT32',
  'INT64',
  'BOOL',
]);

export type Dtype = z.infer<typeof DtypeSchema>;

/**
 * Ascend NPU tensor memory layouts.
 */
export const TensorFormatSchema = z.enum([
  'ND',
  'NCHW',
  'NHWC',
  'NC1HWC0',
  'FRACTAL_NZ',
  'FRACTAL_Z',
]);

export type TensorFormat = z.infer<typeof TensorFormatSchema>;

export const TensorShapeSchema = z.array(z.number().int().positive()).min(1);

/**
 * Input/output tensor specification captured in a task or frozen spec contract.
 */
export const TensorSpecSchema = z.object({
  name: z.string().min(1),
  dtype: DtypeSchema,
  format: TensorFormatSchema.default('ND'),
  shapeRange: z
    .object({
      minDims: TensorShapeSchema,
      maxDims: TensorShapeSchema,
    })
    .optional(),
  targetShapes: z.array(TensorShapeSchema).min(1),
  description: z.string().optional(),
});

export type TensorSpec = z.infer<typeof TensorSpecSchema>;

/**
 * Double-golden accuracy policy parameters corresponding to Eq. 4-1 and Eq. 4-2.
 */
export const AccuracyPolicySchema = z.object({
  tau: z.number().positive(),
  delta: z.number().nonnegative(),
  eta: z.number().nonnegative(),
  k: z.number().positive(),
  kRmse: z.number().positive(),
  epsRmse: z.number().nonnegative(),
  epsEb: z.number().nonnegative(),
  requireSanitizerZeroError: z.literal(true).default(true),
});

export type AccuracyPolicy = z.infer<typeof AccuracyPolicySchema>;

/**
 * Recommended Ascend double-golden default thresholds indexed by tensor dtype.
 */
export const DEFAULT_ACCURACY_POLICY_BY_DTYPE: Readonly<Record<Dtype, AccuracyPolicy>> = {
  FP16: {
    tau: 1e-3,
    delta: 1e-3,
    eta: 1e-3,
    k: 2,
    kRmse: 2,
    epsRmse: 1e-3,
    epsEb: 1e-3,
    requireSanitizerZeroError: true,
  },
  BF16: {
    tau: 4e-3,
    delta: 4e-3,
    eta: 4e-3,
    k: 2,
    kRmse: 2,
    epsRmse: 4e-3,
    epsEb: 4e-3,
    requireSanitizerZeroError: true,
  },
  FP32: {
    tau: 1e-4,
    delta: 1e-4,
    eta: 1e-4,
    k: 2,
    kRmse: 2,
    epsRmse: 1e-4,
    epsEb: 1e-4,
    requireSanitizerZeroError: true,
  },
  FP64: {
    tau: 1e-7,
    delta: 1e-7,
    eta: 1e-7,
    k: 2,
    kRmse: 2,
    epsRmse: 1e-7,
    epsEb: 1e-7,
    requireSanitizerZeroError: true,
  },
  INT8: {
    tau: 1,
    delta: 0,
    eta: 0,
    k: 1,
    kRmse: 1,
    epsRmse: 0,
    epsEb: 0,
    requireSanitizerZeroError: true,
  },
  INT32: {
    tau: 1,
    delta: 0,
    eta: 0,
    k: 1,
    kRmse: 1,
    epsRmse: 0,
    epsEb: 0,
    requireSanitizerZeroError: true,
  },
  INT64: {
    tau: 1,
    delta: 0,
    eta: 0,
    k: 1,
    kRmse: 1,
    epsRmse: 0,
    epsEb: 0,
    requireSanitizerZeroError: true,
  },
  BOOL: {
    tau: 1,
    delta: 0,
    eta: 0,
    k: 1,
    kRmse: 1,
    epsRmse: 0,
    epsEb: 0,
    requireSanitizerZeroError: true,
  },
} as const;

export const AccuracyCaseResultSchema = z.object({
  caseId: z.string().min(1),
  passed: z.boolean(),
  totalElements: z.number().int().nonnegative(),
  hasNanOrInf: z.boolean(),
  elementwiseFailCount: z.number().int().nonnegative(),
  maxRelError: z.number().nonnegative(),
  maxAbsError: z.number().nonnegative(),
  rmse: z.number().nonnegative(),
  rmseBaseline: z.number().nonnegative(),
  errorBalance: z.number(),
});

export type AccuracyCaseResult = z.infer<typeof AccuracyCaseResultSchema>;

export const AccuracyResultSchema = z.object({
  passed: z.boolean(),
  cases: z.array(AccuracyCaseResultSchema),
  worstMaxRelError: z.number().nonnegative(),
  worstMaxAbsError: z.number().nonnegative(),
  worstRmse: z.number().nonnegative(),
  worstAbsErrorBalance: z.number().nonnegative(),
  failedCaseIds: z.array(z.string()),
  /** Case IDs actually executed by the driver, in execution order (evidence binding). */
  executedCaseIds: z.array(z.string()).optional(),
  /** True when the driver itself failed (tooling/reference error) rather than the candidate. */
  toolFailure: z.boolean().optional(),
  error: z.string().optional(),
  /** Actual ABI adapter version used by the driver (1 or 2); missing means unknown. */
  abiVersion: z.number().int().optional(),
  device: z.string().optional(),
  soSha256: z.string().optional(),
  manifestSha256: z.string().optional(),
  /** Source-tree digest reported by python-callable workers. */
  sourceSha256: z.string().optional(),
  invocationAdapter: z.string().optional(),
  backendId: z.string().optional(),
  runtimeFingerprint: z.string().optional(),
});

export type AccuracyResult = z.infer<typeof AccuracyResultSchema>;

export const SanitizerIssueKindSchema = z.enum([
  'illegal_read',
  'illegal_write',
  'out_of_bounds',
  'misaligned_access',
  'race_or_core_overwrite',
  'uninitialized_read',
  'sync_error',
  'memory_leak',
  'other',
]);

export type SanitizerIssueKind = z.infer<typeof SanitizerIssueKindSchema>;

export const SanitizerIssueSchema = z.object({
  kind: SanitizerIssueKindSchema,
  message: z.string().min(1),
  address: z.string().optional(),
  kernelName: z.string().optional(),
  sourceLocation: z.string().optional(),
});

export type SanitizerIssue = z.infer<typeof SanitizerIssueSchema>;

export const SanitizerResultSchema = z.object({
  passed: z.boolean(),
  zeroError: z.boolean(),
  issueCount: z.number().int().nonnegative(),
  issues: z.array(SanitizerIssueSchema),
  rawSummary: z.string().optional(),
  /** Recognized sanitizer completion summary, required for trustworthy evidence. */
  completedSummary: z.string().optional(),
  completed: z.boolean().optional(),
  executedCaseIds: z.array(z.string()).optional(),
  /** False when the frozen execution plan declares sanitizer unavailable for the backend. */
  applicable: z.boolean().optional(),
});

export type SanitizerResult = z.infer<typeof SanitizerResultSchema>;

export const SanitizerToolNameSchema = z.enum(['memcheck', 'initcheck', 'racecheck', 'synccheck']);

export type SanitizerToolName = z.infer<typeof SanitizerToolNameSchema>;

export const SanitizerToolRunResultSchema = z.object({
  tool: SanitizerToolNameSchema,
  passed: z.boolean(),
  zeroError: z.boolean(),
  issueCount: z.number().int().nonnegative(),
  issues: z.array(SanitizerIssueSchema),
  completed: z.boolean(),
  exitCode: z.number().int(),
  completedSummary: z.string().optional(),
  rawSummary: z.string().optional(),
  executedCaseIds: z.array(z.string()).optional(),
});

export type SanitizerToolRunResult = z.infer<typeof SanitizerToolRunResultSchema>;

export const FinalAcceptanceGmDirtyInitResultSchema = z.object({
  passed: z.boolean(),
  patternsTested: z.array(z.string()),
  casesChecked: z.number().int().nonnegative(),
  casesPassed: z.number().int().nonnegative(),
  failedCaseIds: z.array(z.string()),
  poisonResidueDetected: z.boolean(),
  error: z.string().optional(),
});

export type FinalAcceptanceGmDirtyInitResult = z.infer<typeof FinalAcceptanceGmDirtyInitResultSchema>;

export const FinalAcceptanceSanitizerSuiteResultSchema = z.object({
  passed: z.boolean(),
  waived: z.boolean().optional(),
  waivedReason: z.string().optional(),
  toolsRun: z.array(SanitizerToolNameSchema),
  results: z.record(z.string(), SanitizerToolRunResultSchema),
  totalIssueCount: z.number().int().nonnegative(),
  failedTools: z.array(SanitizerToolNameSchema),
  error: z.string().optional(),
});

export type FinalAcceptanceSanitizerSuiteResult = z.infer<
  typeof FinalAcceptanceSanitizerSuiteResultSchema
>;

export const FinalAcceptanceDeterminismResultSchema = z.object({
  passed: z.boolean(),
  runs: z.number().int().min(1),
  resetPatterns: z.array(z.string()),
  casesChecked: z.number().int().nonnegative(),
  mismatchedCaseIds: z.array(z.string()),
  perCaseHashes: z.record(z.array(z.string())).optional(),
  error: z.string().optional(),
});

export type FinalAcceptanceDeterminismResult = z.infer<
  typeof FinalAcceptanceDeterminismResultSchema
>;

export const FinalAcceptanceTriadResultSchema = z.object({
  ok: z.boolean(),
  passed: z.boolean(),
  durationMs: z.number().nonnegative(),
  gmDirtyInit: FinalAcceptanceGmDirtyInitResultSchema,
  sanitizerSuite: FinalAcceptanceSanitizerSuiteResultSchema,
  determinism: FinalAcceptanceDeterminismResultSchema,
  failureSource: z.enum(['candidate', 'tool']).optional(),
  error: z.string().optional(),
});

export type FinalAcceptanceTriadResult = z.infer<typeof FinalAcceptanceTriadResultSchema>;

/**
 * Explicit outcome of an independently executed verification driver.
 * - `passed`: the driver completed and every requested case met its gate.
 * - `failed`: the driver ran and reported a deterministic failure.
 * - `skipped`: the driver was intentionally not executed (e.g. rung1 smoke).
 * - `unavailable`: the driver could not produce trustworthy evidence (tooling error,
 *   timeout, malformed JSON, missing completion summary, or missing measurement).
 */
export const VerificationStatusSchema = z.enum([
  'passed',
  'failed',
  'skipped',
  'unavailable',
  'not_applicable',
]);

export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

/**
 * Evidence binding one executed verification driver to the frozen case set, the
 * binary artifact under test, and the device/ABI it ran on.
 */
export const CaseExecutionEvidenceSchema = z.object({
  status: VerificationStatusSchema,
  expectedCaseIds: z.array(z.string()),
  executedCaseIds: z.array(z.string()),
  passed: z.boolean().optional(),
  failedCaseIds: z.array(z.string()).optional(),
  exitCode: z.number().int(),
  device: z.string().optional(),
  abiVersion: z.number().int().optional(),
  artifactSha256: z.string().optional(),
  sourceSha256: z.string().optional(),
  manifestSha256: z.string().optional(),
  backendId: z.string().optional(),
  invocationAdapter: z.string().optional(),
  artifactKind: z.string().optional(),
  runtimeFingerprint: z.string().optional(),
  measurementMethod: z.string().optional(),
  /** True when the failure is caused by tooling rather than the candidate kernel. */
  toolFailure: z.boolean().optional(),
  failureReason: z.string().optional(),
  rawLogRef: z.string().optional(),
});

export type CaseExecutionEvidence = z.infer<typeof CaseExecutionEvidenceSchema>;

export const SanitizerExecutionEvidenceSchema = CaseExecutionEvidenceSchema.extend({
  /** Recognized msSanitizer completion summary (e.g. "Sanitizer finished ... No error detected"). */
  completedSummary: z.string().optional(),
  applicability: z.enum(['required', 'unavailable']).optional(),
});

export type SanitizerExecutionEvidence = z.infer<typeof SanitizerExecutionEvidenceSchema>;

export const ProfilingExecutionEvidenceSchema = CaseExecutionEvidenceSchema.extend({
  /** True only when a real, non-empty msprof/stream measurement was parsed. */
  validMeasurements: z.boolean(),
  measuredCaseIds: z.array(z.string()),
});

export type ProfilingExecutionEvidence = z.infer<typeof ProfilingExecutionEvidenceSchema>;

/**
 * Backwards-compatible optional evidence bundle attached to verify/profile/clean-build
 * results. Stage 3 refuses to deliver a candidate whose full verify lacks complete,
 * non-skipped evidence.
 */
export const VerificationEvidenceSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  accuracy: CaseExecutionEvidenceSchema.optional(),
  sanitizer: SanitizerExecutionEvidenceSchema.optional(),
  profiling: ProfilingExecutionEvidenceSchema.optional(),
});

export type VerificationEvidence = z.infer<typeof VerificationEvidenceSchema>;

export const PrimaryBottleneckSchema = z.enum([
  'compute_cube',
  'compute_vector',
  'memory_gm_ub',
  'pipeline_bubble',
  'sync_overhead',
  'balanced',
]);

export type PrimaryBottleneck = z.infer<typeof PrimaryBottleneckSchema>;

/**
 * Alias of PrimaryBottleneckSchema for cross-module SPI ergonomics.
 */
export const BottleneckClassSchema = PrimaryBottleneckSchema;

export type BottleneckClass = PrimaryBottleneck;

/**
 * DRDebug failure taxonomy classifying Stage 2 build/verify/profile/audit failures.
 */
export const FailureClassSchema = z.enum([
  'compile_error',
  'near_miss_accuracy',
  'systematic_accuracy',
  'memory_violation',
  'perf_regression',
  'timeout',
  'audit_rejected',
]);

export type FailureClass = z.infer<typeof FailureClassSchema>;

/**
 * DRDebug triage action selected for a classified failure.
 */
export const TriageActionSchema = z.enum([
  'debug_resume',
  'revert_and_replan',
  'outer_refactor',
]);

export type TriageAction = z.infer<typeof TriageActionSchema>;

/**
 * KernelBrain coarse-to-fine multi-fidelity evaluation rung.
 */
export const FidelityRungSchema = z.enum([
  'rung0_compile',
  'rung1_smoke',
  'rung2_full_verify',
  'rung3_profile',
]);

export type FidelityRung = z.infer<typeof FidelityRungSchema>;

/**
 * Cumulative multi-fidelity evaluation funnel statistics across a Stage 2 run.
 */
export const FidelityRungStatsSchema = z.object({
  rung0Attempted: z.number().int().nonnegative(),
  rung0Passed: z.number().int().nonnegative(),
  rung1Passed: z.number().int().nonnegative(),
  rung2Passed: z.number().int().nonnegative(),
  rung3Passed: z.number().int().nonnegative(),
  earlyPrunedCount: z.number().int().nonnegative(),
});

export type FidelityRungStats = z.infer<typeof FidelityRungStatsSchema>;

/**
 * Hardware SoC and CANN version compatibility metadata attached to retrieved knowledge.
 */
export const TimingEvidenceSchema = z.object({
  protocolVersion: z.string().min(1),
  method: z.string().min(1),
  primaryCaseId: z.string().min(1).optional(),
  samplesUs: z.array(z.number().positive()).optional(),
  caseMediansUs: z.record(z.number().positive()).optional(),
  warmupRuns: z.number().int().nonnegative().optional(),
  repeatRuns: z.number().int().positive().optional(),
});

export type TimingEvidence = z.infer<typeof TimingEvidenceSchema>;

export const HardwareMatchStateSchema = z.enum(['exact', 'family', 'unknown', 'mismatch']);
export type HardwareMatchState = z.infer<typeof HardwareMatchStateSchema>;

export const HardwareValiditySchema = z.object({
  targetSoc: z.string().optional(),
  cannVersion: z.string().optional(),
  socMatched: z.boolean().optional(),
  cannMatched: z.boolean().optional(),
  validityScore: z.number().min(0).max(1),
  matchState: HardwareMatchStateSchema.optional(),
  matchReason: z.string().optional(),
});

export type HardwareValidity = z.infer<typeof HardwareValiditySchema>;

/**
 * Hardware profiling summary parsed from msprof counters.
 */
export const ProfilingBottleneckSummarySchema = z.object({
  medianLatencyUs: z.number().positive(),
  cubeUtil: z.number().min(0).max(1),
  vectorUtil: z.number().min(0).max(1),
  scalarRatio: z.number().min(0).max(1),
  mteRatio: z.number().min(0).max(1),
  bubbleRatio: z.number().min(0).max(1),
  memoryAmplification: z.number().nonnegative(),
  primaryBottleneck: PrimaryBottleneckSchema,
});

export type ProfilingBottleneckSummary = z.infer<typeof ProfilingBottleneckSummarySchema>;

export const VendorBaselineComparisonSchema = z.object({
  available: z.boolean(),
  label: z.string().optional(),
  caseId: z.string().optional(),
  vendorLatencyUs: z.number().positive().optional(),
  candidateLatencyUs: z.number().positive().optional(),
  speedupVsVendor: z.number().positive().optional(),
  samplesUs: z.array(z.number().positive()).optional(),
  measurementMethod: z.string().optional(),
  reason: z.string().optional(),
});

export type VendorBaselineComparison = z.infer<typeof VendorBaselineComparisonSchema>;

/**
 * Fine-grained hardware diagnostics parsed from `msprof op` tables (real device)
 * or related profiling output. All fields are optional because CANN versions vary
 * in which tables they emit.
 */
export const HardwareDiagnosticDetailsSchema = z.object({
  opName: z.string().optional(),
  opType: z.string().optional(),
  blockDim: z.number().int().nonnegative().optional(),
  currentFreqMhz: z.number().nonnegative().optional(),
  ratedFreqMhz: z.number().nonnegative().optional(),
  deviceTaskDurationUs: z.number().nonnegative().optional(),
  hostEventMedianUs: z.number().nonnegative().optional(),
  launchOverheadUs: z.number().nonnegative().optional(),
  coreImbalance: z
    .object({
      activeBlocks: z.number().int().nonnegative(),
      minCoreTimeUs: z.number().nonnegative(),
      medianCoreTimeUs: z.number().nonnegative(),
      maxCoreTimeUs: z.number().nonnegative(),
      imbalanceRatio: z.number().nonnegative(),
      slowestBlockId: z.number().int().nonnegative().optional(),
      aivImbalance: z
        .object({
          activeBlocks: z.number().int().nonnegative(),
          minCoreTimeUs: z.number().nonnegative(),
          medianCoreTimeUs: z.number().nonnegative(),
          maxCoreTimeUs: z.number().nonnegative(),
          imbalanceRatio: z.number().nonnegative(),
          slowestBlockId: z.number().int().nonnegative().optional(),
        })
        .optional(),
      aicImbalance: z
        .object({
          activeBlocks: z.number().int().nonnegative(),
          minCoreTimeUs: z.number().nonnegative(),
          medianCoreTimeUs: z.number().nonnegative(),
          maxCoreTimeUs: z.number().nonnegative(),
          imbalanceRatio: z.number().nonnegative(),
          slowestBlockId: z.number().int().nonnegative().optional(),
        })
        .optional(),
    })
    .optional(),
  resourceConflict: z
    .object({
      vecTotalConflictRatio: z.number().nonnegative().optional(),
      vecBankgroupConflictRatio: z.number().nonnegative().optional(),
      vecBankConflictRatio: z.number().nonnegative().optional(),
      vecRescConflictRatio: z.number().nonnegative().optional(),
      vecMteConflictRatio: z.number().nonnegative().optional(),
      vecWaitRatio: z.number().nonnegative().optional(),
      mte2WaitRatio: z.number().nonnegative().optional(),
      mte3WaitRatio: z.number().nonnegative().optional(),
      cubeWaitRatio: z.number().nonnegative().optional(),
      mte1WaitRatio: z.number().nonnegative().optional(),
    })
    .optional(),
  pipeDetails: z
    .object({
      mte1ActiveBwGBs: z.number().nonnegative().optional(),
      mte2ActiveBwGBs: z.number().nonnegative().optional(),
      mte3ActiveBwGBs: z.number().nonnegative().optional(),
      fixpipeActiveBwGBs: z.number().nonnegative().optional(),
      fixpipeRatio: z.number().nonnegative().optional(),
      vecRatio: z.number().nonnegative().optional(),
      cubeRatio: z.number().nonnegative().optional(),
      scalarRatio: z.number().nonnegative().optional(),
      mte2Ratio: z.number().nonnegative().optional(),
      mte3Ratio: z.number().nonnegative().optional(),
      scalarMte2StallUs: z.number().nonnegative().optional(),
      scalarMte3StallUs: z.number().nonnegative().optional(),
      scalarUbStallUs: z.number().nonnegative().optional(),
      scalarVectorStallUs: z.number().nonnegative().optional(),
      scalarWaitUs: z.number().nonnegative().optional(),
    })
    .optional(),
  memoryDetails: z
    .object({
      ubReadBwVectorGBs: z.number().nonnegative().optional(),
      ubWriteBwVectorGBs: z.number().nonnegative().optional(),
      ubReadBwScalarGBs: z.number().nonnegative().optional(),
      ubWriteBwScalarGBs: z.number().nonnegative().optional(),
      l2ReadHitRatePct: z.number().nonnegative().optional(),
      l2WriteHitRatePct: z.number().nonnegative().optional(),
      l2TotalHitRatePct: z.number().nonnegative().optional(),
      l1ReadBwGBs: z.number().nonnegative().optional(),
      l1WriteBwGBs: z.number().nonnegative().optional(),
      l0aReadBwGBs: z.number().nonnegative().optional(),
      l0bReadBwGBs: z.number().nonnegative().optional(),
      l0cReadBwGBs: z.number().nonnegative().optional(),
      l0cWriteBwGBs: z.number().nonnegative().optional(),
      actualGmReadBytes: z.number().nonnegative().optional(),
      actualGmWriteBytes: z.number().nonnegative().optional(),
      actualGmTotalBytes: z.number().nonnegative().optional(),
      memoryAmplification: z.number().nonnegative().optional(),
    })
    .optional(),
  arithmeticDetails: z
    .object({
      cubeMacRatio: z.number().nonnegative().optional(),
      vecFp16Ratio: z.number().nonnegative().optional(),
      vecFp32Ratio: z.number().nonnegative().optional(),
      vecInt32Ratio: z.number().nonnegative().optional(),
    })
    .optional(),
  rooflineSummary: z.string().optional(),
  performanceAdvice: z.array(z.string()).optional(),
  /** `msprof op` replay mode used for this measurement. */
  replayMode: z.enum(['kernel_warm', 'application_cold']).optional(),
  /** Opt-in `Source` PC-sampling hotspots (strict Top 8, sanitized locations). */
  deviceSourceHotspots: z
    .array(
      z.object({
        location: z.string(),
        cycles: z.number().nonnegative().optional(),
        sharePct: z.number().nonnegative().optional(),
        stallCycles: z.number().nonnegative().optional(),
        instruction: z.string().optional(),
      }),
    )
    .max(8)
    .optional(),
});

export type HardwareDiagnosticDetails = z.infer<typeof HardwareDiagnosticDetailsSchema>;

/**
 * Compact structured output of CPU cycle-accurate simulation (`msprof op simulator`).
 */
export const SimulatorProfileResultSchema = z.object({
  ok: z.boolean(),
  socVersion: z.string().optional(),
  coreId: z.number().int().nonnegative().optional(),
  caseId: z.string().optional(),
  simulatedShapeSummary: z.string().optional(),
  outerDimReduced: z.boolean().optional(),
  debugSymbolsAvailable: z.boolean().optional(),
  durationUs: z.number().nonnegative().optional(),
  runningUs: z.number().nonnegative().optional(),
  totalCycles: z.number().nonnegative().optional(),
  pipes: z
    .array(
      z.object({
        pipe: z.string(),
        activeCycles: z.number().nonnegative(),
        activeRatio: z.number().nonnegative(),
        instrCount: z.number().nonnegative(),
      }),
    )
    .optional(),
  overlap: z
    .object({
      totalWallCycles: z.number().nonnegative(),
      unionActiveCycles: z.number().nonnegative(),
      sumPipeActiveCycles: z.number().nonnegative(),
      concurrencyRatio: z.number().nonnegative(),
      bubbleCycles: z.number().nonnegative(),
      bubbleRatio: z.number().nonnegative(),
      theoreticalNoBubbleCycles: z.number().nonnegative(),
      potentialSpeedupRatio: z.number().nonnegative(),
    })
    .optional(),
  segments: z
    .object({
      prologueCycles: z.number().nonnegative(),
      steadyStateCycles: z.number().nonnegative(),
      epilogueCycles: z.number().nonnegative(),
      steadyStateOverlapRatio: z.number().nonnegative(),
      steadyStateBubbleRatio: z.number().nonnegative(),
      steadyStatePipeShares: z.record(z.number().nonnegative()),
    })
    .optional(),
  topInstructions: z
    .array(
      z.object({
        instr: z.string(),
        pipe: z.string(),
        callCount: z.number().nonnegative(),
        cycles: z.number().nonnegative(),
        cycleSharePct: z.number().nonnegative(),
        runningUs: z.number().nonnegative().optional(),
        detail: z.string().optional(),
      }),
    )
    .optional(),
  topSourceLines: z
    .array(
      z.object({
        file: z.string(),
        line: z.number().int().nonnegative(),
        cycles: z.number().nonnegative(),
        cycleSharePct: z.number().nonnegative(),
        pipe: z.string().optional(),
      }),
    )
    .optional(),
  syncBreakdown: z
    .array(
      z.object({
        instr: z.string(),
        pipe: z.string(),
        direction: z.string().optional(),
        callCount: z.number().int().nonnegative(),
        cycles: z.number().nonnegative(),
        cycleSharePct: z.number().nonnegative(),
      }),
    )
    .optional(),
  asciiTimeline: z.string().optional(),
  /** Opt-in `PMSampling,Overhead` simulator aggregates (cache/ccu time events). */
  overheadSummary: z
    .object({
      cacheTimeTotalUs: z.number().nonnegative(),
      ccuTimeTotalUs: z.number().nonnegative(),
      cacheTimeEvents: z.number().int().nonnegative(),
      ccuTimeEvents: z.number().int().nonnegative(),
      cacheTimeSharePct: z.number().nonnegative().optional(),
      ccuTimeSharePct: z.number().nonnegative().optional(),
    })
    .optional(),
  warning: z.string().optional(),
  reason: z.string().optional(),
});

export type SimulatorProfileResult = z.infer<typeof SimulatorProfileResultSchema>;

export const RooflineMetricsSchema = z.object({
  speedup: z.number().positive(),
  gainOpt: z.number().positive(),
  etaHw: z.number().nonnegative(),
  computeUtil: z.number().nonnegative(),
  bandwidthUtil: z.number().nonnegative(),
  achievedOpsPerSec: z.number().nonnegative(),
  achievedBytesPerSec: z.number().nonnegative(),
  operationalIntensity: z.number().nonnegative(),
  ridgePoint: z.number().positive(),
  regime: z.enum(['compute_bound', 'memory_bound']),
});

export type RooflineMetrics = z.infer<typeof RooflineMetricsSchema>;

export const CandidateMetricsSchema = z.object({
  accuracyPassed: z.boolean(),
  sanitizerZeroError: z.boolean(),
  medianLatencyUs: z.number().positive().optional(),
  speedupVsBase: z.number().positive().optional(),
  gainVsFirst: z.number().positive().optional(),
  etaHw: z.number().nonnegative().optional(),
  roofline: RooflineMetricsSchema.optional(),
  profiling: ProfilingBottleneckSummarySchema.optional(),
  competitorComparisons: z.array(BaselineBenchmarkResultSchema).optional(),
});

export type CandidateMetrics = z.infer<typeof CandidateMetricsSchema>;

export interface DoubleGoldenEvaluation {
  passed: boolean;
  totalElements: number;
  hasNanOrInf: boolean;
  nonFiniteCount: number;
  normalDomainCount: number;
  smallDomainCount: number;
  elementwiseFailCount: number;
  elementwisePassed: boolean;
  maxRelError: number;
  maxAbsError: number;
  rmseActual: number;
  rmseBaseline: number;
  rmseThreshold: number;
  rmsePassed: boolean;
  errorBalance: number;
  absErrorBalance: number;
  ebPassed: boolean;
}

/**
 * Evaluate Ascend double-golden precision criteria (Eq. 4-1 and Eq. 4-2).
 *
 * - Rejects immediately when any NaN/Inf is present.
 * - Eq. 4-1 normal domain (|G_i| >= tau): |M_i - G_i| / |G_i| <= max(k * |B_i - G_i| / |G_i|, eta)
 * - Eq. 4-1 small domain  (|G_i| <  tau): |M_i - G_i| <= delta
 * - Eq. 4-2 RMSE: RMSE(M, G) <= max(kRmse * RMSE(B, G), epsRmse)
 * - Eq. 4-2 Error Balance: |EB(M, G)| = |(1/N) * sum((M_i - G_i) / max(|G_i|, tau))| <= epsEb
 */
export function evaluateDoubleGolden(
  golden: readonly number[],
  baseline: readonly number[],
  actual: readonly number[],
  policy: AccuracyPolicy,
): DoubleGoldenEvaluation {
  const totalElements = golden.length;
  if (totalElements === 0) {
    throw new Error('evaluateDoubleGolden requires non-empty input arrays');
  }
  if (baseline.length !== totalElements || actual.length !== totalElements) {
    throw new Error(
      `evaluateDoubleGolden length mismatch: golden=${totalElements}, baseline=${baseline.length}, actual=${actual.length}`,
    );
  }
  if (!(policy.tau > 0) || !Number.isFinite(policy.tau)) {
    throw new Error(`evaluateDoubleGolden requires positive finite tau, got ${policy.tau}`);
  }

  let nonFiniteCount = 0;
  let normalDomainCount = 0;
  let smallDomainCount = 0;
  let elementwiseFailCount = 0;
  let maxRelError = 0;
  let maxAbsError = 0;
  let sumSqActual = 0;
  let sumSqBaseline = 0;
  let sumSignedBalance = 0;

  for (let i = 0; i < totalElements; i += 1) {
    const g = golden[i]!;
    const b = baseline[i]!;
    const m = actual[i]!;

    if (!Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(m)) {
      nonFiniteCount += 1;
      continue;
    }

    const absG = Math.abs(g);
    const diffActual = m - g;
    const absDiffActual = Math.abs(diffActual);
    const absDiffBase = Math.abs(b - g);

    sumSqActual += diffActual * diffActual;
    sumSqBaseline += absDiffBase * absDiffBase;
    sumSignedBalance += diffActual / Math.max(absG, policy.tau);

    if (absG >= policy.tau) {
      normalDomainCount += 1;
      const relActual = absDiffActual / absG;
      const relBase = absDiffBase / absG;
      const relLimit = Math.max(policy.k * relBase, policy.eta);
      if (relActual > maxRelError) {
        maxRelError = relActual;
      }
      if (relActual > relLimit) {
        elementwiseFailCount += 1;
      }
    } else {
      smallDomainCount += 1;
      if (absDiffActual > maxAbsError) {
        maxAbsError = absDiffActual;
      }
      if (absDiffActual > policy.delta) {
        elementwiseFailCount += 1;
      }
    }
  }

  const hasNanOrInf = nonFiniteCount > 0;
  if (hasNanOrInf) {
    return {
      passed: false,
      totalElements,
      hasNanOrInf: true,
      nonFiniteCount,
      normalDomainCount,
      smallDomainCount,
      elementwiseFailCount,
      elementwisePassed: false,
      maxRelError: Number.POSITIVE_INFINITY,
      maxAbsError: Number.POSITIVE_INFINITY,
      rmseActual: Number.POSITIVE_INFINITY,
      rmseBaseline: Number.isFinite(sumSqBaseline)
        ? Math.sqrt(sumSqBaseline / totalElements)
        : Number.POSITIVE_INFINITY,
      rmseThreshold: policy.epsRmse,
      rmsePassed: false,
      errorBalance: Number.NaN,
      absErrorBalance: Number.POSITIVE_INFINITY,
      ebPassed: false,
    };
  }

  const rmseActual = Math.sqrt(sumSqActual / totalElements);
  const rmseBaseline = Math.sqrt(sumSqBaseline / totalElements);
  const rmseThreshold = Math.max(policy.kRmse * rmseBaseline, policy.epsRmse);
  const rmsePassed = rmseActual <= rmseThreshold;

  const errorBalance = sumSignedBalance / totalElements;
  const absErrorBalance = Math.abs(errorBalance);
  const ebPassed = absErrorBalance <= policy.epsEb;

  const elementwisePassed = elementwiseFailCount === 0;
  const passed = elementwisePassed && rmsePassed && ebPassed;

  return {
    passed,
    totalElements,
    hasNanOrInf: false,
    nonFiniteCount: 0,
    normalDomainCount,
    smallDomainCount,
    elementwiseFailCount,
    elementwisePassed,
    maxRelError,
    maxAbsError,
    rmseActual,
    rmseBaseline,
    rmseThreshold,
    rmsePassed,
    errorBalance,
    absErrorBalance,
    ebPassed,
  };
}

export interface RooflineInput {
  ops: number;
  minBytes: number;
  tBaseUs: number;
  tFirstUs: number;
  tBestUs: number;
  pPeakOpsPerSec: number;
  bPeakBytesPerSec: number;
}

/**
 * Compute Speedup, Gain_opt, and Roofline hardware efficiency eta_hw (Eq. 4-3).
 *
 * Latencies are provided in microseconds and converted to seconds against peak Ops/s and Bytes/s.
 */
export function computeRooflineMetrics(input: RooflineInput): RooflineMetrics {
  const {
    ops,
    minBytes,
    tBaseUs,
    tFirstUs,
    tBestUs,
    pPeakOpsPerSec,
    bPeakBytesPerSec,
  } = input;

  if (!Number.isFinite(ops) || ops < 0) {
    throw new Error(`computeRooflineMetrics requires finite non-negative ops, got ${ops}`);
  }
  if (!Number.isFinite(minBytes) || minBytes <= 0) {
    throw new Error(`computeRooflineMetrics requires finite positive minBytes, got ${minBytes}`);
  }
  for (const [name, value] of [
    ['tBaseUs', tBaseUs],
    ['tFirstUs', tFirstUs],
    ['tBestUs', tBestUs],
    ['pPeakOpsPerSec', pPeakOpsPerSec],
    ['bPeakBytesPerSec', bPeakBytesPerSec],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`computeRooflineMetrics requires positive finite ${name}, got ${value}`);
    }
  }

  const tBestSec = tBestUs * 1e-6;
  const speedup = tBaseUs / tBestUs;
  const gainOpt = tFirstUs / tBestUs;

  const achievedOpsPerSec = ops / tBestSec;
  const achievedBytesPerSec = minBytes / tBestSec;

  const computeUtil = achievedOpsPerSec / pPeakOpsPerSec;
  const bandwidthUtil = achievedBytesPerSec / bPeakBytesPerSec;
  const etaHw = Math.max(computeUtil, bandwidthUtil);

  const operationalIntensity = ops / minBytes;
  const ridgePoint = pPeakOpsPerSec / bPeakBytesPerSec;
  const regime = computeUtil >= bandwidthUtil ? 'compute_bound' : 'memory_bound';

  return {
    speedup,
    gainOpt,
    etaHw,
    computeUtil,
    bandwidthUtil,
    achievedOpsPerSec,
    achievedBytesPerSec,
    operationalIntensity,
    ridgePoint,
    regime,
  };
}
